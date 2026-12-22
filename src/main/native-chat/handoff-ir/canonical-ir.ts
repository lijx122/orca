import type { NativeChatMessage } from '../../../shared/native-chat/native-chat-types'
import { isNativeChatOrcaCard } from '../../../shared/native-chat/native-chat-orca-card'
import { isWordlessProviderFrameBlock } from '../../../shared/native-chat/transcript/notices/native-chat-provider-frame-summary'
import { pairToolBlocks } from '../../../shared/native-chat/tools/native-chat-tool-pairs'
import {
  materializeAttachment,
  type AttachmentKind,
  type MaterializeAttachmentOptions
} from './attachments'

export const HANDOFF_IR_SCHEMA = 'orca.handoff.parity-ir/1' as const

export type ToolRepresentation = 'structured' | 'text-replay'
export type AttachmentRepresentation = 'native' | 'path-ref' | 'rejected'

export type CanonicalToolCall = {
  callId: string
  name: string
  input: string
  output: string
  isError: boolean
  representation: ToolRepresentation
  truncated?: boolean
  spillPath?: string
}

export type CanonicalAttachment = {
  kind: AttachmentKind
  label: string
  absPath: string | null
  sha256: string | null
  bytes: number | null
  exists: boolean
  representation: AttachmentRepresentation
  rejectedReason?: string
}

export type CanonicalTurn = {
  index: number
  role: 'user' | 'assistant'
  text: string
  reasoning: string | null
  toolCalls: CanonicalToolCall[]
  attachments: CanonicalAttachment[]
}

export type KnownDeltaCategory = 'reasoning' | 'tool' | 'image' | 'format' | 'attachment'

export type KnownDelta = {
  category: KnownDeltaCategory
  detail: string
  count: number
}

export type CanonicalHandoffIr = {
  schema: typeof HANDOFF_IR_SCHEMA
  source: {
    provider: string
    sessionId: string
    format: string
  }
  turns: CanonicalTurn[]
  knownDeltas: KnownDelta[]
}

export type BuildCanonicalIrOptions = {
  sourceProvider: string
  sessionId: string
  sourceFormat?: string
  attachment?: MaterializeAttachmentOptions
}

function serializeToolInput(input: unknown): string {
  if (typeof input === 'string') {
    return input
  }
  if (input === undefined || input === null) {
    return ''
  }
  try {
    return JSON.stringify(input)
  } catch {
    return String(input)
  }
}

export function extractSentinels(text: string): string[] {
  const matches = text.match(/SENTINEL_[A-Z0-9_]+/g)
  return matches ? [...new Set(matches)] : []
}

function collectDelta(deltas: KnownDelta[], category: KnownDeltaCategory, detail: string): void {
  const existing = deltas.find((d) => d.category === category && d.detail === detail)
  if (existing) {
    existing.count += 1
  } else {
    deltas.push({ category, detail, count: 1 })
  }
}

/**
 * Converts projected Orca journal messages into a lossless Canonical IR.
 * Standalone `reasoning` rows are attached to the next assistant turn (or previous
 * assistant turn if trailing) so turn counts stay strictly aligned across providers.
 */
export function buildCanonicalIrFromMessages(
  messages: readonly NativeChatMessage[],
  options: BuildCanonicalIrOptions
): CanonicalHandoffIr {
  const turns: CanonicalTurn[] = []
  const knownDeltas: KnownDelta[] = []
  let pendingReasoning: string[] = []
  let syntheticCallCounter = 0

  for (const message of messages) {
    if (isNativeChatOrcaCard(message)) {
      continue
    }
    if (message.role === 'reasoning') {
      const rText = message.blocks
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .filter((t) => t.trim().length > 0)
        .join('\n')
      if (rText) {
        pendingReasoning.push(rText)
      }
      continue
    }
    if (message.role !== 'user' && message.role !== 'assistant') {
      continue
    }

    const textParts: string[] = []
    const rawToolBlocks = []
    const attachments: CanonicalAttachment[] = []

    for (const block of message.blocks) {
      if (block.type === 'text' && !isWordlessProviderFrameBlock(block)) {
        if (block.text.trim().length > 0) {
          textParts.push(block.text)
        }
      } else if (block.type === 'tool-call' || block.type === 'tool-result') {
        rawToolBlocks.push(block)
      } else if (block.type === 'image-ref') {
        if (options.attachment) {
          const mat = materializeAttachment(
            { kind: 'image', path: block.path, url: block.url, alt: block.alt },
            options.attachment
          )
          if (mat.status === 'ok') {
            attachments.push({
              kind: 'image',
              label: mat.label,
              absPath: mat.absPath,
              sha256: mat.sha256,
              bytes: mat.bytes,
              exists: true,
              representation: 'path-ref'
            })
            if (mat.sourceType === 'data-url') {
              collectDelta(knownDeltas, 'image', 'inline-data-url-materialized-to-local-path')
            }
          } else {
            attachments.push({
              kind: 'image',
              label: mat.label,
              absPath: null,
              sha256: null,
              bytes: null,
              exists: false,
              representation: 'rejected',
              rejectedReason: `${mat.status}: ${mat.reason}`
            })
            collectDelta(knownDeltas, 'attachment', `image-${mat.status}`)
          }
        } else {
          attachments.push({
            kind: 'image',
            label: block.alt ?? block.path ?? 'image',
            absPath: block.path ?? null,
            sha256: null,
            bytes: null,
            exists: false,
            representation: 'path-ref'
          })
        }
      }
    }

    const toolCalls: CanonicalToolCall[] = pairToolBlocks(rawToolBlocks).map((pair) => {
      syntheticCallCounter += 1
      const callId = pair.call?.callId ?? pair.result?.callId ?? `call_${syntheticCallCounter}`
      const name = pair.call?.name ?? 'unknown_tool'
      const input = pair.call ? serializeToolInput(pair.call.input) : ''
      const output = pair.result?.output ?? ''
      const isError = pair.result?.isError === true
      return {
        callId,
        name,
        input,
        output,
        isError,
        representation: 'structured'
      }
    })

    const reasoning =
      message.role === 'assistant' && pendingReasoning.length > 0
        ? pendingReasoning.join('\n')
        : null
    if (message.role === 'assistant') {
      pendingReasoning = []
    }

    turns.push({
      index: turns.length,
      role: message.role,
      text: textParts.join('\n\n'),
      reasoning,
      toolCalls,
      attachments
    })
  }

  if (pendingReasoning.length > 0) {
    const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant')
    if (lastAssistant) {
      lastAssistant.reasoning = lastAssistant.reasoning
        ? `${lastAssistant.reasoning}\n${pendingReasoning.join('\n')}`
        : pendingReasoning.join('\n')
    }
  }

  return {
    schema: HANDOFF_IR_SCHEMA,
    source: {
      provider: options.sourceProvider,
      sessionId: options.sessionId,
      format: options.sourceFormat ?? 'orca-journal'
    },
    turns,
    knownDeltas
  }
}

export function irHasContent(ir: CanonicalHandoffIr): boolean {
  return ir.turns.length > 0
}
