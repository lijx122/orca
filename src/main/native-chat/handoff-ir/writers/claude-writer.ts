import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CanonicalAttachment, CanonicalHandoffIr, CanonicalToolCall, KnownDelta } from '../canonical-ir'
import type { NativeWriteContext, NativeWriteResult } from './registry'

export const CLAUDE_REPLAY_TOOL_PREFIX = '[orca-replay:tool]'
export const CLAUDE_REPLAY_ATTACHMENT_PREFIX = '[orca-replay:attachment]'
export const CLAUDE_REPLAY_REASONING_PREFIX = '[orca-replay:reasoning-text]'

/** Mirrors Claude Code project directory encoding (`~/.claude/projects/<encoded-cwd>`). */
export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-')
}

function formatAttachmentReplay(att: CanonicalAttachment): string {
  return `${CLAUDE_REPLAY_ATTACHMENT_PREFIX} ${JSON.stringify(att)}`
}

function formatToolReplay(tool: CanonicalToolCall): string {
  const replay: CanonicalToolCall = {
    ...tool,
    representation: 'text-replay'
  }
  return `${CLAUDE_REPLAY_TOOL_PREFIX} ${JSON.stringify(replay)}`
}

type ClaudeJsonlRecord = {
  type: 'user' | 'assistant'
  uuid: string
  parentUuid: string | null
  sessionId: string
  cwd: string
  timestamp: string
  message: {
    role: 'user' | 'assistant'
    content: { type: 'text'; text: string }[]
  }
}

export function buildClaudeJsonlRecords(
  ir: CanonicalHandoffIr,
  opts: { sessionId: string; cwd: string; now: number }
): { records: ClaudeJsonlRecord[]; knownDeltas: KnownDelta[] } {
  const knownDeltas: KnownDelta[] = ir.knownDeltas.map((d) => ({ ...d }))
  let reasoningTextCount = 0
  let toolReplayCount = 0
  let imagePathRefCount = 0

  const records: ClaudeJsonlRecord[] = []
  let parentUuid: string | null = null

  for (const turn of ir.turns) {
    const uuid = randomUUID()
    const contentBlocks: { type: 'text'; text: string }[] = []

    if (turn.reasoning !== null && turn.reasoning.length > 0) {
      // Never emit cross-vendor signed `thinking` blocks: Claude rejects foreign signatures.
      // Preserve reasoning honestly as clearly tagged plain text and record the delta.
      reasoningTextCount += 1
      contentBlocks.push({
        type: 'text',
        text: `${CLAUDE_REPLAY_REASONING_PREFIX} ${JSON.stringify({ text: turn.reasoning })}`
      })
    }

    if (turn.text.length > 0) {
      contentBlocks.push({ type: 'text', text: turn.text })
    }

    for (const tool of turn.toolCalls) {
      // Never emit synthetic unpaired `tool_use` blocks; replay deterministically as tagged text.
      toolReplayCount += 1
      contentBlocks.push({ type: 'text', text: formatToolReplay(tool) })
    }

    for (const att of turn.attachments) {
      if (att.kind === 'image' && att.representation === 'path-ref') {
        imagePathRefCount += 1
      }
      contentBlocks.push({ type: 'text', text: formatAttachmentReplay(att) })
    }

    if (contentBlocks.length === 0) {
      contentBlocks.push({ type: 'text', text: '' })
    }

    records.push({
      type: turn.role,
      uuid,
      parentUuid,
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      timestamp: new Date(opts.now + turn.index * 1000).toISOString(),
      message: {
        role: turn.role,
        content: contentBlocks
      }
    })
    parentUuid = uuid
  }

  if (reasoningTextCount > 0) {
    knownDeltas.push({
      category: 'reasoning',
      detail: 'claude-rejects-cross-vendor-thinking-signatures-textualized',
      count: reasoningTextCount
    })
  }
  if (toolReplayCount > 0) {
    knownDeltas.push({
      category: 'tool',
      detail: 'textualized-tool-replay-no-synthetic-tool-use',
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

  return { records, knownDeltas }
}

/**
 * Writes a brand-new Claude Code 2.1.x linear `parentUuid` JSONL file.
 * Strictly avoids emitting cross-vendor `thinking` signatures or synthetic `tool_use` blocks.
 */
export function writeClaudeNativeSession(ctx: NativeWriteContext): NativeWriteResult {
  const sessionId = ctx.sessionId ?? randomUUID()
  const now = ctx.now ?? Date.now()
  const projectDir = join(ctx.targetHome, 'projects', encodeClaudeProjectDir(ctx.cwd))
  const filePath = join(projectDir, `${sessionId}.jsonl`)

  if (existsSync(filePath)) {
    throw new Error(`Refusing to overwrite existing Claude session file: ${filePath}`)
  }

  const { records, knownDeltas } = buildClaudeJsonlRecords(ctx.ir, {
    sessionId,
    cwd: ctx.cwd,
    now
  })
  mkdirSync(projectDir, { recursive: true })
  const payload = records.map((r) => JSON.stringify(r)).join('\n') + '\n'
  writeFileSync(filePath, payload, 'utf8')

  return {
    provider: 'claude',
    sessionId,
    filePath,
    knownDeltas,
    cleanup: () => {
      rmSync(filePath, { force: true })
    }
  }
}
