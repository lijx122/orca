import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import type { AgentSessionProviderHandleLink } from '../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { isAgentSessionProviderHandleLink } from '../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import type { CanonicalHandoffIr, KnownDelta } from './canonical-ir'
import {
  resolveHandoffPathMapper,
  resolveHandoffTargetHome,
  resolveOrcaHandoffMode,
  type OrcaHandoffMode
} from './mode'
import {
  getHandoffWriter,
  materializeNativeHandoff,
  type NativeWriteResult
} from './writers/registry'

const DEFAULT_HANDLE_TRANSPORTS: Readonly<Record<string, string>> = {
  claude: 'claude-sdk',
  codex: 'codex-app-server',
  pi: 'jsonl-rpc',
  agy: 'acp',
  antigravity: 'acp',
  dsh: 'dsh'
}

/** Lightweight local verification hook: confirms the materialized session artifact exists and is non-empty without requiring live account credentials. */
export function defaultVerifyNativeProviderHandoff(result: {
  provider: string
  sessionId: string
  filePath: string
}): boolean {
  try {
    return (
      typeof result.sessionId === 'string' &&
      result.sessionId.trim().length > 0 &&
      existsSync(result.filePath) &&
      statSync(result.filePath).size > 0
    )
  } catch {
    return false
  }
}

export function resolveHandoffHandleTransport(
  agent: string,
  declaredTransport?: string
): string | null {
  if (declaredTransport && declaredTransport.trim().length > 0) {
    return declaredTransport.trim()
  }
  return DEFAULT_HANDLE_TRANSPORTS[agent.trim().toLowerCase()] ?? null
}

/** Builds a validated `adopted` handle link so the target adapter resumes the materialized session on next start. */
export function createProviderSwitchHandleLink(args: {
  agent: string
  transport: string
  nativeSessionId: string
  fence: number
  now: number
}): AgentSessionProviderHandleLink | null {
  const link: AgentSessionProviderHandleLink = {
    linkId: `handoff_${randomUUID().replaceAll('-', '')}`,
    handle: {
      transport: args.transport,
      agent: args.agent,
      nativeId: args.nativeSessionId
    },
    origin: 'adopted',
    mintedAtFence: args.fence,
    observedAt: args.now
  }
  return isAgentSessionProviderHandleLink(link) ? link : null
}

export type NativeHandoffResumeHandle = {
  agent: string
  nativeSessionId: string
  filePath: string
  knownDeltas: KnownDelta[]
  cleanup: () => void
}

export type ResolveProviderHandoffArgs = {
  mode?: OrcaHandoffMode
  targetProvider: string
  targetHome: string | null
  cwd: string
  buildIr: () => Promise<CanonicalHandoffIr | null>
  buildPrompt: () => Promise<string | null>
  verify?: (result: NativeWriteResult) => boolean | Promise<boolean>
  applyResumeHandle?: (handle: NativeHandoffResumeHandle) => boolean | void | Promise<boolean | void>
  /** When true, falls back to ir-prompt if no applyResumeHandle consumer is wired. */
  requireResumeConsumer?: boolean
  initStateDbIfMissing?: boolean
  log?: (entry: Record<string, unknown>) => void
}

export type ResolveProviderHandoffResult = {
  route: 'legacy' | 'ir-prompt' | 'ir-native' | 'none'
  handoffText: string | null
  nativeHandle?: NativeHandoffResumeHandle
  fallbackReason?: string
}

function defaultLog(entry: Record<string, unknown>): void {
  console.info('[handoff-ir]', JSON.stringify(entry))
}

/**
 * Runtime seam connecting Orca's `loadProviderHandoff` to the Phase 3 native writers.
 * - `legacy`: delegates directly to upstream excerpt builder.
 * - `ir-prompt`: delegates directly to lossless Canonical IR prompt builder.
 * - `ir-native`: materializes a native session for `targetProvider`, verifies it,
 *   hands the resulting `nativeSessionId` + `filePath` to `applyResumeHandle`, and
 *   suppresses prompt excerpt duplication (`handoffText: null`). On any missing home,
 *   unsupported writer, write error, verify rejection, or resume-bind rejection, any
 *   newly created files/DB rows are cleaned up and execution seamlessly falls back to
 *   `ir-prompt` without blocking the user's turn.
 */
export async function resolveProviderHandoffForMode(
  args: ResolveProviderHandoffArgs
): Promise<ResolveProviderHandoffResult> {
  const mode = args.mode ?? resolveOrcaHandoffMode()
  const log = args.log ?? defaultLog

  if (mode === 'legacy') {
    const handoffText = await args.buildPrompt()
    return { route: handoffText ? 'legacy' : 'none', handoffText }
  }

  if (mode === 'ir-prompt') {
    const handoffText = await args.buildPrompt()
    return { route: handoffText ? 'ir-prompt' : 'none', handoffText }
  }

  const fallback = async (reason: string): Promise<ResolveProviderHandoffResult> => {
    log({
      event: 'fallback',
      mode: 'ir-native',
      toProvider: args.targetProvider,
      reason
    })
    const handoffText = await args.buildPrompt()
    return {
      route: handoffText ? 'ir-prompt' : 'none',
      handoffText,
      fallbackReason: reason
    }
  }

  const writer = getHandoffWriter(args.targetProvider)
  if (!writer?.capability.nativeWritable) {
    return fallback(`no native writer registered for provider '${args.targetProvider}'`)
  }

  if (args.requireResumeConsumer && !args.applyResumeHandle) {
    return fallback(
      `no adapter resume consumer wired for provider '${args.targetProvider}'`
    )
  }

  const effectiveTargetHome = resolveHandoffTargetHome(args.targetProvider, args.targetHome)
  if (!effectiveTargetHome || effectiveTargetHome.trim().length === 0) {
    return fallback(`target account home unavailable for provider '${args.targetProvider}'`)
  }

  let ir: CanonicalHandoffIr | null
  try {
    ir = await args.buildIr()
  } catch (error) {
    return fallback(
      `failed to export canonical IR: ${error instanceof Error ? error.message : String(error)}`
    )
  }

  if (!ir || ir.turns.length === 0) {
    return { route: 'none', handoffText: null }
  }

  const targetPathForMetadata = resolveHandoffPathMapper()
  const outcome = await materializeNativeHandoff({
    targetProvider: args.targetProvider,
    context: {
      ir,
      targetHome: effectiveTargetHome,
      cwd: args.cwd,
      ...(args.initStateDbIfMissing ? { initStateDbIfMissing: true } : {}),
      ...(targetPathForMetadata ? { targetPathForMetadata } : {})
    },
    verify: args.verify ?? defaultVerifyNativeProviderHandoff
  })

  if (outcome.route !== 'native') {
    return fallback(outcome.fallbackReason)
  }

  const handle: NativeHandoffResumeHandle = {
    agent: args.targetProvider,
    nativeSessionId: outcome.result.sessionId,
    filePath: outcome.result.filePath,
    knownDeltas: outcome.result.knownDeltas,
    cleanup: outcome.result.cleanup
  }

  if (args.applyResumeHandle) {
    try {
      const bound = await args.applyResumeHandle(handle)
      if (bound === false) {
        handle.cleanup()
        return fallback(
          `target adapter rejected native resume handle for '${args.targetProvider}'`
        )
      }
    } catch (error) {
      try {
        handle.cleanup()
      } catch {
        // Best-effort cleanup only.
      }
      return fallback(
        `adapter resume bind threw: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  log({
    event: 'native-handoff',
    mode: 'ir-native',
    toProvider: args.targetProvider,
    nativeSessionId: handle.nativeSessionId,
    filePath: handle.filePath,
    turns: ir.turns.length,
    knownDeltaCount: handle.knownDeltas.length
  })

  return {
    route: 'ir-native',
    handoffText: null,
    nativeHandle: handle
  }
}
