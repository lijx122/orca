import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CanonicalHandoffIr, KnownDelta } from '../canonical-ir'
import type { NativeWriteContext, NativeWriteResult } from './registry'

/** Mirrors DSH `projectKey(cwd)` encoding (matches Orca's `dshEncodedCwdBucket`). */
export function encodeDshCwdBucket(cwd: string): string {
  const collapsed = cwd.replace(/[\\/:]+/g, '-')
  let slug = ''
  for (let i = 0; i < collapsed.length; i += 1) {
    const ch = collapsed[i]
    if (/[A-Za-z0-9._-]/.test(ch)) {
      slug += ch
    } else {
      slug += `~${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
    }
  }
  slug = slug.replace(/^-+/, '') || 'root'
  if (slug.length > 251) {
    slug = slug.slice(0, 251)
  }
  return `--${slug}--`
}

type DshRecord = {
  type: string
  seq: number
  time: number
  data: Record<string, unknown>
}

export function buildDshV4Records(
  ir: CanonicalHandoffIr,
  opts: { sessionId: string; cwd: string; now: number }
): { header: Record<string, unknown>; records: DshRecord[]; knownDeltas: KnownDelta[] } {
  const knownDeltas: KnownDelta[] = ir.knownDeltas.map((d) => ({ ...d }))
  const header = {
    type: 'session',
    version: 4,
    id: opts.sessionId,
    createdAt: opts.now,
    cwd: opts.cwd,
    isSeeded: true,
    delegationDepth: 0,
    handoffMeta: {
      schema: ir.schema,
      fromProvider: ir.source.provider,
      fromSessionId: ir.source.sessionId,
      knownDeltas
    }
  }

  const records: DshRecord[] = []
  let seq = 0
  const push = (type: string, data: Record<string, unknown>): void => {
    records.push({
      type,
      seq,
      time: opts.now + seq,
      data
    })
    seq += 1
  }

  let turnNumber = 0
  for (const turn of ir.turns) {
    turnNumber += 1
    push('turn/start', { turn: turnNumber })
    push('step/start', { turn: turnNumber, step: 1 })

    const attachmentBlocks = turn.attachments.map((att) => ({
      type: att.kind === 'image' ? 'image-ref' : 'file-ref',
      label: att.label,
      path: att.absPath,
      sha256: att.sha256,
      bytes: att.bytes,
      exists: att.exists,
      representation: att.representation,
      ...(att.rejectedReason ? { rejectedReason: att.rejectedReason } : {})
    }))

    if (turn.role === 'user') {
      const content: unknown[] = []
      if (turn.text.length > 0) {
        content.push({ type: 'text', text: turn.text })
      }
      content.push(...attachmentBlocks)
      push('user/message', {
        turn: turnNumber,
        step: 1,
        message: {
          role: 'user',
          id: `u-${turn.index}`,
          content
        }
      })
    } else {
      const content: unknown[] = []
      if (turn.reasoning !== null && turn.reasoning.length > 0) {
        content.push({ type: 'reasoning', text: turn.reasoning })
      }
      if (turn.text.length > 0) {
        content.push({ type: 'text', text: turn.text })
      }
      content.push(...attachmentBlocks)
      push('assistant/message', {
        turn: turnNumber,
        step: 1,
        message: {
          role: 'assistant',
          id: `a-${turn.index}`,
          source: { kind: 'model', provider: ir.source.provider, model: 'handoff-replay' },
          content
        },
        stream: []
      })
      for (const tool of turn.toolCalls) {
        push('tool/call', {
          turn: turnNumber,
          step: 1,
          callId: tool.callId,
          name: tool.name,
          arguments: tool.input,
          ...(tool.truncated ? { truncated: true } : {}),
          ...(tool.spillPath ? { spillPath: tool.spillPath } : {})
        })
        push('tool/result', {
          turn: turnNumber,
          step: 1,
          message: {
            toolCallId: tool.callId,
            content: tool.output,
            isError: tool.isError
          }
        })
      }
    }

    push('step/end', { turn: turnNumber, step: 1 })
    push('turn/end', { turn: turnNumber })
  }

  push('session/end-seed', {
    schema: ir.schema,
    fromProvider: ir.source.provider,
    fromSessionId: ir.source.sessionId,
    turnCount: ir.turns.length,
    knownDeltas
  })

  return { header, records, knownDeltas }
}

/** Writes a brand-new DSH v4 JSONL session file. Never overwrites existing files. */
export function writeDshV4NativeSession(ctx: NativeWriteContext): NativeWriteResult {
  const sessionId = ctx.sessionId ?? randomUUID()
  const now = ctx.now ?? Date.now()
  const bucket = encodeDshCwdBucket(ctx.cwd)
  const sessionDir = join(ctx.targetHome, 'sessions', bucket, sessionId)
  const filePath = join(sessionDir, 'session.v4.jsonl')

  if (existsSync(filePath)) {
    throw new Error(`Refusing to overwrite existing DSH v4 session file: ${filePath}`)
  }

  const { header, records, knownDeltas } = buildDshV4Records(ctx.ir, {
    sessionId,
    cwd: ctx.cwd,
    now
  })
  mkdirSync(sessionDir, { recursive: true })
  const payload = [header, ...records].map((row) => JSON.stringify(row)).join('\n') + '\n'
  writeFileSync(filePath, payload, 'utf8')

  return {
    provider: 'dsh',
    sessionId,
    filePath,
    knownDeltas,
    cleanup: () => {
      rmSync(sessionDir, { recursive: true, force: true })
    }
  }
}
