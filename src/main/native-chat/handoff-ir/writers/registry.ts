import type { CanonicalHandoffIr, KnownDelta } from '../canonical-ir'
import { writeAgyNativeSession } from './agy-writer'
import { writeClaudeNativeSession } from './claude-writer'
import { writeCodexNativeSession } from './codex-writer'
import { writeDshV4NativeSession } from './dsh-writer'
import { writePiNativeSession } from './pi-writer'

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
  cliVersion?: string
  initStateDbIfMissing?: boolean
  /** Optional path translator for metadata written into cross-OS session files/DB rows (e.g. WSL2 -> Windows). */
  targetPathForMetadata?: (hostPath: string) => string
}

export type HandoffWriterCapability = {
  provider: string
  nativeWritable: boolean
  structuredToolEvents: boolean
  reasoning: 'preserve' | 'lossy' | 'dropped'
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
  pi: {
    provider: 'pi',
    nativeWritable: true,
    structuredToolEvents: true,
    reasoning: 'preserve',
    textToolReplay: false,
    phase: 3
  },
  agy: {
    provider: 'agy',
    nativeWritable: true,
    structuredToolEvents: false,
    reasoning: 'preserve',
    textToolReplay: true,
    phase: 3
  },
  codex: {
    provider: 'codex',
    nativeWritable: true,
    structuredToolEvents: false,
    reasoning: 'dropped',
    textToolReplay: true,
    phase: 3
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
  ],
  [
    'pi',
    {
      capability: HANDOFF_WRITER_CAPABILITIES.pi,
      write: (ctx) => writePiNativeSession(ctx)
    }
  ],
  [
    'agy',
    {
      capability: HANDOFF_WRITER_CAPABILITIES.agy,
      write: (ctx) => writeAgyNativeSession(ctx)
    }
  ],
  [
    'codex',
    {
      capability: HANDOFF_WRITER_CAPABILITIES.codex,
      write: (ctx) => writeCodexNativeSession(ctx)
    }
  ]
])

const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  antigravity: 'agy'
}

export function normalizeHandoffWriterProvider(provider: string): string {
  const lower = provider.trim().toLowerCase()
  return PROVIDER_ALIASES[lower] ?? lower
}

export function getHandoffWriter(provider: string): HandoffNativeWriter | null {
  return DEFAULT_WRITERS.get(normalizeHandoffWriterProvider(provider)) ?? null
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
