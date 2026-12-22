import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import Database from '../../../sqlite/sync-database'
import type {
  CanonicalAttachment,
  CanonicalHandoffIr,
  CanonicalToolCall,
  KnownDelta
} from '../canonical-ir'
import type { NativeWriteContext, NativeWriteResult } from './registry'

export const CODEX_CLI_VERSION_DEFAULT = '0.169.1'
export const CODEX_HISTORY_MODE = 'paginated'
export const CODEX_STATE_DB = 'state_5.sqlite'
export const CODEX_REPLAY_TOOL_PREFIX = '[orca-replay:tool]'
export const CODEX_REPLAY_ATTACHMENT_PREFIX = '[orca-replay:attachment]'

/** Verified Codex 0.169.1 RPC ordering contract: resume MUST precede read(includeTurns: true). */
export const CODEX_VERIFY_RPC_ORDER = ['thread/resume', 'thread/read'] as const

const ALLOWED_VERSION_PREFIXES = ['0.130.', '0.131.', '0.135.', '0.14', '0.15', '0.16']

const THREADS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS threads (
  id text PRIMARY KEY,
  rollout_path text NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL,
  source text NOT NULL,
  model_provider text NOT NULL,
  cwd text NOT NULL,
  title text NOT NULL,
  sandbox_policy text NOT NULL,
  approval_mode text NOT NULL,
  tokens_used integer NOT NULL DEFAULT 0,
  has_user_event integer NOT NULL DEFAULT 0,
  archived integer NOT NULL DEFAULT 0,
  cli_version text NOT NULL DEFAULT '',
  first_user_message text NOT NULL DEFAULT '',
  memory_mode text NOT NULL DEFAULT 'enabled',
  model text,
  reasoning_effort text,
  created_at_ms integer,
  updated_at_ms integer,
  thread_source text,
  preview text NOT NULL DEFAULT '',
  recency_at integer NOT NULL DEFAULT 0,
  recency_at_ms integer NOT NULL DEFAULT 0,
  history_mode text NOT NULL DEFAULT 'legacy',
  is_pinned integer NOT NULL DEFAULT 0,
  originator text
);
`

const REQUIRED_THREAD_COLUMNS = [
  'id',
  'rollout_path',
  'created_at',
  'updated_at',
  'source',
  'model_provider',
  'cwd',
  'title',
  'sandbox_policy',
  'approval_mode'
] as const

const OPTIONAL_THREAD_COLUMNS = [
  'tokens_used',
  'has_user_event',
  'archived',
  'cli_version',
  'first_user_message',
  'memory_mode',
  'model',
  'reasoning_effort',
  'created_at_ms',
  'updated_at_ms',
  'thread_source',
  'preview',
  'recency_at',
  'recency_at_ms',
  'history_mode',
  'is_pinned',
  'originator'
] as const

export function uuid7(nowMs = Date.now()): string {
  const b = randomBytes(16)
  const ms = BigInt(nowMs)
  b[0] = Number((ms >> 40n) & 0xffn)
  b[1] = Number((ms >> 32n) & 0xffn)
  b[2] = Number((ms >> 24n) & 0xffn)
  b[3] = Number((ms >> 16n) & 0xffn)
  b[4] = Number((ms >> 8n) & 0xffn)
  b[5] = Number(ms & 0xffn)
  b[6] = (b[6] & 0x0f) | 0x70
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export function codexVerbatimPath(p: string): string {
  if (process.platform !== 'win32' || /^\\\\\?\\/.test(p)) {
    return p
  }
  return p.startsWith('\\\\') ? `\\\\?\\UNC\\${p.slice(2)}` : `\\\\?\\${p}`
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function codexRolloutPathFor(targetHome: string, threadId: string, nowMs: number): string {
  const d = new Date(nowMs)
  const dir = join(
    resolve(targetHome),
    'sessions',
    String(d.getFullYear()),
    pad2(d.getMonth() + 1),
    pad2(d.getDate())
  )
  const stamp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}`
  return join(dir, `rollout-${stamp}-${threadId}.jsonl`)
}

function listRollouts(root: string, depth = 0): string[] {
  if (depth > 4 || !existsSync(root)) {
    return []
  }
  const out: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      out.push(...listRollouts(full, depth + 1))
    } else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

export function detectCodexRolloutFormat(targetHome: string): {
  found: boolean
  ok: boolean
  cliVersion: string | null
  historyMode: string | null
  file: string | null
} {
  const files = listRollouts(join(resolve(targetHome), 'sessions'))
  if (files.length === 0) {
    return { found: false, ok: true, cliVersion: null, historyMode: null, file: null }
  }
  files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  const newest = files[0]
  let cliVersion: string | null = null
  let historyMode: string | null = null
  try {
    const first = readFileSync(newest, 'utf8').split('\n', 1)[0] ?? ''
    const row = JSON.parse(first) as {
      type?: string
      payload?: { cli_version?: string; history_mode?: string }
    }
    if (row.type === 'session_meta') {
      cliVersion = typeof row.payload?.cli_version === 'string' ? row.payload.cli_version : null
      historyMode =
        typeof row.payload?.history_mode === 'string' ? row.payload.history_mode : 'legacy'
    }
  } catch {
    cliVersion = null
    historyMode = null
  }
  const versionOk =
    Boolean(cliVersion) &&
    ALLOWED_VERSION_PREFIXES.some((prefix) => cliVersion!.startsWith(prefix))
  return {
    found: true,
    ok: versionOk && historyMode === CODEX_HISTORY_MODE,
    cliVersion,
    historyMode,
    file: newest
  }
}

function formatToolReplay(tool: CanonicalToolCall): string {
  const replay: CanonicalToolCall = { ...tool, representation: 'text-replay' }
  return `${CODEX_REPLAY_TOOL_PREFIX} ${JSON.stringify(replay)}`
}

function formatAttachmentReplay(att: CanonicalAttachment): string {
  return `${CODEX_REPLAY_ATTACHMENT_PREFIX} ${JSON.stringify(att)}`
}

function renderTurnText(turn: {
  text: string
  toolCalls: CanonicalToolCall[]
  attachments: CanonicalAttachment[]
}): string {
  const parts: string[] = []
  if (turn.text.length > 0) {
    parts.push(turn.text)
  }
  for (const tool of turn.toolCalls) {
    parts.push(formatToolReplay(tool))
  }
  for (const att of turn.attachments) {
    parts.push(formatAttachmentReplay(att))
  }
  return parts.join('\n')
}

export type CodexRolloutRow = {
  timestamp: string
  ordinal: number
  type: string
  payload: Record<string, unknown>
  metadata?: Record<string, unknown>
}

export function buildCodexRolloutRows(
  ir: CanonicalHandoffIr,
  opts: { threadId: string; cwd: string; cliVersion: string; now: number }
): { rows: CodexRolloutRow[]; knownDeltas: KnownDelta[]; title: string } {
  const knownDeltas: KnownDelta[] = ir.knownDeltas.map((d) => ({ ...d }))
  let droppedReasoningCount = 0
  let toolReplayCount = 0
  let imagePathRefCount = 0

  const rows: CodexRolloutRow[] = []
  let ordinal = 0
  let historySequence = 1
  let clock = opts.now - (ir.turns.length * 4 + 8) * 1000
  const push = (
    type: string,
    payload: Record<string, unknown>,
    withHistoryMeta = false
  ): void => {
    clock += 10
    const row: CodexRolloutRow = {
      timestamp: new Date(clock).toISOString(),
      ordinal,
      type,
      payload
    }
    ordinal += 1
    if (withHistoryMeta) {
      row.metadata = {
        history_sequence: historySequence,
        sampled_through_sequence: 0,
        client_authored: false
      }
      historySequence += 1
    }
    rows.push(row)
  }

  push('session_meta', {
    id: opts.threadId,
    session_id: opts.threadId,
    timestamp: new Date(clock).toISOString(),
    cwd: opts.cwd,
    runtime_workspace_roots: [opts.cwd],
    originator: 'orca-handoff',
    cli_version: opts.cliVersion,
    source: 'cli',
    thread_source: 'user',
    model_provider: 'openai',
    history_mode: CODEX_HISTORY_MODE
  })

  // Group turns into user-anchored Codex task turns, preserving every turn 1:1.
  let activeTurnId: string | null = null
  let activeStartMs = clock
  let lastAssistantText = ''
  let title = 'Handoff session'

  const closeTurn = (): void => {
    if (!activeTurnId) {
      return
    }
    const startedAt = Math.floor(activeStartMs / 1000)
    push('event_msg', {
      type: 'task_complete',
      root_turn_id: activeTurnId,
      turn_id: activeTurnId,
      last_agent_message: lastAssistantText,
      started_at: startedAt,
      completed_at: startedAt + 1,
      duration_ms: 1000
    })
    activeTurnId = null
    lastAssistantText = ''
  }

  const openTurn = (): string => {
    const turnId = uuid7(clock)
    activeTurnId = turnId
    activeStartMs = clock
    const startedAt = Math.floor(activeStartMs / 1000)
    push('event_msg', {
      type: 'task_started',
      turn_attribution: {
        turn_id: turnId,
        turn_trigger: 'user',
        parent_turn_id: null,
        initiating_agent_path: null,
        root_turn_id: turnId
      },
      turn_id: turnId,
      root_turn_id: turnId,
      started_at: startedAt
    })
    push('turn_context', {
      turn_id: turnId,
      root_turn_id: turnId,
      cwd: opts.cwd,
      approval_policy: 'never',
      sandbox_policy: { type: 'read-only' },
      summary: 'none'
    })
    return turnId
  }

  for (const turn of ir.turns) {
    if (turn.reasoning && turn.reasoning.trim().length > 0) {
      droppedReasoningCount += 1
    }
    toolReplayCount += turn.toolCalls.length
    for (const att of turn.attachments) {
      if (att.kind === 'image' && att.representation === 'path-ref') {
        imagePathRefCount += 1
      }
    }
    const text = renderTurnText(turn)
    if (turn.role === 'user') {
      closeTurn()
      const turnId = openTurn()
      if (title === 'Handoff session' && text.length > 0) {
        title = text.replace(/\s+/g, ' ').slice(0, 160)
      }
      push(
        'response_item',
        {
          type: 'message',
          id: `msg_${randomUUID()}`,
          role: 'user',
          content: [{ type: 'input_text', text }],
          internal_chat_message_metadata_passthrough: {
            turn_id: turnId,
            content_item_kinds: ['user.text'],
            content_item_metadata: [{ provenance: { type: 'user' } }]
          }
        },
        true
      )
      push('event_msg', {
        type: 'item_completed',
        thread_id: opts.threadId,
        turn_id: turnId,
        item: {
          type: 'UserMessage',
          id: uuid7(clock + 1),
          client_id: randomUUID(),
          content: [{ type: 'text', text, text_elements: [] }]
        },
        started_at_ms: clock + 1,
        completed_at_ms: clock + 1
      })
    } else {
      const turnId = activeTurnId ?? openTurn()
      const msgId = `msg_${randomUUID()}`
      push('event_msg', {
        type: 'item_completed',
        thread_id: opts.threadId,
        turn_id: turnId,
        item: {
          type: 'AgentMessage',
          id: msgId,
          content: [{ type: 'Text', text }],
          phase: 'final_answer'
        },
        content_token_count: 0,
        started_at_ms: clock,
        completed_at_ms: clock + 1
      })
      push(
        'response_item',
        {
          type: 'message',
          status: 'completed',
          id: msgId,
          role: 'assistant',
          content: [{ type: 'output_text', text, annotations: [], logprobs: [] }],
          phase: 'final_answer',
          internal_chat_message_metadata_passthrough: { turn_id: turnId }
        },
        true
      )
      lastAssistantText = text
    }
  }
  closeTurn()

  if (droppedReasoningCount > 0) {
    knownDeltas.push({
      category: 'reasoning',
      detail: 'dropped',
      count: droppedReasoningCount
    })
  }
  if (toolReplayCount > 0) {
    knownDeltas.push({
      category: 'tool',
      detail: 'textualized-tool-replay-no-synthetic-function-call',
      count: toolReplayCount
    })
  }
  if (imagePathRefCount > 0) {
    knownDeltas.push({
      category: 'image',
      detail: 'native-image-block-replaced-with-verified-local-path-ref',
      count: imagePathRefCount
    })
  }

  return { rows, knownDeltas, title }
}

function ensureDirsTracking(dir: string): string[] {
  const created: string[] = []
  let current = resolve(dir)
  for (;;) {
    if (existsSync(current)) {
      break
    }
    created.push(current)
    const parent = dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }
  if (created.length > 0) {
    mkdirSync(dir, { recursive: true })
  }
  return created.reverse()
}

function insertThreadRowIfAvailable(opts: {
  dbPath: string
  threadId: string
  rolloutPath: string
  cwd: string
  nowMs: number
  cliVersion: string
  title: string
  initStateDbIfMissing: boolean
  mapPath?: (hostPath: string) => string
}): { inserted: boolean; dbPath: string; storedRolloutPath: string } {
  const storedRolloutPath = opts.mapPath
    ? opts.mapPath(opts.rolloutPath)
    : codexVerbatimPath(opts.rolloutPath)
  const storedCwd = opts.mapPath ? opts.mapPath(opts.cwd) : codexVerbatimPath(opts.cwd)
  if (!existsSync(opts.dbPath)) {
    if (!opts.initStateDbIfMissing) {
      return { inserted: false, dbPath: opts.dbPath, storedRolloutPath }
    }
    mkdirSync(dirname(opts.dbPath), { recursive: true })
  }
  const db = new Database(opts.dbPath)
  try {
    if (opts.initStateDbIfMissing) {
      db.exec(THREADS_TABLE_SQL)
    }
    const cols = new Set(
      (db.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map((c) => c.name)
    )
    if (REQUIRED_THREAD_COLUMNS.some((col) => !cols.has(col))) {
      return { inserted: false, dbPath: opts.dbPath, storedRolloutPath }
    }
    const seconds = Math.floor(opts.nowMs / 1000)
    const values: Record<string, string | number | null> = {
      id: opts.threadId,
      rollout_path: storedRolloutPath,
      created_at: seconds,
      updated_at: seconds,
      source: 'cli',
      model_provider: 'openai',
      cwd: storedCwd,
      title: opts.title,
      sandbox_policy: JSON.stringify({ type: 'read-only' }),
      approval_mode: 'never',
      tokens_used: 0,
      has_user_event: 1,
      archived: 0,
      cli_version: opts.cliVersion,
      first_user_message: opts.title,
      memory_mode: 'enabled',
      model: null,
      reasoning_effort: null,
      created_at_ms: opts.nowMs,
      updated_at_ms: opts.nowMs,
      thread_source: 'user',
      preview: opts.title,
      recency_at: seconds,
      recency_at_ms: opts.nowMs,
      history_mode: CODEX_HISTORY_MODE,
      is_pinned: 0,
      originator: 'orca-handoff'
    }
    const names = [
      ...REQUIRED_THREAD_COLUMNS,
      ...OPTIONAL_THREAD_COLUMNS.filter((c) => cols.has(c))
    ]
    const info = db
      .prepare(
        `INSERT INTO threads (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')}) ON CONFLICT(id) DO NOTHING`
      )
      .run(...names.map((name) => values[name]))
    return { inserted: Number(info.changes ?? 0) > 0, dbPath: opts.dbPath, storedRolloutPath }
  } finally {
    db.close()
  }
}

function removeThreadRow(dbPath: string, threadId: string, storedRolloutPath: string): void {
  if (!existsSync(dbPath)) {
    return
  }
  const db = new Database(dbPath)
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='threads'")
      .get()
    if (!hasTable) {
      return
    }
    db.prepare('DELETE FROM threads WHERE id = ? AND rollout_path = ?').run(
      threadId,
      storedRolloutPath
    )
  } finally {
    db.close()
  }
}

export type CodexRpcVerifierClient = {
  resumeThread: (threadId: string) => Promise<{ ok: boolean; error?: string }>
  readThread: (
    threadId: string,
    opts: { includeTurns: true }
  ) => Promise<{ ok: boolean; turnCount?: number; error?: string }>
}

/**
 * Enforces the Codex 0.169.1 verification order discovered in Item 77:
 * ALWAYS invoke `thread/resume` BEFORE `thread/read({ includeTurns: true })`.
 */
export async function verifyCodexThreadViaRpcOrder(
  client: CodexRpcVerifierClient,
  threadId: string,
  expectedMinTurns = 1
): Promise<{ verified: boolean; order: string[]; reason?: string }> {
  const order: string[] = []
  order.push('thread/resume')
  const resumed = await client.resumeThread(threadId)
  if (!resumed.ok) {
    return { verified: false, order, reason: resumed.error ?? 'thread/resume failed' }
  }
  order.push('thread/read')
  const read = await client.readThread(threadId, { includeTurns: true })
  if (!read.ok) {
    return { verified: false, order, reason: read.error ?? 'thread/read failed' }
  }
  if (read.turnCount !== undefined && read.turnCount < expectedMinTurns) {
    return {
      verified: false,
      order,
      reason: `thread/read returned ${read.turnCount} turns, expected >= ${expectedMinTurns}`
    }
  }
  return { verified: true, order }
}

/**
 * Writes a brand-new Codex 0.130.x–0.169.x `history_mode: paginated` rollout JSONL
 * and inserts a matching row into `state_5.sqlite` `threads` when present.
 * Never creates a bare `state_5.sqlite` in production: Codex 0.169.1 runs sqlx
 * migrations (`_sqlx_migrations`, 62 migrations) on startup and fails migration 1
 * (`table threads already exists`) if an unmigrated DB already holds `threads`.
 * When `state_5.sqlite` is absent, Codex 0.169.1 migrates cleanly on first start
 * and backfills the rollout row automatically during `thread/resume`.
 * `initStateDbIfMissing` is strictly for isolated unit tests with no Codex binary.
 * Reasoning is honestly recorded as `{ category: 'reasoning', detail: 'dropped' }`.
 */
export function writeCodexNativeSession(
  ctx: NativeWriteContext & { cliVersion?: string; initStateDbIfMissing?: boolean }
): NativeWriteResult {
  const format = detectCodexRolloutFormat(ctx.targetHome)
  if (format.found && !format.ok) {
    throw new Error(
      `codex-native gate: newest rollout is ${format.cliVersion ?? 'unknown'}/${format.historyMode ?? 'unknown'}; only paginated 0.130.x-0.169.x is writable`
    )
  }

  const now = ctx.now ?? Date.now()
  const threadId = ctx.sessionId ?? uuid7(now)
  const cliVersion = ctx.cliVersion ?? CODEX_CLI_VERSION_DEFAULT
  const filePath = codexRolloutPathFor(ctx.targetHome, threadId, now)
  if (existsSync(filePath)) {
    throw new Error(`Refusing to overwrite existing Codex rollout file: ${filePath}`)
  }

  const mapPath = ctx.targetPathForMetadata
  const metaCwd = mapPath ? mapPath(ctx.cwd) : ctx.cwd
  const { rows, knownDeltas, title } = buildCodexRolloutRows(ctx.ir, {
    threadId,
    cwd: metaCwd,
    cliVersion,
    now
  })
  const createdDirs = ensureDirsTracking(dirname(filePath))
  const payload = rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
  writeFileSync(filePath, payload, { encoding: 'utf8', flag: 'wx' })

  const dbPath = join(resolve(ctx.targetHome), CODEX_STATE_DB)
  let rowInserted = false
  let storedRolloutPath = mapPath ? mapPath(filePath) : codexVerbatimPath(filePath)
  try {
    const dbRes = insertThreadRowIfAvailable({
      dbPath,
      threadId,
      rolloutPath: filePath,
      cwd: ctx.cwd,
      nowMs: now,
      cliVersion,
      title,
      initStateDbIfMissing: ctx.initStateDbIfMissing === true,
      mapPath
    })
    rowInserted = dbRes.inserted
    storedRolloutPath = dbRes.storedRolloutPath
  } catch (error) {
    rmSync(filePath, { force: true })
    throw error
  }

  return {
    provider: 'codex',
    sessionId: threadId,
    filePath,
    knownDeltas,
    cleanup: () => {
      if (rowInserted) {
        try {
          removeThreadRow(dbPath, threadId, storedRolloutPath)
        } catch {
          // Best-effort DB cleanup only.
        }
      }
      rmSync(filePath, { force: true })
      for (const dir of [...createdDirs].reverse()) {
        try {
          if (readdirSync(dir).length === 0) {
            rmSync(dir, { recursive: true, force: true })
          }
        } catch {
          // Best-effort directory cleanup only.
        }
      }
    }
  }
}
