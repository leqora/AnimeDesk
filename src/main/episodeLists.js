import { readJson, writeJsonAtomic } from './jsonStore.js'
import { titleKey } from '../shared/domain.js'
import { MODES } from './settings.js'

const listAt = (e) => (Array.isArray(e?.episodes) && e.episodes.some((x) => typeof x === 'string' && x) ? Date.parse(e.at) || 0 : -Infinity)

// Moves series under the current title key. On a collision each mode keeps the later list; on a tie the one
// already under that key.
export function migrateEpisodeLists(series) {
  const out = {}
  const moved = ([name]) => titleKey(name) !== name
  for (const [name, rec] of Object.entries(series).sort((a, b) => moved(a) - moved(b))) {
    const k = titleKey(name) || name
    if (!Object.hasOwn(out, k) || out[k] === null || typeof out[k] !== 'object') { out[k] = rec; continue }
    const merged = { ...out[k] }
    for (const mode of MODES) if (listAt(rec?.[mode]) > listAt(merged[mode])) merged[mode] = rec[mode]
    out[k] = merged
  }
  return out
}

// The real ani-cli episode list per series and mode ("0", "12.5", gaps), so the series page can show it
// instead of 1..max. Filled whenever ani-cli shows its episode menu.
export function createEpisodeLists(file, { now = () => new Date().toISOString() } = {}) {
  const loaded = readJson(file, { version: 1, series: {} }).data
  const db = loaded && typeof loaded.series === 'object' && loaded.series !== null ? { ...loaded, series: migrateEpisodeLists(loaded.series) } : { version: 1, series: {} }

  function get(title, mode) {
    const e = db.series[titleKey(title)]?.[mode]
    if (!Array.isArray(e?.episodes)) return null
    const list = e.episodes.filter((x) => typeof x === 'string' && x)
    return list.length ? list : null
  }

  function set(title, mode, list) {
    const k = titleKey(title)
    if (!k || !MODES.includes(mode) || !Array.isArray(list)) return
    const episodes = list.map((l) => String(l ?? '').trim()).filter(Boolean)
    if (!episodes.length) return
    const prev = get(title, mode)
    if (prev && prev.length === episodes.length && prev.every((x, i) => x === episodes[i])) return
    db.series[k] = { ...(db.series[k] ?? {}), [mode]: { episodes, at: now() } }
    writeJsonAtomic(file, db)
  }

  return { get, set }
}
