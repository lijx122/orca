import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import Database from '../../../sqlite/sync-database'
import type {
  CanonicalAttachment,
  CanonicalHandoffIr,
  CanonicalToolCall,
  KnownDelta
} from '../canonical-ir'
import type { NativeWriteContext, NativeWriteResult } from './registry'

export const AGY_STEP_TYPE = {
  user: 14,
  assistant: 15
} as const

export const AGY_REPLAY_TOOL_PREFIX = '[orca-replay:tool]'
export const AGY_REPLAY_ATTACHMENT_PREFIX = '[orca-replay:attachment]'

export const AGY_SCHEMA_SQL = `
PRAGMA page_size = 32768;
PRAGMA journal_mode = WAL;
PRAGMA user_version = 1;
CREATE TABLE IF NOT EXISTS trajectory_meta (
  trajectory_id text,
  cascade_id text,
  trajectory_type integer,
  source integer,
  PRIMARY KEY (trajectory_id)
);
CREATE TABLE IF NOT EXISTS steps (
  idx integer,
  step_type integer NOT NULL DEFAULT 0,
  status integer NOT NULL DEFAULT 0,
  has_subtrajectory numeric NOT NULL DEFAULT false,
  metadata blob,
  error_details blob,
  permissions blob,
  task_details blob,
  render_info blob,
  step_payload blob,
  step_format integer NOT NULL DEFAULT 0,
  PRIMARY KEY (idx)
);
CREATE TABLE IF NOT EXISTS gen_metadata (
  idx integer,
  data blob,
  size integer NOT NULL DEFAULT 0,
  PRIMARY KEY (idx)
);
CREATE TABLE IF NOT EXISTS executor_metadata (
  idx integer,
  data blob,
  PRIMARY KEY (idx)
);
CREATE TABLE IF NOT EXISTS parent_references (
  idx integer,
  data blob,
  PRIMARY KEY (idx)
);
CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (
  id text DEFAULT 'main',
  data blob,
  PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS battle_mode_infos (
  idx integer,
  data blob,
  PRIMARY KEY (idx)
);
CREATE INDEX IF NOT EXISTS idx_steps_status ON steps(status);
CREATE INDEX IF NOT EXISTS idx_steps_step_type ON steps(step_type);
`

// ---- minimal zero-dependency protobuf wire codec ----

export type ProtoField = {
  field: number
  wt: number
  value?: number
  bytes?: Buffer
  raw: Buffer
}

export function encodeVarint(n: number | bigint): Buffer {
  let v = typeof n === 'bigint' ? n : BigInt(n)
  if (v < 0n) {
    throw new Error('encodeVarint: negative value')
  }
  const out: number[] = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) {
      b |= 0x80
    }
    out.push(b)
  } while (v > 0n)
  return Buffer.from(out)
}

export function decodeVarint(buf: Buffer, pos = 0): [number, number] {
  let result = 0n
  let shift = 0n
  let p = pos
  for (;;) {
    if (p >= buf.length) {
      throw new Error('decodeVarint: unexpected end of buffer')
    }
    const b = buf[p++]
    result |= BigInt(b & 0x7f) << shift
    if (!(b & 0x80)) {
      break
    }
    shift += 7n
    if (shift > 70n) {
      throw new Error('decodeVarint: varint too long')
    }
  }
  return [Number(result), p]
}

export function encodeProtoVarintField(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)])
}

export function encodeProtoBytesField(field: number, value: Buffer | string): Buffer {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8')
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(b.length), b])
}

export function parseProtoFields(input: Buffer | Uint8Array): ProtoField[] {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  const out: ProtoField[] = []
  let pos = 0
  while (pos < buf.length) {
    const start = pos
    const [key, p1] = decodeVarint(buf, pos)
    pos = p1
    const field = key >> 3
    const wt = key & 7
    if (field === 0) {
      throw new Error('parseProtoFields: invalid field 0')
    }
    if (wt === 0) {
      const [value, p2] = decodeVarint(buf, pos)
      pos = p2
      out.push({ field, wt, value, raw: buf.subarray(start, pos) })
    } else if (wt === 1) {
      if (pos + 8 > buf.length) {
        throw new Error('parseProtoFields: truncated fixed64')
      }
      out.push({ field, wt, bytes: buf.subarray(pos, pos + 8), raw: buf.subarray(start, pos + 8) })
      pos += 8
    } else if (wt === 2) {
      const [len, p2] = decodeVarint(buf, pos)
      pos = p2
      if (pos + len > buf.length) {
        throw new Error('parseProtoFields: truncated length-delimited field')
      }
      out.push({
        field,
        wt,
        bytes: buf.subarray(pos, pos + len),
        raw: buf.subarray(start, pos + len)
      })
      pos += len
    } else if (wt === 5) {
      if (pos + 4 > buf.length) {
        throw new Error('parseProtoFields: truncated fixed32')
      }
      out.push({ field, wt, bytes: buf.subarray(pos, pos + 4), raw: buf.subarray(start, pos + 4) })
      pos += 4
    } else {
      throw new Error(`parseProtoFields: unsupported wire type ${wt}`)
    }
  }
  return out
}

function fieldBytes(fields: ProtoField[], fieldNum: number): Buffer | null {
  const hit = fields.find((f) => f.field === fieldNum && f.wt === 2)
  return hit?.bytes ?? null
}

function fieldString(fields: ProtoField[], fieldNum: number): string | null {
  const b = fieldBytes(fields, fieldNum)
  return b === null ? null : b.toString('utf8')
}

function fileUrlForCwd(cwd: string): string {
  const normalized = cwd.replace(/\\/g, '/')
  if (!normalized) {
    return ''
  }
  return normalized.startsWith('/')
    ? `file://${encodeURI(normalized)}`
    : `file:///${encodeURI(normalized)}`
}

function newAgyMessageId(): string {
  return randomBytes(17).toString('base64url').slice(0, 23)
}

function buildStepMetadata(conversationId: string, refId: string, isAssistant: boolean): Buffer {
  const f20 = isAssistant
    ? Buffer.concat([
        encodeProtoBytesField(1, conversationId),
        encodeProtoVarintField(2, 1),
        encodeProtoBytesField(4, conversationId)
      ])
    : Buffer.concat([
        encodeProtoBytesField(1, conversationId),
        encodeProtoBytesField(4, conversationId)
      ])
  return Buffer.concat([
    encodeProtoBytesField(12, conversationId),
    encodeProtoBytesField(20, f20),
    encodeProtoBytesField(35, refId)
  ])
}

/** Encodes a verified AGY user step payload (step_type 14, fields 19.2 / 19.3.1 / 19.12.12 / 19.19). */
export function encodeAgyUserStepPayload(opts: {
  conversationId: string
  text: string
  cwd: string
  reqId: string
}): { metadata: Buffer; payload: Buffer } {
  const refId = createHash('sha256').update(opts.text, 'utf8').digest('hex').slice(0, 32)
  const metadata = buildStepMetadata(opts.conversationId, refId, false)
  const p19 = Buffer.concat([
    encodeProtoBytesField(2, opts.text),
    encodeProtoBytesField(3, encodeProtoBytesField(1, opts.text)),
    encodeProtoBytesField(4, ''),
    encodeProtoBytesField(12, encodeProtoBytesField(12, fileUrlForCwd(opts.cwd))),
    encodeProtoBytesField(19, opts.reqId)
  ])
  const payload = Buffer.concat([
    encodeProtoVarintField(1, AGY_STEP_TYPE.user),
    encodeProtoVarintField(4, 3),
    encodeProtoBytesField(5, metadata),
    encodeProtoBytesField(19, p19)
  ])
  return { metadata, payload }
}

/** Encodes a verified AGY assistant step payload (step_type 15, fields 20.1 / 20.3 / 20.6 / 20.8 / 20.12 / 20.15). */
export function encodeAgyAssistantStepPayload(opts: {
  conversationId: string
  text: string
  thinking: string | null
  messageId: string
}): { metadata: Buffer; payload: Buffer } {
  const metadata = buildStepMetadata(opts.conversationId, opts.messageId, true)
  const parts: Buffer[] = [encodeProtoBytesField(1, opts.text)]
  if (opts.thinking && opts.thinking.length > 0) {
    parts.push(encodeProtoBytesField(3, opts.thinking))
  }
  parts.push(
    encodeProtoBytesField(6, opts.messageId),
    encodeProtoBytesField(8, opts.text),
    encodeProtoVarintField(12, 2),
    encodeProtoBytesField(15, opts.messageId)
  )
  const payload = Buffer.concat([
    encodeProtoVarintField(1, AGY_STEP_TYPE.assistant),
    encodeProtoVarintField(4, 3),
    encodeProtoBytesField(5, metadata),
    encodeProtoBytesField(20, Buffer.concat(parts))
  ])
  return { metadata, payload }
}

export function decodeAgyUserPayload(payload: Buffer | Uint8Array): {
  text: string
  textAlt: string | null
  reqId: string | null
  cwdUrl: string | null
} {
  const f19 = fieldBytes(parseProtoFields(payload), 19)
  if (!f19) {
    return { text: '', textAlt: null, reqId: null, cwdUrl: null }
  }
  const p19 = parseProtoFields(f19)
  const f3 = fieldBytes(p19, 3)
  const f12 = fieldBytes(p19, 12)
  return {
    text: fieldString(p19, 2) ?? '',
    textAlt: f3 ? fieldString(parseProtoFields(f3), 1) : null,
    reqId: fieldString(p19, 19),
    cwdUrl: f12 ? fieldString(parseProtoFields(f12), 12) : null
  }
}

export function decodeAgyAssistantPayload(payload: Buffer | Uint8Array): {
  text: string
  textAlt: string
  thinking: string | null
  messageId: string | null
} {
  const f20 = fieldBytes(parseProtoFields(payload), 20)
  if (!f20) {
    return { text: '', textAlt: '', thinking: null, messageId: null }
  }
  const p20 = parseProtoFields(f20)
  const thinking = fieldString(p20, 3)
  return {
    text: fieldString(p20, 1) ?? '',
    textAlt: fieldString(p20, 8) ?? '',
    thinking: thinking && thinking.length > 0 ? thinking : null,
    messageId: fieldString(p20, 6)
  }
}

function formatToolReplay(tool: CanonicalToolCall): string {
  const replay: CanonicalToolCall = { ...tool, representation: 'text-replay' }
  return `${AGY_REPLAY_TOOL_PREFIX} ${JSON.stringify(replay)}`
}

function formatAttachmentReplay(att: CanonicalAttachment): string {
  return `${AGY_REPLAY_ATTACHMENT_PREFIX} ${JSON.stringify(att)}`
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

export function agyConversationsDir(targetHome: string): string {
  return join(resolve(targetHome), 'conversations')
}

export function buildAgyKnownDeltas(ir: CanonicalHandoffIr): KnownDelta[] {
  const knownDeltas: KnownDelta[] = ir.knownDeltas.map((d) => ({ ...d }))
  let toolReplayCount = 0
  let imagePathRefCount = 0
  for (const turn of ir.turns) {
    toolReplayCount += turn.toolCalls.length
    for (const att of turn.attachments) {
      if (att.kind === 'image' && att.representation === 'path-ref') {
        imagePathRefCount += 1
      }
    }
  }
  if (toolReplayCount > 0) {
    knownDeltas.push({
      category: 'tool',
      detail: 'textualized-tool-replay-no-structured-agy-tool-steps',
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
  return knownDeltas
}

/**
 * Pure-code, zero-binary-template AGY conversation DB writer (`<targetHome>/conversations/<uuid>.db`).
 * Creates the verified SQLite schema and encodes protobuf step payloads directly:
 *   - user step      (type 14): fields 19.2, 19.3.1, 19.12.12 (cwd), 19.19 (reqId)
 *   - assistant step (type 15): fields 20.1, 20.3 (thinking), 20.6, 20.8, 20.12, 20.15
 * Tools and attachments are honestly textualized with real local paths & SHA-256 metadata.
 */
export function writeAgyNativeSession(ctx: NativeWriteContext): NativeWriteResult {
  const sessionId = ctx.sessionId ?? randomUUID()
  const convDir = agyConversationsDir(ctx.targetHome)
  const filePath = join(convDir, `${sessionId}.db`)

  if (existsSync(filePath)) {
    throw new Error(`Refusing to overwrite existing AGY conversation DB: ${filePath}`)
  }

  const knownDeltas = buildAgyKnownDeltas(ctx.ir)
  const createdDirs = ensureDirsTracking(convDir)
  let db: Database | undefined

  try {
    db = new Database(filePath)
    db.exec(AGY_SCHEMA_SQL)
    db.exec('BEGIN')
    db.prepare(
      'INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, ?, ?)'
    ).run(sessionId, sessionId, 4, 17)

    const insertStep = db.prepare(
      `INSERT INTO steps (
        idx, step_type, status, has_subtrajectory, metadata,
        error_details, permissions, task_details, render_info, step_payload, step_format
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, 0)`
    )

    let idx = 0
    for (const turn of ctx.ir.turns) {
      const lines: string[] = []
      if (turn.text.length > 0) {
        lines.push(turn.text)
      }
      for (const tool of turn.toolCalls) {
        lines.push(formatToolReplay(tool))
      }
      for (const att of turn.attachments) {
        lines.push(formatAttachmentReplay(att))
      }
      const text = lines.join('\n')

      if (turn.role === 'user') {
        const { metadata, payload } = encodeAgyUserStepPayload({
          conversationId: sessionId,
          text,
          cwd: ctx.cwd,
          reqId: randomUUID()
        })
        insertStep.run(idx, AGY_STEP_TYPE.user, 3, 0, metadata, payload)
      } else {
        const { metadata, payload } = encodeAgyAssistantStepPayload({
          conversationId: sessionId,
          text,
          thinking: turn.reasoning,
          messageId: newAgyMessageId()
        })
        insertStep.run(idx, AGY_STEP_TYPE.assistant, 3, 0, metadata, payload)
      }
      idx += 1
    }
    db.exec('COMMIT')
    db.close()
    db = undefined
  } catch (error) {
    try {
      db?.close()
    } catch {
      // Ignore close error during rollback.
    }
    rmSync(filePath, { force: true })
    rmSync(`${filePath}-wal`, { force: true })
    rmSync(`${filePath}-shm`, { force: true })
    throw error
  }

  return {
    provider: 'agy',
    sessionId,
    filePath,
    knownDeltas,
    cleanup: () => {
      rmSync(filePath, { force: true })
      rmSync(`${filePath}-wal`, { force: true })
      rmSync(`${filePath}-shm`, { force: true })
      const brainDir = join(resolve(ctx.targetHome), 'brain', sessionId)
      if (existsSync(brainDir)) {
        rmSync(brainDir, { recursive: true, force: true })
      }
      for (const dir of [...createdDirs].reverse()) {
        try {
          if (readdirSync(dir).length === 0) {
            rmSync(dir, { recursive: true, force: true })
          }
        } catch {
          // Best-effort cleanup only.
        }
      }
    }
  }
}
