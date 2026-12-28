export const STATUSES = ['watching', 'completed', 'planned', 'paused', 'dropped']
export const TOOL_IDS = ['bash', 'ani-cli', 'mpv', 'yt-dlp', 'ffmpeg']
export const OPTIONAL_TOOL_IDS = ['uosc']

export function normalizeTitle(title) {
  return String(title).replace(/\s*\(\d+\s+episodes?\)\s*$/i, '').trim()
}

// The key under which a series is looked up and stored: variants that differ only in typography are one series.
// Season, number, diacritics and punctuation stay significant.
export function titleKey(title) {
  return normalizeTitle(title ?? '')
    .replace(/[\u2019\u2018\u02bc`]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// The library entry of a series. Entries differing only in typography may both exist: the one matching apart
// from case wins, otherwise the one watched last.
export function findByTitle(entries, title) {
  const name = (e) => e.aniCliTitle ?? e.title
  const strict = (t) => normalizeTitle(t).toLowerCase()
  const key = titleKey(title)
  const found = entries.filter((e) => titleKey(name(e)) === key)
  if (!found.length) return null
  const exact = found.filter((e) => strict(name(e)) === strict(title))
  const watched = (e) => Date.parse(e.lastWatchedAt) || 0
  return (exact.length ? exact : found).reduce((best, e) => (watched(e) > watched(best) ? e : best))
}

// ani-cli shows anime menu lines as "<n> <title>"
export function animeLineTitle(line) {
  return String(line).replace(/^\s*\d+\s+/, '').trim()
}

// The episode "Continue" offers: the one after the highest watched whole episode, or the latest started one beyond it
// (a saved position in `progress`, keyed by episode number). Past a known total: the first unwatched, or 1 when all are watched.
export function nextEpisode(entry, progress = {}) {
  const watched = entry.watchedEpisodes
  const total = entry.totalEpisodes ?? null
  const h = watched.reduce((m, n) => Math.max(m, Math.floor(n)), 0)
  let c = h + 1
  for (const key of Object.keys(progress ?? {})) {
    const n = /^\d+$/.test(key) ? Number(key) : NaN
    if (n > h && (total == null || n <= total) && !watched.includes(n)) c = Math.max(c, n)
  }
  if (total != null && c > total) {
    for (let ep = 1; ep <= total; ep++) if (!watched.includes(ep)) return ep
    return 1
  }
  return c
}
