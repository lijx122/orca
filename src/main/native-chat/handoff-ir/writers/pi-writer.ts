import { randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type {
  CanonicalAttachment,
  CanonicalHandoffIr,
  CanonicalToolCall,
  KnownDelta
} from '../canonical-ir'
import type { NativeWriteContext, NativeWriteResult } from './registry'

export const PI_MAX_FORMAT_VERSION = 3
export const PI_REPLAY_ATTACHMENT_PREFIX = '[orca-replay:attachment]'

export function encodePiCwd(cwd: string): string {
  const resolved = resolve(cwd || '.')
  return `--${resolved.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
}

export function piSessionFileName(sessionId: string, nowMs: number): string {
  const ts = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
  return `${ts}_${sessionId}.jsonl`
}

function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
}

function parseToolArgsForPi(rawInput: string): Record<string, unknown> {
  if (!rawInput) {
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(rawInput)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { _raw: rawInput }
  } catch {
    return { _raw: rawInput }
  }
}

function formatAttachmentReplay(att: CanonicalAttachment): string {
  return `${PI_REPLAY_ATTACHMENT_PREFIX} ${JSON.stringify(att)}`
}

export function detectPiSessionFormat(targetHome: string): {
  found: boolean
  ok: boolean
  version: number | null
  file: string | null
} {
  const sessionsRoot = join(resolve(targetHome), 'sessions')
  if (!existsSync(sessionsRoot)) {
    return { found: false, ok: true, version: null, file: null }
  }
  const dirs = [sessionsRoot]
  try {
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        dirs.push(join(sessionsRoot, entry.name))
      }
    }
  } catch {
    // Unreadable root handled as not found.
  }
  let newest: string | null = null
  let newestMtime = -1
  for (const dir of dirs) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) {
          continue
        }
        const filePath = join(dir, entry.name)
        const mt = statSync(filePath).mtimeMs
        if (mt > newestMtime) {
          newestMtime = mt
          newest = filePath
        }
      }
    } catch {
      continue
    }
  }
  if (!newest) {
    return { found: false, ok: true, version: null, file: null }
  }
  let version: number | null = null
  let headerOk = false
  try {
    const fd = openSync(newest, 'r')
    try {
      const buf = Buffer.alloc(4096)
      const n = readSync(fd, buf, 0, buf.length, 0)
      const firstLine = buf.subarray(0, n).toString('utf8').split('\n')[0]?.trim() ?? ''
      const header = JSON.parse(firstLine) as { type?: unknown; version?: unknown }
      if (header && header.type === 'session') {
        headerOk = true
        version = typeof header.version === 'number' ? header.version : 1
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    headerOk = false
  }
  return {
    found: true,
    ok: headerOk && typeof version === 'number' && version <= PI_MAX_FORMAT_VERSION,
    version,
    file: newest
  }
}

export type PiJsonlHeader = {
  type: 'session'
  version: number
  id: string
  timestamp: string
  cwd: string
}

export type PiJsonlEntry = {
  type: string
  id: string
  parentId: string | null
  timestamp: string
  message: Record<string, unknown>
}

export function buildPiV3Records(
  ir: CanonicalHandoffIr,
  opts: { sessionId: string; cwd: string; now: number }
): { header: PiJsonlHeader; entries: PiJsonlEntry[]; knownDeltas: KnownDelta[] } {
  const knownDeltas: KnownDelta[] = ir.knownDeltas.map((d) => ({ ...d }))
  const usedIds = new Set<string>()
  const nextId = (): string => {
    for (let i = 0; i < 16; i += 1) {
      const candidate = randomBytes(4).toString('hex')
      if (!usedIds.has(candidate)) {
        usedIds.add(candidate)
        return candidate
      }
    }
    const fallback = randomUUID()
    usedIds.add(fallback)
    return fallback
  }

  let clock = opts.now - (ir.turns.length * 4 + 4) * 1000
  const tick = (): number => {
    clock += 10
    return clock
  }

  const header: PiJsonlHeader = {
    type: 'session',
    version: PI_MAX_FORMAT_VERSION,
    id: opts.sessionId,
    timestamp: new Date(opts.now).toISOString(),
    cwd: opts.cwd
  }

  const entries: PiJsonlEntry[] = []
  let parentId: string | null = null
  const pushEntry = (message: Record<string, unknown>, ms: number): void => {
    const id = nextId()
    entries.push({
      type: 'message',
      id,
      parentId,
      timestamp: new Date(ms).toISOString(),
      message
    })
    parentId = id
  }

  let imagePathRefCount = 0
  let callCounter = 0

  for (const turn of ir.turns) {
    const ms = tick()
    if (turn.role === 'user') {
      const content: { type: 'text'; text: string }[] = []
      if (turn.text.length > 0) {
        content.push({ type: 'text', text: turn.text })
      }
      for (const att of turn.attachments) {
        if (att.kind === 'image' && att.representation === 'path-ref') {
          imagePathRefCount += 1
        }
        content.push({ type: 'text', text: formatAttachmentReplay(att) })
      }
      if (content.length === 0) {
        content.push({ type: 'text', text: '' })
      }
      pushEntry({ role: 'user', content, timestamp: ms }, ms)
      continue
    }

    const content: Record<string, unknown>[] = []
    if (turn.reasoning !== null && turn.reasoning.length > 0) {
      content.push({ type: 'thinking', thinking: turn.reasoning })
    }
    if (turn.text.length > 0) {
      content.push({ type: 'text', text: turn.text })
    }
    for (const att of turn.attachments) {
      if (att.kind === 'image' && att.representation === 'path-ref') {
        imagePathRefCount += 1
      }
      content.push({ type: 'text', text: formatAttachmentReplay(att) })
    }

    const emittedCalls: CanonicalToolCall[] = []
    for (const tool of turn.toolCalls) {
      callCounter += 1
      const callId = tool.callId || `call-${callCounter}`
      content.push({
        type: 'toolCall',
        id: callId,
        name: tool.name,
        arguments: parseToolArgsForPi(tool.input)
      })
      emittedCalls.push({ ...tool, callId })
    }

    if (content.length === 0) {
      content.push({ type: 'text', text: '' })
    }

    pushEntry(
      {
        role: 'assistant',
        content,
        api: 'orca-handoff-import',
        provider: ir.source.provider || 'orca',
        model: 'handoff-replay',
        usage: zeroUsage(),
        stopReason: emittedCalls.length > 0 ? 'toolUse' : 'stop',
        timestamp: ms
      },
      ms
    )

    for (const tool of emittedCalls) {
      const rms = tick()
      pushEntry(
        {
          role: 'toolResult',
          toolCallId: tool.callId,
          toolName: tool.name,
          content: [{ type: 'text', text: tool.output }],
          isError: tool.isError,
          timestamp: rms
        },
        rms
      )
    }
  }

  if (imagePathRefCount > 0) {
    knownDeltas.push({
      category: 'image',
      detail: 'native-image-block-replaced-with-verified-local-path-ref',
      count: imagePathRefCount
    })
  }

  return { header, entries, knownDeltas }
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

/**
 * Writes a brand-new Pi v3 JSONL tree (`id`/`parentId` linear chain).
 * Preserves native `thinking`, `toolCall`, and `toolResult` (including `isError`).
 * Never overwrites an existing session file.
 */
export function writePiNativeSession(ctx: NativeWriteContext): NativeWriteResult {
  const format = detectPiSessionFormat(ctx.targetHome)
  if (format.found && !format.ok) {
    throw new Error(
      `pi-native gate: newest session in ${format.file ?? ctx.targetHome} has version ${format.version ?? 'unknown'}; only <= ${PI_MAX_FORMAT_VERSION} is writable`
    )
  }

  const sessionId = ctx.sessionId ?? randomUUID()
  const now = ctx.now ?? Date.now()
  const targetDir = join(resolve(ctx.targetHome), 'sessions', encodePiCwd(ctx.cwd))
  const filePath = join(targetDir, piSessionFileName(sessionId, now))

  if (existsSync(filePath)) {
    throw new Error(`Refusing to overwrite existing Pi session file: ${filePath}`)
  }

  const { header, entries, knownDeltas } = buildPiV3Records(ctx.ir, {
    sessionId,
    cwd: ctx.cwd,
    now
  })
  const createdDirs = ensureDirsTracking(targetDir)
  const payload = [header, ...entries].map((row) => JSON.stringify(row)).join('\n') + '\n'
  writeFileSync(filePath, payload, { encoding: 'utf8', flag: 'wx' })

  return {
    provider: 'pi',
    sessionId,
    filePath,
    knownDeltas,
    cleanup: () => {
      rmSync(filePath, { force: true })
      for (const dir of [...createdDirs].reverse()) {
        try {
          // Only remove empty directories created by this write.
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
