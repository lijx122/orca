import type { CanonicalHandoffIr, KnownDelta } from '../canonical-ir'
import { writeClaudeNativeSession } from './claude-writer'
import { writeDshV4NativeSession } from './dsh-writer'

export type NativeWriteResult = {
  provider: string
  sessionId: string
  filePath: string
  knownDeltas: KnownDelta[]
  cleanup: () => void
}

export type NativeWriteContext = {
  ir: CanonicalHandoffIr
  targetHome: string
  cwd: string
  sessionId?: string
  now?: number
}

export type HandoffWriterCapability = {
  provider: string
  nativeWritable: boolean
  structuredToolEvents: boolean
  reasoning: 'preserve' | 'lossy'
  textToolReplay: boolean
  phase: 2 | 3
  reason?: string
}

export type HandoffNativeWriter = {
  capability: HandoffWriterCapability
  write(ctx: NativeWriteContext): NativeWriteResult
}

export const HANDOFF_WRITER_CAPABILITIES: Readonly<Record<string, HandoffWriterCapability>> = {
  dsh: {
    provider: 'dsh',
    nativeWritable: true,
    structuredToolEvents: true,
    reasoning: 'preserve',
    textToolReplay: false,
    phase: 2
  },
  claude: {
    provider: 'claude',
    nativeWritable: true,
    structuredToolEvents: false,
    reasoning: 'lossy',
    textToolReplay: true,
    phase: 2
  },
  codex: {
    provider: 'codex',
    nativeWritable: false,
    structuredToolEvents: false,
    reasoning: 'lossy',
    textToolReplay: true,
    phase: 3,
    reason: 'Phase 3 pending: requires rollout format gate + isolated app-server resume/read probe'
  },
  agy: {
    provider: 'agy',
    nativeWritable: false,
    structuredToolEvents: false,
    reasoning: 'lossy',
    textToolReplay: true,
    phase: 3,
    reason: 'Phase 3 pending: requires sanitized template DB + isolated ACP session/load probe'
  },
  pi: {
    provider: 'pi',
    nativeWritable: false,
    structuredToolEvents: true,
    reasoning: 'preserve',
    textToolReplay: false,
    phase: 3,
    reason: 'Phase 3 pending: requires v3 JSONL tree writer + isolated pi --mode rpc probe'
  }
}

const DEFAULT_WRITERS: ReadonlyMap<string, HandoffNativeWriter> = new Map([
  [
    'dsh',
    {
      capability: HANDOFF_WRITER_CAPABILITIES.dsh,
      write: (ctx) => writeDshV4NativeSession(ctx)
    }
  ],
  [
    'claude',
    {
      capability: HANDOFF_WRITER_CAPABILITIES.claude,
      write: (ctx) => writeClaudeNativeSession(ctx)
    }
  ]
])

export function getHandoffWriter(provider: string): HandoffNativeWriter | null {
  return DEFAULT_WRITERS.get(provider) ?? null
}

export type MaterializeHandoffOutcome =
  | {
      route: 'native'
      result: NativeWriteResult
    }
  | {
      route: 'ir-prompt'
      fallbackReason: string
    }

/**
 * Attempts native materialization for `targetProvider`.
 * If the provider is unsupported (e.g. Phase 3 `codex`/`agy`/`pi`), throws during write,
 * or fails `verify`, any newly created native files are deleted via `cleanup()` and the
 * caller cleanly falls back to `ir-prompt`.
 */
export function materializeNativeHandoff(args: {
  targetProvider: string
  context: NativeWriteContext
  verify?: (result: NativeWriteResult) => boolean | Promise<boolean>
}): Promise<MaterializeHandoffOutcome> {
  return runMaterialize(args)
}

async function runMaterialize(args: {
  targetProvider: string
  context: NativeWriteContext
  verify?: (result: NativeWriteResult) => boolean | Promise<boolean>
}): Promise<MaterializeHandoffOutcome> {
  const writer = getHandoffWriter(args.targetProvider)
  if (!writer || !writer.capability.nativeWritable) {
    const cap = HANDOFF_WRITER_CAPABILITIES[args.targetProvider]
    return {
      route: 'ir-prompt',
      fallbackReason:
        cap?.reason ?? `no native writer registered for provider '${args.targetProvider}'`
    }
  }
  let result: NativeWriteResult | undefined
  try {
    result = writer.write(args.context)
    if (args.verify) {
      const ok = await args.verify(result)
      if (!ok) {
        result.cleanup()
        return {
          route: 'ir-prompt',
          fallbackReason: `native handoff verification rejected '${args.targetProvider}' session`
        }
      }
    }
    return { route: 'native', result }
  } catch (error) {
    if (result) {
      try {
        result.cleanup()
      } catch {
        // Best-effort cleanup of newly created file only.
      }
    }
    return {
      route: 'ir-prompt',
      fallbackReason: error instanceof Error ? error.message : String(error)
    }
  }
}
