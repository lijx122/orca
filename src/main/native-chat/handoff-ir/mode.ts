export const ORCA_HANDOFF_MODES = ['legacy', 'ir-prompt', 'ir-native'] as const
export type OrcaHandoffMode = (typeof ORCA_HANDOFF_MODES)[number]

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
