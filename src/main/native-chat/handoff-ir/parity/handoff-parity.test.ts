import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildAgentSessionHandoffContext } from '../../../../shared/native-chat/transcript/agent-session-handoff-context'
import { buildStructuredAgentSessionProviderHandoffText } from '../../agent-session-wire/operations/structured-agent-session-provider-handoff'
import {
  MAX_ATTACHMENT_BYTES,
  materializeAttachment,
  verifyAttachmentOnDisk
} from '../attachments'
import { buildCanonicalIrFromMessages } from '../canonical-ir'
import { renderCanonicalIrPrompt } from '../render-prompt'
import {
  HANDOFF_WRITER_CAPABILITIES,
  materializeNativeHandoff
} from '../writers/registry'
import { diffCanonicalIr } from './diff'
import {
  buildGoldenFixture,
  SYNTHETIC_PNG_DATA_URL
} from './golden-fixture'
import {
  parseClaudeJsonlToCanonical,
  parseDshV4JsonlToCanonical,
  parseIrPromptToCanonical,
  parseLegacyExcerptToCanonical
} from './parsers'

describe('handoff-ir parity & safety suite', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-handoff-ir-test-'))
    vi.unstubAllEnvs()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('proves legacy 36k handoff drops middle sentinels, reasoning, and inline images while IR routes pass 100%', async () => {
    const fixture = buildGoldenFixture(root)
    const attachRoot = join(root, 'attachments')
    const sourceIr = buildCanonicalIrFromMessages(fixture.messages, {
      sourceProvider: 'dsh',
      sessionId: 'golden-session-1',
      sourceFormat: 'orca-journal',
      attachment: {
        attachmentRoot: attachRoot,
        sessionId: 'golden-session-1'
      }
    })

    expect(sourceIr.turns).toHaveLength(12)
    expect(sourceIr.turns[0].attachments[0].exists).toBe(true)
    expect(sourceIr.turns[1].attachments[0].exists).toBe(true)
    expect(sourceIr.turns[1].attachments[0].sha256).toBe(fixture.localFileSha256)

    // 1. Legacy 36k excerpt baseline (expected to FAIL parity).
    const legacyText = buildAgentSessionHandoffContext(fixture.messages)
    const legacyParsed = parseLegacyExcerptToCanonical(legacyText)
    const legacyReport = diffCanonicalIr(sourceIr, legacyParsed)
    expect(legacyReport.passed).toBe(false)
    expect(legacyReport.missingSentinels.length).toBeGreaterThan(0)
    // Inline data URL is dropped by legacy (keeps only alt label with no materialized path).
    expect(legacyText).toContain('[image] arch-diagram.png')
    expect(legacyText).not.toContain('data:image/png')
    expect(legacyText).not.toContain(sourceIr.turns[0].attachments[0].absPath!)

    // 2. ir-prompt round-trip (expected to PASS all 6 gates).
    const irPrompt = renderCanonicalIrPrompt(sourceIr)
    const irPromptParsed = parseIrPromptToCanonical(irPrompt.text)
    const irPromptReport = diffCanonicalIr(sourceIr, irPromptParsed)
    expect(irPromptReport.passed).toBe(true)
    expect(irPromptReport.turnCoverage).toBe(1)
    expect(irPromptReport.sentinelRecall).toBe(1)
    expect(irPromptReport.userTextMatchRate).toBe(1)
    expect(irPromptReport.assistantTextMatchRate).toBe(1)
    expect(irPromptReport.toolMatchRate).toBe(1)
    expect(irPromptReport.attachmentIntegrityRate).toBe(1)
    expect(irPromptReport.silentDropCount).toBe(0)
    expect(irPrompt.text).toContain(fixture.errorCode)

    // 3. dsh-writer round-trip (structured tools + reasoning preserved).
    const dshOutcome = await materializeNativeHandoff({
      targetProvider: 'dsh',
      context: {
        ir: sourceIr,
        targetHome: join(root, 'fake-dsh-home'),
        cwd: root,
        sessionId: 'dsh-target-1',
        now: 1_700_000_000_000
      }
    })
    expect(dshOutcome.route).toBe('native')
    if (dshOutcome.route !== 'native') {
      throw new Error('expected native dsh outcome')
    }
    const dshJsonl = readFileSync(dshOutcome.result.filePath, 'utf8')
    const dshParsed = parseDshV4JsonlToCanonical(dshJsonl)
    const dshReport = diffCanonicalIr(sourceIr, dshParsed)
    expect(dshReport.passed).toBe(true)
    expect(dshReport.silentDropCount).toBe(0)
    expect(dshParsed.turns[1].reasoning).toContain('SENTINEL_REASON_01')
    expect(dshParsed.turns[3].toolCalls[0].representation).toBe('structured')
    expect(dshParsed.turns[7].toolCalls[0].isError).toBe(true)

    // 4. claude-writer round-trip (NO thinking signature, text-replay tools, honest knownDeltas).
    const claudeOutcome = await materializeNativeHandoff({
      targetProvider: 'claude',
      context: {
        ir: sourceIr,
        targetHome: join(root, 'fake-claude-home'),
        cwd: root,
        sessionId: 'claude-target-1',
        now: 1_700_000_000_000
      }
    })
    expect(claudeOutcome.route).toBe('native')
    if (claudeOutcome.route !== 'native') {
      throw new Error('expected native claude outcome')
    }
    const claudeJsonl = readFileSync(claudeOutcome.result.filePath, 'utf8')
    expect(claudeJsonl).not.toContain('"type":"thinking"')
    expect(claudeJsonl).not.toContain('"signature"')
    expect(claudeJsonl).not.toContain('"type":"tool_use"')
    const claudeParsed = parseClaudeJsonlToCanonical(claudeJsonl, claudeOutcome.result.knownDeltas)
    const claudeReport = diffCanonicalIr(sourceIr, claudeParsed)
    expect(claudeReport.passed).toBe(true)
    expect(claudeReport.silentDropCount).toBe(0)
    expect(claudeParsed.turns[3].toolCalls[0].representation).toBe('text-replay')
    expect(claudeOutcome.result.knownDeltas.some((d) => d.category === 'reasoning')).toBe(true)
    expect(claudeOutcome.result.knownDeltas.some((d) => d.category === 'tool')).toBe(true)

    // Emit machine-readable parity table for CI log verification.
    console.info(
      '[parity-summary]',
      JSON.stringify(
        [legacyReport, irPromptReport, dshReport, claudeReport].map((r) => ({
          format: r.targetFormat,
          passed: r.passed,
          turns: `${r.targetTurns}/${r.sourceTurns}`,
          sentinels: `${r.sourceSentinels.length - r.missingSentinels.length}/${r.sourceSentinels.length}`,
          missingSentinels: r.missingSentinels,
          userText: Number(r.userTextMatchRate.toFixed(4)),
          assistantText: Number(r.assistantTextMatchRate.toFixed(4)),
          tools: `${r.targetTools}/${r.sourceTools}`,
          attachments: `${r.targetVerifiedAttachments}/${r.sourceVerifiedAttachments}`,
          silentDrops: r.silentDropCount,
          knownDeltaCategories: [...new Set(r.knownDeltas.map((d) => d.category))]
        }))
      )
    )
  })

  it('enforces attachment security boundaries and content-hash deduplication', () => {
    const fixture = buildGoldenFixture(root)
    const attachRoot = join(root, 'attachments')

    // Traversal blocked
    const trav = materializeAttachment(
      { kind: 'image', path: fixture.traversalPath, alt: 'evil.png' },
      { attachmentRoot: attachRoot, sessionId: 'sec-1' }
    )
    expect(trav.status).toBe('blocked')
    expect(trav.exists).toBe(false)

    // Sensitive .env blocked
    const envBlock = materializeAttachment(
      { kind: 'file', path: fixture.envFilePath, alt: '.env' },
      { attachmentRoot: attachRoot, sessionId: 'sec-1' }
    )
    expect(envBlock.status).toBe('blocked')
    expect(envBlock.exists).toBe(false)

    // Oversized base64 blocked (>5MB)
    const oversized = `data:image/png;base64,${'A'.repeat(Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 16_000)}`
    const big = materializeAttachment(
      { kind: 'image', url: oversized, alt: 'huge.png' },
      { attachmentRoot: attachRoot, sessionId: 'sec-1' }
    )
    expect(big.status).toBe('oversized')
    expect(big.exists).toBe(false)

    // Dedup on identical inline PNG
    const first = materializeAttachment(
      { kind: 'image', url: SYNTHETIC_PNG_DATA_URL, alt: 'snap.png' },
      { attachmentRoot: attachRoot, sessionId: 'sec-1' }
    )
    const second = materializeAttachment(
      { kind: 'image', url: SYNTHETIC_PNG_DATA_URL, alt: 'snap.png' },
      { attachmentRoot: attachRoot, sessionId: 'sec-1' }
    )
    expect(first.status).toBe('ok')
    expect(second.status).toBe('ok')
    if (first.status === 'ok' && second.status === 'ok') {
      expect(second.deduped).toBe(true)
      expect(second.absPath).toBe(first.absPath)
      expect(verifyAttachmentOnDisk(first.absPath, first.sha256)).toBe(true)
    }
  })

  it('spills oversized tool outputs to disk without silent middle truncation', () => {
    const fixture = buildGoldenFixture(root)
    const sourceIr = buildCanonicalIrFromMessages(fixture.messages, {
      sourceProvider: 'dsh',
      sessionId: 'spill-1',
      attachment: { attachmentRoot: join(root, 'attachments'), sessionId: 'spill-1' }
    })
    const spillDir = join(root, 'spills')
    const rendered = renderCanonicalIrPrompt(sourceIr, {
      maxToolOutputChars: 2_000,
      spillDir
    })
    expect(rendered.spilledOutputs).toHaveLength(1)
    const spill = rendered.spilledOutputs[0]
    expect(existsSync(spill.spillPath)).toBe(true)
    expect(readFileSync(spill.spillPath, 'utf8')).toContain('SENTINEL_TOOL_TAIL_99')
    expect(rendered.text).toContain(spill.spillPath)
  })

  it('cleans up created files and falls back to ir-prompt on verifier failure or Phase 3 providers', async () => {
    const fixture = buildGoldenFixture(root)
    const sourceIr = buildCanonicalIrFromMessages(fixture.messages, {
      sourceProvider: 'dsh',
      sessionId: 'fallback-1'
    })

    // Phase 3 providers declare honest fallback.
    for (const provider of ['codex', 'agy', 'pi'] as const) {
      expect(HANDOFF_WRITER_CAPABILITIES[provider].nativeWritable).toBe(false)
      expect(HANDOFF_WRITER_CAPABILITIES[provider].phase).toBe(3)
      const outcome = await materializeNativeHandoff({
        targetProvider: provider,
        context: { ir: sourceIr, targetHome: join(root, provider), cwd: root }
      })
      expect(outcome.route).toBe('ir-prompt')
    }

    // Verifier rejection deletes the newly created file.
    let createdPath = ''
    const rejected = await materializeNativeHandoff({
      targetProvider: 'claude',
      context: { ir: sourceIr, targetHome: join(root, 'reject-claude'), cwd: root, sessionId: 'rej-1' },
      verify: (res) => {
        createdPath = res.filePath
        expect(existsSync(createdPath)).toBe(true)
        return false
      }
    })
    expect(rejected.route).toBe('ir-prompt')
    expect(createdPath.length).toBeGreaterThan(0)
    expect(existsSync(createdPath)).toBe(false)
  })

  it('switches buildStructuredAgentSessionProviderHandoffText to lossless IR when ORCA_HANDOFF_MODE=ir-prompt', async () => {
    const fixture = buildGoldenFixture(root)
    const items = fixture.messages.map((m, idx) => ({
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
    const capturedBoundaries: unknown[] = []
    const reads = {
      continuationContext: async (boundary?: unknown) => {
        capturedBoundaries.push(boundary)
        return {
          cursor: { epoch: '1', sequence: items.length },
          items,
          submissions: [],
          continued: [],
          truncated: false
        }
      },
      continuationExcerpts: async () => [],
      threadGoalSource: async () => ({ goal: null, row: null })
    }

    vi.stubEnv('ORCA_HANDOFF_MODE', 'ir-prompt')
    const result = await buildStructuredAgentSessionProviderHandoffText(
      { reads } as never,
      'current-msg',
      2
    )
    expect(capturedBoundaries[0]).toMatchObject({ fullExport: true })
    expect(result).not.toBeNull()
    expect(result).toContain('<<<ORCA_HANDOFF_IR_START')
    expect(result).toContain('SENTINEL_MID_01')
    expect(result).toContain('SENTINEL_MID_02')
    expect(result).toContain('SENTINEL_MID_03')
    expect(result).toContain('SENTINEL_REASON_01')
    expect(result).toContain(fixture.errorCode)
  })
})
