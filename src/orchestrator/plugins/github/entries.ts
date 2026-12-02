// Per-number watch entries shared by the github plugins (pr / issue).

export interface WatchedEntry {
  repo?: string
  number: number
  channels?: string[]
}

// Tracked-only; see `Plugin.assertRepoMode` for rationale. Mode invariants:
//   single-repo (topRepo set):   entryRepo must be absent or equal topRepo.
//   multi-repo  (topRepo unset): entryRepo must be set — no inherit target.
export function assertEntryRepoMode(
  pluginName: string,
  entryId: string,
  entryRepo: string | undefined,
  topRepo: string | undefined,
): void {
  if (topRepo) {
    if (entryRepo != null && entryRepo !== topRepo) {
      throw new Error(
        `single-repo mode (config.repo=${topRepo}) but ${pluginName} ${entryId} pins repo=${entryRepo}; remove or align`
      )
    }
  } else {
    if (!entryRepo) {
      throw new Error(
        `multi-repo mode (no config.repo) requires repo on every entry — ${pluginName} ${entryId} is missing one`
      )
    }
  }
}

export function resolveRepoEntry(entry: WatchedEntry, defaultRepo?: string): { repo: string; number: number; channels: string[] } {
  const repo = entry.repo ?? defaultRepo
  if (!repo) throw new Error(`watched entry missing repo: ${JSON.stringify(entry)}`)
  return { repo, number: entry.number, channels: entry.channels ?? [] }
}
