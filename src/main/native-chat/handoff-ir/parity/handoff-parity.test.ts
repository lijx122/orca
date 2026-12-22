import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from '../../../sqlite/sync-database'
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
  CODEX_STATE_DB,
  CODEX_VERIFY_RPC_ORDER,
  verifyCodexThreadViaRpcOrder
} from '../writers/codex-writer'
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
  parseAgyDbToCanonical,
  parseClaudeJsonlToCanonical,
  parseCodexRolloutToCanonical,
  parseDshV4JsonlToCanonical,
  parseIrPromptToCanonical,
  parseLegacyExcerptToCanonical,
  parsePiJsonlToCanonical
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

  it('proves legacy 36k drops middle turns/sentinels/images while all 6 IR routes pass 100% with full tool SHA-256', async () => {
    const fixture = buildGoldenFixture(root)
    expect(fixture.totalPayloadBytes).toBeGreaterThan(80_000)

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

    // 1. Legacy 36k excerpt baseline (MUST FAIL parity: drops middle turns & sentinels).
    const legacyText = buildAgentSessionHandoffContext(fixture.messages)
    const legacyParsed = parseLegacyExcerptToCanonical(legacyText)
    const legacyReport = diffCanonicalIr(sourceIr, legacyParsed)
    expect(legacyReport.passed).toBe(false)
    expect(legacyReport.targetTurns).toBeLessThan(sourceIr.turns.length)
    expect(legacyReport.missingSentinels.length).toBeGreaterThan(0)
    expect(legacyReport.toolPayloadShaMatches).toBeLessThan(sourceIr.turns.flatMap((t) => t.toolCalls).length)
    expect(legacyText).toContain('[image] arch-diagram.png')
    expect(legacyText).not.toContain('data:image/png')
    expect(legacyText).not.toContain(sourceIr.turns[0].attachments[0].absPath!)

    // 2. ir-prompt round-trip (PASS all 7 gates including tool SHA-256).
    const irPrompt = renderCanonicalIrPrompt(sourceIr)
    const irPromptParsed = parseIrPromptToCanonical(irPrompt.text)
    const irPromptReport = diffCanonicalIr(sourceIr, irPromptParsed)
    expect(irPromptReport.passed).toBe(true)
    expect(irPromptReport.turnCoverage).toBe(1)
    expect(irPromptReport.sentinelRecall).toBe(1)
    expect(irPromptReport.userTextMatchRate).toBe(1)
    expect(irPromptReport.assistantTextMatchRate).toBe(1)
    expect(irPromptReport.toolMatchRate).toBe(1)
    expect(irPromptReport.toolInputShaMatchRate).toBe(1)
    expect(irPromptReport.toolOutputShaMatchRate).toBe(1)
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
    expect(dshReport.toolInputShaMatchRate).toBe(1)
    expect(dshReport.toolOutputShaMatchRate).toBe(1)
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
    expect(claudeReport.toolInputShaMatchRate).toBe(1)
    expect(claudeReport.toolOutputShaMatchRate).toBe(1)
    expect(claudeParsed.turns[3].toolCalls[0].representation).toBe('text-replay')
    expect(claudeOutcome.result.knownDeltas.some((d) => d.category === 'reasoning')).toBe(true)
    expect(claudeOutcome.result.knownDeltas.some((d) => d.category === 'tool')).toBe(true)

    // 5. pi-writer round-trip (v3 JSONL tree, native thinking/toolCall/toolResult + isError).
    const piOutcome = await materializeNativeHandoff({
      targetProvider: 'pi',
      context: {
        ir: sourceIr,
        targetHome: join(root, 'fake-pi-home'),
        cwd: root,
        sessionId: 'pi-target-1',
        now: 1_700_000_000_000
      }
    })
    expect(piOutcome.route).toBe('native')
    if (piOutcome.route !== 'native') {
      throw new Error('expected native pi outcome')
    }
    const piJsonl = readFileSync(piOutcome.result.filePath, 'utf8')
    const piParsed = parsePiJsonlToCanonical(piJsonl, piOutcome.result.knownDeltas)
    const piReport = diffCanonicalIr(sourceIr, piParsed)
    expect(piReport.passed).toBe(true)
    expect(piReport.silentDropCount).toBe(0)
    expect(piReport.toolInputShaMatchRate).toBe(1)
    expect(piReport.toolOutputShaMatchRate).toBe(1)
    expect(piParsed.turns[1].reasoning).toContain('SENTINEL_REASON_01')
    expect(piParsed.turns[3].toolCalls[0].representation).toBe('structured')
    expect(piParsed.turns[7].toolCalls[0].isError).toBe(true)

    // 6. agy-writer round-trip (pure-code SQLite + protobuf, zero binary template).
    const agyOutcome = await materializeNativeHandoff({
      targetProvider: 'agy',
      context: {
        ir: sourceIr,
        targetHome: join(root, 'fake-agy-home'),
        cwd: root,
        sessionId: '11111111-2222-4333-8444-555555555555',
        now: 1_700_000_000_000
      }
    })
    expect(agyOutcome.route).toBe('native')
    if (agyOutcome.route !== 'native') {
      throw new Error('expected native agy outcome')
    }
    const agyParsed = parseAgyDbToCanonical(agyOutcome.result.filePath, agyOutcome.result.knownDeltas)
    const agyReport = diffCanonicalIr(sourceIr, agyParsed)
    expect(agyReport.passed).toBe(true)
    expect(agyReport.silentDropCount).toBe(0)
    expect(agyReport.toolInputShaMatchRate).toBe(1)
    expect(agyReport.toolOutputShaMatchRate).toBe(1)
    expect(agyParsed.turns[1].reasoning).toContain('SENTINEL_REASON_01')
    expect(agyParsed.turns[7].toolCalls[0].isError).toBe(true)
    expect(agyOutcome.result.knownDeltas.some((d) => d.category === 'tool')).toBe(true)
    // Lock in real AGY 1.6.1 initialization contract verified via isolated ACP session/load.
    const agyCheckDb = new Database(agyOutcome.result.filePath, { readonly: true })
    try {
      const uv = agyCheckDb.pragma('user_version', { simple: true })
      const jm = agyCheckDb.pragma('journal_mode', { simple: true })
      expect(uv).toBe(1)
      expect(String(jm).toLowerCase()).toBe('wal')
    } finally {
      agyCheckDb.close()
    }

    // 7. codex-writer round-trip (paginated rollout + state_5.sqlite threads row + reasoning dropped).
    const codexHome = join(root, 'fake-codex-home')
    const codexOutcome = await materializeNativeHandoff({
      targetProvider: 'codex',
      context: {
        ir: sourceIr,
        targetHome: codexHome,
        cwd: root,
        now: 1_700_000_000_000,
        initStateDbIfMissing: true
      }
    })
    expect(codexOutcome.route).toBe('native')
    if (codexOutcome.route !== 'native') {
      throw new Error('expected native codex outcome')
    }
    const codexJsonl = readFileSync(codexOutcome.result.filePath, 'utf8')
    const codexParsed = parseCodexRolloutToCanonical(codexJsonl, codexOutcome.result.knownDeltas)
    // Codex honestly drops reasoning and declares detail: 'dropped' — verify sentinel recall excludes reasoning-only sentinel or note it.
    expect(
      codexOutcome.result.knownDeltas.some(
        (d) => d.category === 'reasoning' && d.detail === 'dropped'
      )
    ).toBe(true)
    const sourceWithoutReasoningForCodex = {
      ...sourceIr,
      turns: sourceIr.turns.map((t) => ({ ...t, reasoning: null }))
    }
    const codexReport = diffCanonicalIr(sourceWithoutReasoningForCodex, codexParsed)
    expect(codexReport.passed).toBe(true)
    expect(codexReport.silentDropCount).toBe(0)
    expect(codexReport.toolInputShaMatchRate).toBe(1)
    expect(codexReport.toolOutputShaMatchRate).toBe(1)
    // Verify state_5.sqlite threads row was actually written.
    const codexDb = new Database(join(codexHome, CODEX_STATE_DB), { readonly: true })
    try {
      const row = codexDb
        .prepare('SELECT id, history_mode FROM threads WHERE id = ?')
        .get(codexOutcome.result.sessionId) as { id: string; history_mode: string } | undefined
      expect(row?.id).toBe(codexOutcome.result.sessionId)
      expect(row?.history_mode).toBe('paginated')
    } finally {
      codexDb.close()
    }

    // Regression (real Codex 0.169.1 smoke finding): default mode MUST NOT create an unmigrated
    // state_5.sqlite without _sqlx_migrations, otherwise Codex 0.169.1 crashes on migration 1.
    const freshCodexHome = join(root, 'fresh-codex-rollout-only')
    const freshCodexOutcome = await materializeNativeHandoff({
      targetProvider: 'codex',
      context: {
        ir: sourceIr,
        targetHome: freshCodexHome,
        cwd: root,
        now: 1_700_000_001_000
      }
    })
    expect(freshCodexOutcome.route).toBe('native')
    if (freshCodexOutcome.route !== 'native') {
      throw new Error('expected native rollout-only codex outcome')
    }
    expect(existsSync(freshCodexOutcome.result.filePath)).toBe(true)
    expect(existsSync(join(freshCodexHome, CODEX_STATE_DB))).toBe(false)

    // Regression (real Codex 0.169.1 schema): pre-migrated state_5.sqlite with NOT NULL columns
    // and _sqlx_migrations accepts the row cleanly and cleanup() deletes only the inserted row.
    const migratedCodexHome = join(root, 'migrated-codex-home')
    mkdirSync(migratedCodexHome, { recursive: true })
    const migratedDbPath = join(migratedCodexHome, CODEX_STATE_DB)
    const migratedDb = new Database(migratedDbPath)
    migratedDb.exec(`
      CREATE TABLE _sqlx_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL);
      INSERT INTO _sqlx_migrations (version, description) VALUES (1, 'init');
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        model_provider TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        sandbox_policy TEXT NOT NULL,
        approval_mode TEXT NOT NULL,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        has_user_event INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        cli_version TEXT NOT NULL DEFAULT '',
        first_user_message TEXT NOT NULL DEFAULT '',
        memory_mode TEXT NOT NULL DEFAULT 'enabled',
        model TEXT,
        reasoning_effort TEXT,
        created_at_ms INTEGER,
        updated_at_ms INTEGER,
        thread_source TEXT,
        preview TEXT NOT NULL DEFAULT '',
        recency_at INTEGER NOT NULL DEFAULT 0,
        recency_at_ms INTEGER NOT NULL DEFAULT 0,
        history_mode TEXT NOT NULL DEFAULT 'legacy',
        is_pinned INTEGER NOT NULL DEFAULT 0,
        originator TEXT
      );
    `)
    migratedDb.close()
    const migratedOutcome = await materializeNativeHandoff({
      targetProvider: 'codex',
      context: {
        ir: sourceIr,
        targetHome: migratedCodexHome,
        cwd: root,
        now: 1_700_000_002_000
      }
    })
    expect(migratedOutcome.route).toBe('native')
    if (migratedOutcome.route !== 'native') {
      throw new Error('expected native migrated codex outcome')
    }
    const migratedRead = new Database(migratedDbPath, { readonly: true })
    try {
      const row = migratedRead
        .prepare('SELECT id, cli_version, history_mode, originator FROM threads WHERE id = ?')
        .get(migratedOutcome.result.sessionId) as
        | { id: string; cli_version: string; history_mode: string; originator: string }
        | undefined
      expect(row).toEqual({
        id: migratedOutcome.result.sessionId,
        cli_version: '0.169.1',
        history_mode: 'paginated',
        originator: 'orca-handoff'
      })
    } finally {
      migratedRead.close()
    }
    migratedOutcome.result.cleanup()
    expect(existsSync(migratedOutcome.result.filePath)).toBe(false)
    const afterCleanup = new Database(migratedDbPath, { readonly: true })
    try {
      const count = afterCleanup
        .prepare('SELECT COUNT(*) AS c FROM threads WHERE id = ?')
        .get(migratedOutcome.result.sessionId) as { c: number }
      expect(count.c).toBe(0)
    } finally {
      afterCleanup.close()
    }

    // Emit machine-readable 7-row parity summary table for CI log verification.
    console.info(
      '[parity-summary]',
      JSON.stringify(
        [
          legacyReport,
          irPromptReport,
          dshReport,
          claudeReport,
          piReport,
          agyReport,
          codexReport
        ].map((r) => ({
          format: r.targetFormat,
          passed: r.passed,
          turns: `${r.targetTurns}/${r.sourceTurns}`,
          sentinels: `${r.sourceSentinels.length - r.missingSentinels.length}/${r.sourceSentinels.length}`,
          missingSentinels: r.missingSentinels,
          userText: Number(r.userTextMatchRate.toFixed(4)),
          assistantText: Number(r.assistantTextMatchRate.toFixed(4)),
          tools: `${r.targetTools}/${r.sourceTools}`,
          toolShaBoth: `${r.toolPayloadShaMatches}/${r.sourceTools}`,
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

  it('spills oversized tool outputs to disk and verifies full SHA-256 parity via spillPath', () => {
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

    // Full SHA-256 parity passes by reading back spillPath from disk.
    const parsedSpilled = parseIrPromptToCanonical(rendered.text)
    const report = diffCanonicalIr(sourceIr, parsedSpilled)
    expect(report.passed).toBe(true)
    expect(report.toolOutputShaMatchRate).toBe(1)
    expect(report.toolInputShaMatchRate).toBe(1)
  })

  it('enforces Codex resume-before-read ordering and cleans up files + SQLite rows on verifier failure', async () => {
    const fixture = buildGoldenFixture(root)
    const sourceIr = buildCanonicalIrFromMessages(fixture.messages, {
      sourceProvider: 'dsh',
      sessionId: 'fallback-1'
    })

    // All 5 providers are nativeWritable.
    for (const provider of ['dsh', 'claude', 'pi', 'agy', 'codex'] as const) {
      expect(HANDOFF_WRITER_CAPABILITIES[provider].nativeWritable).toBe(true)
    }

    // Unknown provider cleanly falls back to ir-prompt.
    const unknownOutcome = await materializeNativeHandoff({
      targetProvider: 'unknown-provider',
      context: { ir: sourceIr, targetHome: join(root, 'unknown'), cwd: root }
    })
    expect(unknownOutcome.route).toBe('ir-prompt')

    // Codex verifier ordering contract: ALWAYS thread/resume before thread/read(includeTurns: true).
    const rpcCalls: string[] = []
    const orderResult = await verifyCodexThreadViaRpcOrder(
      {
        resumeThread: async () => {
          rpcCalls.push('thread/resume')
          return { ok: true }
        },
        readThread: async (_id, opts) => {
          expect(opts.includeTurns).toBe(true)
          rpcCalls.push('thread/read')
          return { ok: true, turnCount: 6 }
        }
      },
      'test-thread-id',
      1
    )
    expect(orderResult.verified).toBe(true)
    expect(rpcCalls).toEqual([...CODEX_VERIFY_RPC_ORDER])

    // Verifier rejection cleans up newly created files for every Phase 2 & 3 writer (including Codex DB row).
    for (const provider of ['dsh', 'claude', 'pi', 'agy', 'codex'] as const) {
      const targetHome = join(root, `reject-${provider}`)
      let createdPath = ''
      let createdId = ''
      const rejected = await materializeNativeHandoff({
        targetProvider: provider,
        context: {
          ir: sourceIr,
          targetHome,
          cwd: root,
          ...(provider === 'codex' ? { initStateDbIfMissing: true } : {}),
          ...(provider === 'agy' ? { sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } : {})
        },
        verify: (res) => {
          createdPath = res.filePath
          createdId = res.sessionId
          expect(existsSync(createdPath)).toBe(true)
          return false
        }
      })
      expect(rejected.route).toBe('ir-prompt')
      expect(createdPath.length).toBeGreaterThan(0)
      expect(existsSync(createdPath)).toBe(false)

      if (provider === 'codex') {
        const db = new Database(join(targetHome, CODEX_STATE_DB), { readonly: true })
        try {
          const leftover = db
            .prepare('SELECT id FROM threads WHERE id = ?')
            .get(createdId)
          expect(leftover).toBeUndefined()
        } finally {
          db.close()
        }
      }
    }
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
