import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_JOURNAL_THREAD_SCOPE,
  type AgentJournalMessageItem,
  type AgentJournalSubmission
} from '../../../shared/agent-session/journal/agent-session-journal-types'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase
} from '../../runtime/agent-session/records/agent-session-record-store-test-harness'
import { AgentSessionJournal } from '../agent-session-journal/journal-store'
import { buildCanonicalIrFromMessages } from './canonical-ir'
import { resolveHandoffPathMapper, resolveHandoffTargetHome } from './mode'
import { buildGoldenFixture } from './parity/golden-fixture'
import {
  resolveProviderHandoffForMode,
  type NativeHandoffResumeHandle
} from './runtime-bridge'
import { writeCodexNativeSession } from './writers/codex-writer'
import { beginSubmissionHandover } from '../agent-session-wire/delivery/structured-agent-session-handover'
import { commitProviderSwitchOnRecord } from '../agent-session-wire/operations/structured-agent-session-provider-switch-commit'
import { applyAgentSessionProviderSwitchCommand } from '../../runtime/agent-session/records/agent-session-record-provider-switch'

describe('handoff-ir runtime bridge (ir-native seam)', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-handoff-runtime-'))
    vi.unstubAllEnvs()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('materializes native session and suppresses prompt excerpt duplication on success', async () => {
    const fixture = buildGoldenFixture(root)
    const ir = buildCanonicalIrFromMessages(fixture.messages, {
      sourceProvider: 'dsh',
      sessionId: 'src-runtime-1'
    })
    let boundHandle: NativeHandoffResumeHandle | null = null
    const promptSpy = vi.fn(async () => '<<<ORCA_HANDOFF_IR_START should-not-be-called')
    const logs: Record<string, unknown>[] = []

    const resolved = await resolveProviderHandoffForMode({
      mode: 'ir-native',
      targetProvider: 'pi',
      targetHome: join(root, 'pi-home'),
      cwd: root,
      buildIr: async () => ir,
      buildPrompt: promptSpy,
      applyResumeHandle: async (handle) => {
        boundHandle = handle
        return true
      },
      log: (entry) => logs.push(entry)
    })

    expect(resolved.route).toBe('ir-native')
    expect(resolved.handoffText).toBeNull()
    expect(promptSpy).not.toHaveBeenCalled()
    expect(boundHandle).not.toBeNull()
    expect(existsSync(boundHandle!.filePath)).toBe(true)
    expect(logs.some((l) => l.event === 'native-handoff')).toBe(true)
  })

  it('cleans up written files and falls back to ir-prompt when verifier or resume bind rejects', async () => {
    const fixture = buildGoldenFixture(root)
    const ir = buildCanonicalIrFromMessages(fixture.messages, {
      sourceProvider: 'dsh',
      sessionId: 'src-runtime-2'
    })

    // Case A: verifier returns false
    let rejectedFile = ''
    const resVerifyFail = await resolveProviderHandoffForMode({
      mode: 'ir-native',
      targetProvider: 'claude',
      targetHome: join(root, 'claude-verify-fail'),
      cwd: root,
      buildIr: async () => ir,
      buildPrompt: async () => '<<<ORCA_HANDOFF_IR_START fallback-verify>>>',
      verify: (res) => {
        rejectedFile = res.filePath
        expect(existsSync(rejectedFile)).toBe(true)
        return false
      },
      applyResumeHandle: async () => true,
      log: () => {}
    })
    expect(resVerifyFail.route).toBe('ir-prompt')
    expect(resVerifyFail.handoffText).toContain('fallback-verify')
    expect(existsSync(rejectedFile)).toBe(false)

    // Case B: adapter resume bind returns false
    let rejectedBindFile = ''
    const resBindFail = await resolveProviderHandoffForMode({
      mode: 'ir-native',
      targetProvider: 'agy',
      targetHome: join(root, 'agy-bind-fail'),
      cwd: root,
      buildIr: async () => ir,
      buildPrompt: async () => '<<<ORCA_HANDOFF_IR_START fallback-bind>>>',
      applyResumeHandle: async (handle) => {
        rejectedBindFile = handle.filePath
        expect(existsSync(rejectedBindFile)).toBe(true)
        return false
      },
      log: () => {}
    })
    expect(resBindFail.route).toBe('ir-prompt')
    expect(resBindFail.handoffText).toContain('fallback-bind')
    expect(existsSync(rejectedBindFile)).toBe(false)

    // Case C: no resume consumer wired -> safe fallback without losing context
    const resNoConsumer = await resolveProviderHandoffForMode({
      mode: 'ir-native',
      targetProvider: 'pi',
      targetHome: join(root, 'pi-no-consumer'),
      cwd: root,
      buildIr: async () => ir,
      buildPrompt: async () => '<<<ORCA_HANDOFF_IR_START fallback-no-consumer>>>',
      requireResumeConsumer: true,
      log: () => {}
    })
    expect(resNoConsumer.route).toBe('ir-prompt')
    expect(resNoConsumer.handoffText).toContain('fallback-no-consumer')
  })

  it('wires beginSubmissionHandover end-to-end with real SQLite journal to native resume handle without duplicating excerpt text', async () => {
    const fixture = buildGoldenFixture(root)
    const stateDir = join(root, 'state-db')
    const piHome = join(root, 'isolated-pi-home')
    const database = await openTestAgentSessionDatabase(stateDir)
    const baseRecord = agentSessionRecordFixture(
      agentSessionLeaseFixture({ sessionId: 'sess-ir-native-1' })
    )
    const record = {
      ...baseRecord,
      provider: 'pi' as const,
      accountHome: { variable: 'PI_CODING_AGENT_DIR', path: piHome },
      launchDirectory: root,
      providerSwitchedAtFence: 2,
      providerHandoff: {
        fromProvider: 'dsh' as const,
        toProvider: 'pi' as const,
        switchedAt: 2000,
        switchBoundaryOperationId: 'sw-1',
        contextRequired: true
      },
      lease: { ...baseRecord.lease, runtimeFence: 2 }
    }
    const journal = await AgentSessionJournal.open({
      database,
      identity: {
        sessionId: record.sessionId,
        workspaceId: record.location.workspaceId,
        hostId: 'local',
        agent: 'pi',
        providerHandle: null
      }
    })

    try {
      for (const [idx, m] of fixture.messages.entries()) {
        if (m.role !== 'user' && m.role !== 'assistant') {
          continue
        }
        await journal.appendItem(
          { provider: 'dsh', clientMessageId: `c-${idx}` },
          {
            kind: 'message',
            role: m.role,
            blocks: m.blocks
          } as unknown as AgentJournalMessageItem,
          { fence: 1, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
        )
      }

      const sendBody: AgentJournalMessageItem = {
        kind: 'message',
        role: 'user',
        blocks: [{ type: 'text', text: 'Continue cleanly on Pi.' }]
      }
      const submission: AgentJournalSubmission = {
        clientMessageId: 'msg-after-switch',
        fence: 2,
        payloadFingerprint: 'fp-switch',
        dispatchState: 'pending',
        providerItemId: null,
        reason: null,
        source: { kind: 'user' },
        submittedAt: 3000,
        resolvedAt: null
      }
      await journal.appendSubmission({
        clientMessageId: submission.clientMessageId,
        payloadFingerprint: submission.payloadFingerprint,
        body: sendBody,
        fence: 2
      })

      const dispatchedTexts: string[] = []
      const boundHandles: { agent: string; nativeSessionId: string; filePath: string }[] = []
      let clearedHandoff = false

      vi.stubEnv('ORCA_HANDOFF_MODE', 'ir-native')

      const handoverCtx = {
        sessionId: record.sessionId,
        journal,
        fence: 2,
        adapter: {
          dispatch: async (input: { body: AgentJournalMessageItem }) => {
            dispatchedTexts.push(
              input.body.blocks
                .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                .map((b) => b.text)
                .join('\n')
            )
            return { state: 'accepted' as const, providerItemId: 'pi-msg-1' }
          }
        },
        agents: {},
        failureTextContext: { agentName: 'Pi', kind: 'local' },
        record: () => record,
        clearProviderHandoff: async () => {
          clearedHandoff = true
        },
        applyNativeProviderHandoff: async (handle: {
          agent: string
          nativeSessionId: string
          filePath: string
        }) => {
          boundHandles.push(handle)
          return true
        },
        currentWork: () => ({ phase: 'idle' }),
        readWork: async () => ({ activeTurn: null, working: false }),
        childWork: () => ({ phase: 'idle' }),
        childWorkOpen: () => false,
        now: () => 3000
      }

      const pending = await beginSubmissionHandover(
        handoverCtx as unknown as Parameters<typeof beginSubmissionHandover>[0],
        submission,
        () => true,
        () => true
      )

      expect(pending).not.toBeNull()
      await pending!.run(async (resolve) => {
        await resolve()
      })

      expect(boundHandles).toHaveLength(1)
      expect(boundHandles[0]!.agent).toBe('pi')
      expect(existsSync(boundHandles[0]!.filePath)).toBe(true)
      expect(dispatchedTexts).toHaveLength(1)
      expect(dispatchedTexts[0]).toBe('Continue cleanly on Pi.')
      expect(dispatchedTexts[0]).not.toContain('SENTINEL_MID_01')
      expect(dispatchedTexts[0]).not.toContain('<<<ORCA_HANDOFF_IR_START')
      expect(clearedHandoff).toBe(true)
    } finally {
      await journal.close()
      await closeTestAgentSessionDatabase(stateDir)
    }
  })

  it('commits real host provider switch with adoptedHandleLink for all 5 bases (dsh/claude/pi/antigravity/codex) without duplicate prompt excerpts', async () => {
    const fixture = buildGoldenFixture(root)
    const cases = [
      { target: 'dsh', transport: 'dsh', accountVar: 'DSH_HOME' },
      { target: 'claude', transport: 'claude-sdk', accountVar: 'CLAUDE_CONFIG_DIR' },
      { target: 'pi', transport: 'jsonl-rpc', accountVar: 'PI_CODING_AGENT_DIR' },
      { target: 'antigravity', transport: 'acp', accountVar: 'ANTIGRAVITY_HOME' },
      { target: 'codex', transport: 'codex-app-server', accountVar: 'CODEX_HOME' }
    ] as const

    vi.stubEnv('ORCA_HANDOFF_MODE', 'ir-native')

    for (const entry of cases) {
      const caseRoot = join(root, `host-switch-${entry.target}`)
      const stateDir = join(caseRoot, 'state-db')
      const targetHome = join(caseRoot, `${entry.target}-home`)
      const database = await openTestAgentSessionDatabase(stateDir)
      const baseRecord = agentSessionRecordFixture(
        agentSessionLeaseFixture({ sessionId: `sess-switch-${entry.target}` })
      )
      const seededRecord = {
        ...baseRecord,
        provider: 'claude' as const,
        launchDirectory: caseRoot,
        accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: join(caseRoot, 'claude-src-home') },
        lease: {
          ...baseRecord.lease,
          claimStatus: 'released' as const,
          ownerProcess: null,
          runtimeFence: 1
        }
      }
      let currentRecord = seededRecord
      const store = {
        getRecord: (id: string) => (id === currentRecord.sessionId ? currentRecord : null),
        getConversation: () => null,
        updateRecord: async (
          id: string,
          command: Parameters<typeof applyAgentSessionProviderSwitchCommand>[1]
        ) => {
          if (id !== currentRecord.sessionId) {
            return null
          }
          currentRecord = applyAgentSessionProviderSwitchCommand(currentRecord, command)
          return currentRecord
        }
      }
      const journal = await AgentSessionJournal.open({
        database,
        identity: {
          sessionId: seededRecord.sessionId,
          workspaceId: seededRecord.location.workspaceId,
          hostId: 'local',
          agent: 'claude',
          providerHandle: null
        }
      })

      try {
        for (const [idx, m] of fixture.messages.entries()) {
          if (m.role !== 'user' && m.role !== 'assistant') {
            continue
          }
          await journal.appendItem(
            { provider: 'claude', clientMessageId: `src-${idx}` },
            {
              kind: 'message',
              role: m.role,
              blocks: m.blocks
            } as unknown as AgentJournalMessageItem,
            { fence: 1, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
          )
        }

        const boundByHook: { agent: string; nativeSessionId: string; filePath: string }[] = []
        const session = {
          journal,
          params: {
            envelope: {
              sessionId: seededRecord.sessionId,
              clientOperationId: 'op-1',
              expectedRuntimeFence: 1
            },
            agent: 'claude',
            location: seededRecord.location
          },
          child: null
        }

        const updated = await commitProviderSwitchOnRecord(
          {
            deps: {
              store,
              agents: {
                definition: (agent: string) =>
                  agent === entry.target ? { agent, handleTransport: entry.transport } : null
              },
              applyNativeProviderHandoff: async (h: {
                agent: string
                nativeSessionId: string
                filePath: string
              }) => {
                boundByHook.push(h)
                return true
              },
              now: () => 5000
            },
            sessions: new Map([[seededRecord.sessionId, session]]),
            serialize: async (_id: string, task: () => Promise<unknown>) => task(),
            openConversation: async () => session,
            publish: () => {},
            clearPromptSuggestion: () => {},
            publishWorkChanged: () => {},
            readChildWork: () => undefined,
            childWorkOpen: () => false,
            readStopping: async () => false,
            stopAgent: async () => {},
            now: () => 5000
          } as unknown as Parameters<typeof commitProviderSwitchOnRecord>[0],
          seededRecord.sessionId,
          session as unknown as Parameters<typeof commitProviderSwitchOnRecord>[2],
          seededRecord,
          {
            provider: entry.target,
            accountHome: { variable: entry.accountVar, path: targetHome },
            clientMessageId: 'turn-after-switch'
          }
        )

        expect(updated, `switch commit failed for ${entry.target}`).not.toBeNull()
        expect(updated!.provider).toBe(entry.target)
        expect(updated!.providerHandoff).toBeUndefined()
        expect(updated!.providerHandleChain).toHaveLength(1)
        const head = updated!.providerHandleChain[0]!
        expect(head.origin).toBe('adopted')
        expect(head.handle.agent).toBe(entry.target)
        expect(head.handle.transport).toBe(entry.transport)
        expect(boundByHook).toHaveLength(1)
        expect(boundByHook[0]!.agent).toBe(entry.target)
        if (entry.target === 'pi') {
          expect(isAbsolute(head.handle.nativeId)).toBe(true)
          expect(head.handle.nativeId).toBe(boundByHook[0]!.filePath)
        } else {
          expect(head.handle.nativeId).toBe(boundByHook[0]!.nativeSessionId)
        }
        expect(existsSync(boundByHook[0]!.filePath)).toBe(true)
        // Codex rollout-only safety: never creates an unmigrated state_5.sqlite without _sqlx_migrations
        if (entry.target === 'codex') {
          expect(existsSync(join(targetHome, 'state_5.sqlite'))).toBe(false)
        }
      } finally {
        await journal.close()
        await closeTestAgentSessionDatabase(stateDir)
      }
    }
  })

  it('cleans up materialized artifact and keeps providerHandoff.contextRequired for ir-prompt fallback when host rejects or errors', async () => {
    const fixture = buildGoldenFixture(root)
    const stateDir = join(root, 'state-db-fallback')
    const targetHome = join(root, 'codex-home-fallback')
    const database = await openTestAgentSessionDatabase(stateDir)
    const baseRecord = agentSessionRecordFixture(
      agentSessionLeaseFixture({ sessionId: 'sess-switch-fallback' })
    )
    const seededRecord = {
      ...baseRecord,
      provider: 'claude' as const,
      launchDirectory: root,
      accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: join(root, 'claude-src-fallback') },
      lease: {
        ...baseRecord.lease,
        claimStatus: 'released' as const,
        ownerProcess: null,
        runtimeFence: 1
      }
    }
    let currentRecord = seededRecord
    const store = {
      getRecord: (id: string) => (id === currentRecord.sessionId ? currentRecord : null),
      getConversation: () => null,
      updateRecord: async (
        id: string,
        command: Parameters<typeof applyAgentSessionProviderSwitchCommand>[1]
      ) => {
        if (id !== currentRecord.sessionId) {
          return null
        }
        currentRecord = applyAgentSessionProviderSwitchCommand(currentRecord, command)
        return currentRecord
      }
    }
    const journal = await AgentSessionJournal.open({
      database,
      identity: {
        sessionId: seededRecord.sessionId,
        workspaceId: seededRecord.location.workspaceId,
        hostId: 'local',
        agent: 'claude',
        providerHandle: null
      }
    })

    try {
      await journal.appendItem(
        { provider: 'claude', clientMessageId: 'src-fb-0' },
        {
          kind: 'message',
          role: 'user',
          blocks: [{ type: 'text', text: fixture.messages[0] ? 'SENTINEL_FB_USER' : 'fallback' }]
        },
        { fence: 1, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
      )
      const session = {
        journal,
        params: {
          envelope: {
            sessionId: seededRecord.sessionId,
            clientOperationId: 'op-fb-1',
            expectedRuntimeFence: 1
          },
          agent: 'claude',
          location: seededRecord.location
        },
        child: null
      }
      let rejectedPath = ''
      vi.stubEnv('ORCA_HANDOFF_MODE', 'ir-native')
      const updated = await commitProviderSwitchOnRecord(
        {
          deps: {
            store,
            agents: {
              definition: (agent: string) =>
                agent === 'codex' ? { agent, handleTransport: 'codex-app-server' } : null
            },
            applyNativeProviderHandoff: async (h: { filePath: string }) => {
              rejectedPath = h.filePath
              expect(existsSync(rejectedPath)).toBe(true)
              return false
            },
            now: () => 6000
          },
          sessions: new Map([[seededRecord.sessionId, session]]),
          serialize: async (_id: string, task: () => Promise<unknown>) => task(),
          openConversation: async () => session,
          publish: () => {},
          clearPromptSuggestion: () => {},
          publishWorkChanged: () => {},
          readChildWork: () => undefined,
          childWorkOpen: () => false,
          readStopping: async () => false,
          stopAgent: async () => {},
          now: () => 6000
        } as unknown as Parameters<typeof commitProviderSwitchOnRecord>[0],
        seededRecord.sessionId,
        session as unknown as Parameters<typeof commitProviderSwitchOnRecord>[2],
        seededRecord,
        {
          provider: 'codex',
          accountHome: { variable: 'CODEX_HOME', path: targetHome },
          clientMessageId: 'turn-fb'
        }
      )
      expect(updated).not.toBeNull()
      expect(rejectedPath.length).toBeGreaterThan(0)
      expect(existsSync(rejectedPath)).toBe(false)
      expect(updated!.providerHandleChain).toHaveLength(0)
      expect(updated!.providerHandoff?.contextRequired).toBe(true)

      // Subsequent submission on fallback path with no live-rebind consumer cleanly falls back to ir-prompt.
      const submission: AgentJournalSubmission = {
        clientMessageId: 'turn-fb',
        fence: updated!.lease.runtimeFence,
        payloadFingerprint: 'fp-fb',
        dispatchState: 'pending',
        providerItemId: null,
        reason: null,
        source: { kind: 'user' },
        submittedAt: 7000,
        resolvedAt: null
      }
      await journal.appendSubmission({
        clientMessageId: submission.clientMessageId,
        payloadFingerprint: submission.payloadFingerprint,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Next prompt' }] },
        fence: updated!.lease.runtimeFence
      })
      const dispatched: string[] = []
      const pending = await beginSubmissionHandover(
        {
          sessionId: updated!.sessionId,
          journal,
          fence: updated!.lease.runtimeFence,
          adapter: {
            dispatch: async (input: { body: AgentJournalMessageItem }) => {
              dispatched.push(
                input.body.blocks
                  .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                  .map((b) => b.text)
                  .join('\n')
              )
              return { state: 'accepted' as const, providerItemId: 'codex-fb-1' }
            }
          },
          agents: {},
          failureTextContext: { agentName: 'Codex', kind: 'local' },
          record: () => updated,
          clearProviderHandoff: async () => {},
          currentWork: () => ({ phase: 'idle' }),
          readWork: async () => ({ activeTurn: null, working: false }),
          childWork: () => ({ phase: 'idle' }),
          childWorkOpen: () => false,
          now: () => 7000
        } as unknown as Parameters<typeof beginSubmissionHandover>[0],
        submission,
        () => true,
        () => true
      )
      expect(pending).not.toBeNull()
      await pending!.run(async (resolve) => resolve())
      expect(dispatched).toHaveLength(1)
      expect(dispatched[0]).toContain('SENTINEL_FB_USER')
      expect(dispatched[0]).toContain('Next prompt')
    } finally {
      await journal.close()
      await closeTestAgentSessionDatabase(stateDir)
    }
  })

  it('resolves per-provider target home overrides and WSL2-to-Windows metadata path mapping', () => {
    expect(
      resolveHandoffTargetHome('codex', '/sandbox/codex', {
        ORCA_HANDOFF_CODEX_HOME: '/mnt/c/Users/l/.codex'
      })
    ).toBe('/mnt/c/Users/l/.codex')
    expect(
      resolveHandoffTargetHome('pi', '/sandbox/pi', {
        ORCA_HANDOFF_PI_DIR: '/mnt/c/Users/l/.pi/agent'
      })
    ).toBe('/mnt/c/Users/l/.pi/agent')
    expect(resolveHandoffTargetHome('antigravity', '/sandbox/gemini', {})).toBe('/sandbox/gemini')
    expect(
      resolveHandoffTargetHome('antigravity', '/sandbox/gemini', {
        ORCA_HANDOFF_GEMINI_DIR: '/mnt/c/Users/l/.gemini'
      })
    ).toBe('/mnt/c/Users/l/.gemini')

    expect(resolveHandoffPathMapper({}, 'linux')).toBeUndefined()
    expect(
      resolveHandoffPathMapper({ ORCA_HANDOFF_TARGET_PLATFORM: 'win32' }, 'win32')
    ).toBeUndefined()
    const mapWin = resolveHandoffPathMapper(
      { ORCA_HANDOFF_TARGET_PLATFORM: 'win32', ORCA_HANDOFF_WSL_DISTRO: 'Ubuntu' },
      'linux'
    )
    expect(mapWin).toBeDefined()
    expect(mapWin!('/mnt/c/Users/l/.codex/sessions/a.jsonl')).toBe(
      'C:\\Users\\l\\.codex\\sessions\\a.jsonl'
    )
    expect(mapWin!('/var/tmp/orca-fork-sb/user-data/bots/test')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\var\\tmp\\orca-fork-sb\\user-data\\bots\\test'
    )
    expect(mapWin!('C:\\already\\win')).toBe('C:\\already\\win')
  })

  it('writes Windows-formatted metadata paths into codex rollout and state_5.sqlite when targetPathForMetadata is set', () => {
    const codexHome = join(root, 'codex-win-meta')
    const ir = buildCanonicalIrFromMessages(
      [
        { role: 'user', blocks: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', blocks: [{ type: 'text', text: 'world' }] }
      ],
      { sourceProvider: 'claude', sessionId: 'src-meta', sourceFormat: 'test' }
    )
    const mapPath = (p: string) =>
      p.startsWith(codexHome)
        ? `C:\\Users\\l\\.codex${p.slice(codexHome.length).replace(/\//g, '\\')}`
        : `\\\\wsl.localhost\\Ubuntu${p.replace(/\//g, '\\')}`
    const written = writeCodexNativeSession({
      ir,
      targetHome: codexHome,
      cwd: '/var/tmp/orca-fork-sb/user-data/bots/test',
      initStateDbIfMissing: true,
      targetPathForMetadata: mapPath
    })
    try {
      const lines = readFileSync(written.filePath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> })
      const meta = lines.find((l) => l.type === 'session_meta')!
      expect(meta.payload.cwd).toBe(
        '\\\\wsl.localhost\\Ubuntu\\var\\tmp\\orca-fork-sb\\user-data\\bots\\test'
      )
      expect(meta.payload.runtime_workspace_roots).toEqual([
        '\\\\wsl.localhost\\Ubuntu\\var\\tmp\\orca-fork-sb\\user-data\\bots\\test'
      ])
      const turnCtx = lines.find((l) => l.type === 'turn_context')!
      expect(turnCtx.payload.cwd).toBe(
        '\\\\wsl.localhost\\Ubuntu\\var\\tmp\\orca-fork-sb\\user-data\\bots\\test'
      )
    } finally {
      written.cleanup()
    }
    expect(existsSync(written.filePath)).toBe(false)
  })
})
