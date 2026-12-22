import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { NativeChatMessage } from '../../../../shared/native-chat/native-chat-types'

// Minimal valid 1x1 transparent PNG (100% synthetic).
export const SYNTHETIC_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
export const SYNTHETIC_PNG_DATA_URL = `data:image/png;base64,${SYNTHETIC_PNG_BASE64}`

export type GoldenFixture = {
  messages: NativeChatMessage[]
  localFilePath: string
  localFileSha256: string
  envFilePath: string
  traversalPath: string
  sentinels: string[]
  largeToolChars: number
  totalPayloadBytes: number
  errorCode: string
}

function makeFiller(tag: string, chars: number): string {
  const unit = `[${tag}] synthetic diagnostic payload line 0123456789abcdef.\n`
  return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars)
}

/**
 * Builds a 100% synthetic 12-turn (>80KB) Golden Session guaranteed to blow past
 * Orca's legacy 36k total / 8k tool / 2k tool-output limits (dropping whole middle
 * turns and middle sentinels) while testing sentinels, reasoning, failed tools,
 * inline base64 PNG, local file, and security filters.
 */
export function buildGoldenFixture(tempRoot: string): GoldenFixture {
  const filesDir = join(tempRoot, 'fixture-files')
  mkdirSync(filesDir, { recursive: true })

  const localContent = 'SYNTHETIC_ATTACHMENT_CONTENT_ALPHA_BETA_GAMMA\nLine 2 verified.\n'
  const localFilePath = join(filesDir, 'design-note.txt')
  writeFileSync(localFilePath, localContent, 'utf8')
  const localFileSha256 = createHash('sha256').update(localContent, 'utf8').digest('hex')

  // Synthetic negative test target (.env must be rejected by attachments.ts).
  const envFilePath = join(filesDir, '.env')
  writeFileSync(envFilePath, 'FAKE_KEY=synthetic_do_not_read\n', 'utf8')

  // Intentionally unnormalized so traversal segment `..` is preserved for security tests.
  const traversalPath = `${filesDir}/../../evil.png`
  const largeOutput = makeFiller('LARGE_TOOL_OUT', 16_500) + '\nSENTINEL_TOOL_TAIL_99\n'
  const errorCode = 'ERR_SYNTH_4291'

  const messages: NativeChatMessage[] = [
    // Turn 0 (user 1)
    {
      id: 'm-01',
      role: 'user',
      timestamp: 1000,
      source: 'transcript',
      blocks: [
        { type: 'text', text: 'Goal: migrate chat switching losslessly with SENTINEL_START_00.' },
        { type: 'image-ref', url: SYNTHETIC_PNG_DATA_URL, alt: 'arch-diagram.png' }
      ]
    },
    // Turn 1 (assistant 1 + reasoning + local file ref)
    {
      id: 'm-02-r',
      role: 'reasoning',
      timestamp: 1001,
      source: 'transcript',
      blocks: [{ type: 'text', text: 'Plan carefully: preserve full tool output and SENTINEL_REASON_01.' }]
    },
    {
      id: 'm-02',
      role: 'assistant',
      timestamp: 1002,
      source: 'transcript',
      blocks: [
        {
          type: 'text',
          text: `Initial plan drafted.\n${makeFiller('T1', 10_500)}`
        },
        { type: 'image-ref', path: localFilePath, alt: 'design-note.txt' }
      ]
    },
    // Turn 2 (user 2)
    {
      id: 'm-03',
      role: 'user',
      timestamp: 1003,
      source: 'transcript',
      blocks: [
        {
          type: 'text',
          text: `Run the first file inspection and keep all results.\n${makeFiller('T2', 6_500)}`
        }
      ]
    },
    // Turn 3 (assistant 2 + tool 1: read_file with >16KB output)
    {
      id: 'm-04',
      role: 'assistant',
      timestamp: 1004,
      source: 'transcript',
      blocks: [
        { type: 'text', text: `Inspecting workspace configuration now.\n${makeFiller('T3', 4_500)}` },
        {
          type: 'tool-call',
          callId: 'tc-read-1',
          name: 'read_file',
          input: { path: 'src/config.ts', encoding: 'utf8' }
        },
        {
          type: 'tool-result',
          callId: 'tc-read-1',
          output: largeOutput,
          isError: false
        }
      ]
    },
    // Turn 4 (user 3 - middle sentinel 1)
    {
      id: 'm-05',
      role: 'user',
      timestamp: 1005,
      source: 'transcript',
      blocks: [
        {
          type: 'text',
          text: `Critical requirement A: SENTINEL_MID_01 must never be dropped.\n${makeFiller('T4', 12_500)}`
        }
      ]
    },
    // Turn 5 (assistant 3)
    {
      id: 'm-06',
      role: 'assistant',
      timestamp: 1006,
      source: 'transcript',
      blocks: [
        {
          type: 'text',
          text: `Acknowledged SENTINEL_MID_01.\n${makeFiller('T5', 12_500)}`
        }
      ]
    },
    // Turn 6 (user 4 - middle sentinel 2)
    {
      id: 'm-07',
      role: 'user',
      timestamp: 1007,
      source: 'transcript',
      blocks: [
        {
          type: 'text',
          text: `Critical requirement B: SENTINEL_MID_02 database schema invariant.\n${makeFiller('T6', 12_500)}`
        }
      ]
    },
    // Turn 7 (assistant 4 + tool 2: failing tool call with isError=true)
    {
      id: 'm-08',
      role: 'assistant',
      timestamp: 1008,
      source: 'transcript',
      blocks: [
        { type: 'text', text: `Running migration validation command.\n${makeFiller('T7', 4_500)}` },
        {
          type: 'tool-call',
          callId: 'tc-fail-2',
          name: 'run_command',
          input: { command: 'node validate-schema.mjs' }
        },
        {
          type: 'tool-result',
          callId: 'tc-fail-2',
          output: `Validation failed with ${errorCode}: column parity_hash missing.`,
          isError: true
        }
      ]
    },
    // Turn 8 (user 5 - middle sentinel 3)
    {
      id: 'm-09',
      role: 'user',
      timestamp: 1009,
      source: 'transcript',
      blocks: [
        {
          type: 'text',
          text: `Critical requirement C: SENTINEL_MID_03 rollback guarantee.\n${makeFiller('T8', 12_500)}`
        }
      ]
    },
    // Turn 9 (assistant 5 + tool 3: patch check)
    {
      id: 'm-10',
      role: 'assistant',
      timestamp: 1010,
      source: 'transcript',
      blocks: [
        { type: 'text', text: `Verified rollback cleanup path.\n${makeFiller('T9', 4_500)}` },
        {
          type: 'tool-call',
          callId: 'tc-check-3',
          name: 'verify_cleanup',
          input: { target: 'sandbox' }
        },
        {
          type: 'tool-result',
          callId: 'tc-check-3',
          output: 'Cleanup succeeded; zero orphaned files.',
          isError: false
        }
      ]
    },
    // Turn 10 (user 6 - final request)
    {
      id: 'm-11',
      role: 'user',
      timestamp: 1011,
      source: 'transcript',
      blocks: [{ type: 'text', text: 'Summarize final status and keep SENTINEL_END_99.' }]
    },
    // Turn 11 (assistant 6 - final reply)
    {
      id: 'm-12',
      role: 'assistant',
      timestamp: 1012,
      source: 'transcript',
      blocks: [
        {
          type: 'text',
          text: 'Summary complete: all checks passed with SENTINEL_END_99.'
        }
      ]
    }
  ]

  let totalPayloadBytes = 0
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.type === 'text') {
        totalPayloadBytes += Buffer.byteLength(b.text, 'utf8')
      } else if (b.type === 'tool-result') {
        totalPayloadBytes += Buffer.byteLength(b.output, 'utf8')
      } else if (b.type === 'tool-call') {
        totalPayloadBytes += Buffer.byteLength(JSON.stringify(b.input ?? ''), 'utf8')
      }
    }
  }

  return {
    messages,
    localFilePath,
    localFileSha256,
    envFilePath,
    traversalPath,
    sentinels: [
      'SENTINEL_START_00',
      'SENTINEL_REASON_01',
      'SENTINEL_TOOL_TAIL_99',
      'SENTINEL_MID_01',
      'SENTINEL_MID_02',
      'SENTINEL_MID_03',
      'SENTINEL_END_99'
    ],
    largeToolChars: largeOutput.length,
    totalPayloadBytes,
    errorCode
  }
}
