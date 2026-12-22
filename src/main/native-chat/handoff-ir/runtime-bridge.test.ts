import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

  it('wires beginSubmissionHandover to native resume handle without duplicating excerpt text', async () => {
    const fixture = buildGoldenFixture(root)
    const priorItems = fixture.messages.map((m, idx) => ({
      itemId: `item-${idx}`,
      identity: { provider: 'dsh', clientMessageId: `c-${idx}` },
      observedAt: m.timestamp,
      sequence: idx + 1,
      sequenceIndex: 0,
      revision: 1,
      ownerFence: 1,
      body: {
        kind: 'message' as const,
        role: m.role,
        blocks: m.blocks
      }
    }))

    const dispatchedTexts: string[] = []
    const boundHandles: { agent: string; nativeSessionId: string; filePath: string }[] = []
    let clearedHandoff = false
    const piHome = join(root, 'isolated-pi-home')

    vi.stubEnv('ORCA_HANDOFF_MODE', 'ir-native')

    const mockJournal = {
      reads: {
        itemBody: async () => ({
          kind: 'message' as const,
          role: 'user' as const,
          blocks: [{ type: 'text' as const, text: 'Continue cleanly on Pi.' }]
        }),
        continuationContext: async () => ({
          cursor: { epoch: '1', sequence: priorItems.length },
          items: priorItems,
          submissions: [],
          continued: [],
          truncated: false
        }),
        continuationExcerpts: async () => [],
        threadGoalSource: async () => ({ goal: null, row: null })
      },
      prepareHandover: async () => ({ carried: null, personal: [] }),
      resolveDispatch: async () => {}
    }

    const handoverCtx = {
      sessionId: 'sess-ir-native-1',
      journal: mockJournal,
      fence: 2,
      adapter: {
        dispatch: async (input: { body: { blocks: { type: string; text?: string }[] } }) => {
          dispatchedTexts.push(
            input.body.blocks
              .filter((b) => b.type === 'text')
              .map((b) => b.text ?? '')
              .join('\n')
          )
          return { state: 'accepted' as const }
        }
      },
      agents: {},
      failureTextContext: {},
      record: () => ({
        provider: 'pi',
        accountHome: { variable: 'PI_CODING_AGENT_DIR', path: piHome },
        launchDirectory: root,
        providerSwitchedAtFence: 2,
        providerHandoff: {
          fromProvider: 'dsh',
          toProvider: 'pi',
          switchedAt: 2000,
          switchBoundaryOperationId: 'sw-1',
          contextRequired: true
        },
        lease: { runtimeFence: 2 }
      }),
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
      currentWork: () => undefined,
      readWork: async () => undefined,
      childWork: () => [],
      childWorkOpen: async () => false,
      now: () => 3000
    }

    const pending = await beginSubmissionHandover(
      handoverCtx as unknown as Parameters<typeof beginSubmissionHandover>[0],
      {
        clientMessageId: 'msg-after-switch',
        fence: 2,
        submittedAt: 3000,
        body: {
          kind: 'message',
          role: 'user',
          blocks: [{ type: 'text', text: 'Continue cleanly on Pi.' }]
        }
      } as unknown as Parameters<typeof beginSubmissionHandover>[1],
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
  })
})
