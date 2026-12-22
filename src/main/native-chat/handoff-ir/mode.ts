export const ORCA_HANDOFF_MODES = ['legacy', 'ir-prompt', 'ir-native'] as const
export type OrcaHandoffMode = (typeof ORCA_HANDOFF_MODES)[number]

const HANDOFF_TARGET_HOME_ENV: Readonly<Record<string, string>> = {
  codex: 'ORCA_HANDOFF_CODEX_HOME',
  pi: 'ORCA_HANDOFF_PI_DIR',
  claude: 'ORCA_HANDOFF_CLAUDE_DIR',
  dsh: 'ORCA_HANDOFF_DSH_HOME',
  agy: 'ORCA_HANDOFF_GEMINI_DIR',
  antigravity: 'ORCA_HANDOFF_GEMINI_DIR'
}

/** Defaults to `legacy` so upstream behavior stays unchanged unless explicitly opted in. */
export function resolveOrcaHandoffMode(
  env: Readonly<Record<string, string | undefined>> = process.env
): OrcaHandoffMode {
  const raw = env.ORCA_HANDOFF_MODE?.trim().toLowerCase()
  if (raw === 'ir-prompt' || raw === 'ir-native' || raw === 'legacy') {
    return raw
  }
  return 'legacy'
}

/**
 * Optional per-provider target home override for `handoff-ir` writers ONLY.
 * Lets a sandboxed WSL2 `orcad` write native session files into the directory
 * the CLI actually reads without changing `orcad`'s own `HOME`/`*_HOME` (so
 * managed hooks are never written into real user agent configs).
 */
export function resolveHandoffTargetHome(
  provider: string,
  fallbackHome: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env
): string | null {
  const key = HANDOFF_TARGET_HOME_ENV[provider.trim().toLowerCase()]
  const override = key ? env[key]?.trim() : undefined
  if (override) {
    return override
  }
  return fallbackHome
}

/**
 * Converts host POSIX paths to Windows paths when a Linux `orcad` writes
 * session metadata consumed by Windows CLI binaries (`ORCA_HANDOFF_TARGET_PLATFORM=win32`).
 */
export function resolveHandoffPathMapper(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform
): ((hostPath: string) => string) | undefined {
  if (platform !== 'linux' || env.ORCA_HANDOFF_TARGET_PLATFORM?.trim().toLowerCase() !== 'win32') {
    return undefined
  }
  const distro = env.ORCA_HANDOFF_WSL_DISTRO?.trim() || 'Ubuntu'
  return (hostPath: string): string => {
    if (!hostPath || /^[A-Za-z]:[\\/]/.test(hostPath) || hostPath.startsWith('\\\\')) {
      return hostPath
    }
    const mntMatch = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/.exec(hostPath)
    if (mntMatch) {
      const drive = mntMatch[1]!.toUpperCase()
      const rest = (mntMatch[2] ?? '').replace(/\//g, '\\')
      return rest ? `${drive}:\\${rest}` : `${drive}:\\`
    }
    if (hostPath.startsWith('/')) {
      const rest = hostPath.replace(/^\/+/, '').replace(/\//g, '\\')
      return `\\\\wsl.localhost\\${distro}\\${rest}`
    }
    return hostPath
  }
}
