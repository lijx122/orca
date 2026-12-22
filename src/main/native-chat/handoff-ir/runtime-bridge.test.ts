import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { buildGoldenFixture } from './parity/golden-fixture'
import {
  resolveProviderHandoffForMode,
  type NativeHandoffResumeHandle
} from './runtime-bridge'
import { beginSubmissionHandover } from '../agent-session-wire/delivery/structured-agent-session-handover'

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
})
