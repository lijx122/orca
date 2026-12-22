import {
  HANDOFF_IR_SCHEMA,
  type CanonicalAttachment,
  type CanonicalHandoffIr,
  type CanonicalToolCall,
  type CanonicalTurn,
  type KnownDelta
} from '../canonical-ir'
import {
  HANDOFF_IR_PROMPT_END,
  HANDOFF_IR_PROMPT_START
} from '../render-prompt'
import {
  CLAUDE_REPLAY_ATTACHMENT_PREFIX,
  CLAUDE_REPLAY_REASONING_PREFIX,
  CLAUDE_REPLAY_TOOL_PREFIX
} from '../writers/claude-writer'

function unescapeBlockContent(value: string): string {
  return value.replaceAll('<<<\\END_', '<<<END_').replaceAll('<<<\\ORCA_HANDOFF_IR_', '<<<ORCA_HANDOFF_IR_')
}

/** Parses an `ir-prompt` rendered block back into `orca.handoff.parity-ir/1`. */
export function parseIrPromptToCanonical(text: string): CanonicalHandoffIr {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const startLine = lines.find((line) => line.startsWith(HANDOFF_IR_PROMPT_START))
  if (!startLine) {
    throw new Error('Missing ORCA_HANDOFF_IR_START header')
  }
  const providerMatch = /provider=("(?:\\.|[^"])*")/.exec(startLine)
  const sessionMatch = /sessionId=("(?:\\.|[^"])*")/.exec(startLine)
  const formatMatch = /format=("(?:\\.|[^"])*")/.exec(startLine)
  const turns: CanonicalTurn[] = []
  let knownDeltas: KnownDelta[] = []

  let currentTurn: CanonicalTurn | null = null
  let currentTool: CanonicalToolCall | null = null
  let activeSection: 'reasoning' | 'text' | 'tool-input' | 'tool-output' | 'state' | null = null
  let buffer: string[] = []

  const flushSection = (): void => {
    const content = unescapeBlockContent(buffer.join('\n'))
    buffer = []
    if (activeSection === 'reasoning' && currentTurn) {
      currentTurn.reasoning = currentTurn.reasoning ? `${currentTurn.reasoning}\n${content}` : content
    } else if (activeSection === 'text' && currentTurn) {
      currentTurn.text = currentTurn.text ? `${currentTurn.text}\n\n${content}` : content
    } else if (activeSection === 'tool-input' && currentTool) {
      currentTool.input = content
    } else if (activeSection === 'tool-output' && currentTool) {
      currentTool.output = content
    }
    activeSection = null
  }

  for (const line of lines) {
    if (activeSection !== null) {
      const endTag =
        activeSection === 'reasoning'
          ? '<<<END_REASONING>>>'
          : activeSection === 'text'
            ? '<<<END_TEXT>>>'
            : activeSection === 'tool-input'
              ? '<<<END_TOOL_INPUT>>>'
              : activeSection === 'tool-output'
                ? '<<<END_TOOL_OUTPUT>>>'
                : '<<<END_STATE_HEADER>>>'
      if (line === endTag) {
        flushSection()
      } else {
        buffer.push(line)
      }
      continue
    }

    if (line === HANDOFF_IR_PROMPT_END) {
      break
    }
    if (line === '<<<STATE_HEADER>>>') {
      activeSection = 'state'
      continue
    }
    const turnMatch = /^<<<TURN index=(\d+) role=(user|assistant)>>>$/.exec(line)
    if (turnMatch) {
      currentTurn = {
        index: Number(turnMatch[1]),
        role: turnMatch[2] as 'user' | 'assistant',
        text: '',
        reasoning: null,
        toolCalls: [],
        attachments: []
      }
      continue
    }
    if (line === '<<<END_TURN>>>') {
      if (currentTurn) {
        turns.push(currentTurn)
        currentTurn = null
      }
      continue
    }
    if (line === '<<<REASONING>>>') {
      activeSection = 'reasoning'
      continue
    }
    if (line === '<<<TEXT>>>') {
      activeSection = 'text'
      continue
    }
    if (line.startsWith('<<<TOOL meta=') && line.endsWith('>>>')) {
      const jsonStr = line.slice('<<<TOOL meta='.length, -3)
      const meta = JSON.parse(jsonStr) as {
        callId: string
        name: string
        isError: boolean
        representation: 'structured' | 'text-replay'
        truncated?: boolean
        spillPath?: string
      }
      currentTool = {
        callId: meta.callId,
        name: meta.name,
        input: '',
        output: '',
        isError: meta.isError === true,
        representation: meta.representation,
        ...(meta.truncated ? { truncated: true } : {}),
        ...(meta.spillPath ? { spillPath: meta.spillPath } : {})
      }
      continue
    }
    if (line === '<<<TOOL_INPUT>>>') {
      activeSection = 'tool-input'
      continue
    }
    if (line === '<<<TOOL_OUTPUT>>>') {
      activeSection = 'tool-output'
      continue
    }
    if (line === '<<<END_TOOL>>>') {
      if (currentTurn && currentTool) {
        currentTurn.toolCalls.push(currentTool)
        currentTool = null
      }
      continue
    }
    if (line.startsWith('<<<ATTACHMENT meta=') && line.endsWith('>>>')) {
      const jsonStr = line.slice('<<<ATTACHMENT meta='.length, -3)
      const att = JSON.parse(jsonStr) as CanonicalAttachment
      currentTurn?.attachments.push(att)
      continue
    }
    if (line.startsWith('<<<KNOWN_DELTAS json=') && line.endsWith('>>>')) {
      const jsonStr = line.slice('<<<KNOWN_DELTAS json='.length, -3)
      knownDeltas = JSON.parse(jsonStr) as KnownDelta[]
    }
  }

  return {
    schema: HANDOFF_IR_SCHEMA,
    source: {
      provider: providerMatch ? (JSON.parse(providerMatch[1]) as string) : 'unknown',
      sessionId: sessionMatch ? (JSON.parse(sessionMatch[1]) as string) : 'unknown',
      format: formatMatch ? (JSON.parse(formatMatch[1]) as string) : 'ir-prompt'
    },
    turns,
    knownDeltas
  }
}

/** Parses a DSH v4 JSONL session file back into `orca.handoff.parity-ir/1`. */
export function parseDshV4JsonlToCanonical(jsonl: string): CanonicalHandoffIr {
  const rows = jsonl
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)

  const header = rows[0] ?? {}
  const handoffMeta = (header.handoffMeta ?? {}) as {
    fromProvider?: string
    fromSessionId?: string
    knownDeltas?: KnownDelta[]
  }
  const turns: CanonicalTurn[] = []
  let knownDeltas: KnownDelta[] = Array.isArray(handoffMeta.knownDeltas)
    ? handoffMeta.knownDeltas
    : []
  let currentTurn: CanonicalTurn | null = null
  const pendingTools = new Map<string, CanonicalToolCall>()

  for (const row of rows.slice(1)) {
    const type = row.type
    const data = (row.data ?? {}) as Record<string, unknown>

    if (type === 'user/message' || type === 'assistant/message') {
      const msg = (data.message ?? {}) as { role?: string; content?: Record<string, unknown>[] }
      const content = Array.isArray(msg.content) ? msg.content : []
      const textParts: string[] = []
      const reasoningParts: string[] = []
      const attachments: CanonicalAttachment[] = []
      for (const block of content) {
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'reasoning' && typeof block.text === 'string') {
          reasoningParts.push(block.text)
        } else if (block.type === 'image-ref' || block.type === 'file-ref') {
          attachments.push({
            kind: block.type === 'image-ref' ? 'image' : 'file',
            label: typeof block.label === 'string' ? block.label : 'attachment',
            absPath: typeof block.path === 'string' ? block.path : null,
            sha256: typeof block.sha256 === 'string' ? block.sha256 : null,
            bytes: typeof block.bytes === 'number' ? block.bytes : null,
            exists: block.exists === true,
            representation: (block.representation as CanonicalAttachment['representation']) ?? 'path-ref',
            ...(typeof block.rejectedReason === 'string'
              ? { rejectedReason: block.rejectedReason }
              : {})
          })
        }
      }
      currentTurn = {
        index: turns.length,
        role: type === 'user/message' ? 'user' : 'assistant',
        text: textParts.join('\n\n'),
        reasoning: reasoningParts.length > 0 ? reasoningParts.join('\n') : null,
        toolCalls: [],
        attachments
      }
      turns.push(currentTurn)
    } else if (type === 'tool/call') {
      const callId = String(data.callId ?? '')
      const call: CanonicalToolCall = {
        callId,
        name: String(data.name ?? 'unknown_tool'),
        input: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? ''),
        output: '',
        isError: false,
        representation: 'structured',
        ...(data.truncated === true ? { truncated: true } : {}),
        ...(typeof data.spillPath === 'string' ? { spillPath: data.spillPath } : {})
      }
      pendingTools.set(callId, call)
      currentTurn?.toolCalls.push(call)
    } else if (type === 'tool/result') {
      const msg = (data.message ?? {}) as {
        toolCallId?: string
        content?: unknown
        isError?: boolean
      }
      const callId = String(msg.toolCallId ?? '')
      const target = pendingTools.get(callId)
      const output =
        typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
      if (target) {
        target.output = output
        target.isError = msg.isError === true
      }
    } else if (type === 'session/end-seed' && Array.isArray(data.knownDeltas)) {
      knownDeltas = data.knownDeltas as KnownDelta[]
    }
  }

  return {
    schema: HANDOFF_IR_SCHEMA,
    source: {
      provider: handoffMeta.fromProvider ?? 'dsh',
      sessionId: String(header.id ?? handoffMeta.fromSessionId ?? 'unknown'),
      format: 'dsh-v4-jsonl'
    },
    turns,
    knownDeltas
  }
}

/** Parses a Claude Code 2.1.x linear `parentUuid` JSONL file back into `orca.handoff.parity-ir/1`. */
export function parseClaudeJsonlToCanonical(
  jsonl: string,
  knownDeltas: KnownDelta[] = []
): CanonicalHandoffIr {
  type Rec = {
    type: 'user' | 'assistant'
    uuid: string
    parentUuid: string | null
    sessionId?: string
    message: {
      role: 'user' | 'assistant'
      content: { type: string; text?: string }[] | string
    }
  }
  const records = jsonl
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Rec)

  const byUuid = new Map<string, Rec>()
  const referencedParents = new Set<string>()
  for (const r of records) {
    byUuid.set(r.uuid, r)
    if (r.parentUuid) {
      referencedParents.add(r.parentUuid)
    }
  }
  // Walk backwards from leaf to root to follow the canonical linear chain.
  const leaf = records.findLast((r) => !referencedParents.has(r.uuid)) ?? records.at(-1)
  const chain: Rec[] = []
  let cursor = leaf
  const seen = new Set<string>()
  while (cursor && !seen.has(cursor.uuid)) {
    seen.add(cursor.uuid)
    chain.push(cursor)
    cursor = cursor.parentUuid ? byUuid.get(cursor.parentUuid) : undefined
  }
  chain.reverse()

  const turns: CanonicalTurn[] = []
  for (const rec of chain) {
    const rawBlocks =
      typeof rec.message.content === 'string'
        ? [{ type: 'text', text: rec.message.content }]
        : rec.message.content
    const textParts: string[] = []
    const reasoningParts: string[] = []
    const toolCalls: CanonicalToolCall[] = []
    const attachments: CanonicalAttachment[] = []
    for (const block of rawBlocks) {
      if (block.type !== 'text' || typeof block.text !== 'string') {
        continue
      }
      if (block.text.startsWith(`${CLAUDE_REPLAY_REASONING_PREFIX} `)) {
        const parsed = JSON.parse(block.text.slice(CLAUDE_REPLAY_REASONING_PREFIX.length + 1)) as {
          text: string
        }
        reasoningParts.push(parsed.text)
      } else if (block.text.startsWith(`${CLAUDE_REPLAY_TOOL_PREFIX} `)) {
        const parsed = JSON.parse(
          block.text.slice(CLAUDE_REPLAY_TOOL_PREFIX.length + 1)
        ) as CanonicalToolCall
        toolCalls.push(parsed)
      } else if (block.text.startsWith(`${CLAUDE_REPLAY_ATTACHMENT_PREFIX} `)) {
        const parsed = JSON.parse(
          block.text.slice(CLAUDE_REPLAY_ATTACHMENT_PREFIX.length + 1)
        ) as CanonicalAttachment
        attachments.push(parsed)
      } else {
        textParts.push(block.text)
      }
    }
    turns.push({
      index: turns.length,
      role: rec.type,
      text: textParts.join('\n\n'),
      reasoning: reasoningParts.length > 0 ? reasoningParts.join('\n') : null,
      toolCalls,
      attachments
    })
  }

  return {
    schema: HANDOFF_IR_SCHEMA,
    source: {
      provider: 'claude',
      sessionId: records[0]?.sessionId ?? 'unknown',
      format: 'claude-jsonl'
    },
    turns,
    knownDeltas
  }
}

/**
 * Best-effort parser for Orca's legacy 36k plain-text handoff excerpt so tests can
 * measure its exact parity gaps against the same thresholds.
 */
export function parseLegacyExcerptToCanonical(text: string): CanonicalHandoffIr {
  const chunks = text.split(/\n{2,}/)
  const turns: CanonicalTurn[] = []
  let currentTurn: CanonicalTurn | null = null
  const knownDeltas: KnownDelta[] = []
  if (text.includes('omitted from this excerpt') || text.includes('[Orca: middle omitted]')) {
    knownDeltas.push({ category: 'format', detail: 'legacy-excerpt-omitted', count: 1 })
  }

  for (const chunk of chunks) {
    const userMatch = /^\[user(?: queued| unsent)?\] ([\s\S]*)$/.exec(chunk)
    const assistantMatch = /^\[assistant(?: queued| unsent)?\] ([\s\S]*)$/.exec(chunk)
    if (userMatch) {
      currentTurn = {
        index: turns.length,
        role: 'user',
        text: userMatch[1],
        reasoning: null,
        toolCalls: [],
        attachments: []
      }
      turns.push(currentTurn)
    } else if (assistantMatch) {
      currentTurn = {
        index: turns.length,
        role: 'assistant',
        text: assistantMatch[1],
        reasoning: null,
        toolCalls: [],
        attachments: []
      }
      turns.push(currentTurn)
    } else if (chunk.startsWith('[tool ') && !chunk.startsWith('[tool result')) {
      const nameMatch = /^\[tool ([^ ]+)/.exec(chunk)
      const callMatch = /call=([^ ]+)/.exec(chunk)
      currentTurn?.toolCalls.push({
        callId: callMatch?.[1] ?? `legacy_${currentTurn.toolCalls.length}`,
        name: nameMatch?.[1] ?? 'unknown_tool',
        input: chunk,
        output: '',
        isError: false,
        representation: 'text-replay'
      })
    } else if (chunk.startsWith('[tool result')) {
      const isError = chunk.startsWith('[tool result error]')
      const callMatch = /call=([^ ]+)/.exec(chunk)
      const target =
        currentTurn?.toolCalls.find((t) => callMatch && t.callId === callMatch[1]) ??
        currentTurn?.toolCalls.at(-1)
      if (target) {
        target.output = chunk
        target.isError = isError
      }
    } else if (chunk.startsWith('[image] ')) {
      currentTurn?.attachments.push({
        kind: 'image',
        label: chunk.slice('[image] '.length),
        absPath: null,
        sha256: null,
        bytes: null,
        exists: false,
        representation: 'rejected',
        rejectedReason: 'legacy-inline-image-omitted'
      })
    }
  }

  return {
    schema: HANDOFF_IR_SCHEMA,
    source: {
      provider: 'legacy-excerpt',
      sessionId: 'legacy',
      format: 'legacy-36k-text'
    },
    turns,
    knownDeltas
  }
}
