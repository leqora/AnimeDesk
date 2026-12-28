import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { readJson, writeJsonAtomic } from './jsonStore.js'
import { safeDirName } from './paths.js'
import { titleKey } from '../shared/domain.js'
import { autoAnswer, menuKind, parsePlayerArgs } from './aniCliBridge.js'
import { RETRYABLE_ERRORS, retryDelayMs, shouldGiveUp } from '../shared/autoDownload.js'

export function createDownloads({ file, aniCli, fetcher, onChange = () => {}, onFinished = () => {}, now =() => new Date().toISOString(), uuid = () => crypto.randomUUID(), resolvePrefs = null, episodeLists = null, clock = Date.now, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout }) {
  const db = readJson(file, { version: 1, items: [] }).data
  const save = () => writeJsonAtomic(file, db)
  // Unfinished items survive an app restart; whatever was running or queued comes back paused, except
  // auto items: nobody would resume those by hand, so they wait a short while and then try again.
  // Items waiting for a retry keep their status and retryAt, so the timer picks them up again.
  const RESTART_RETRY_MS = 2 * 60 * 1000
  let queue = (db.queue ?? []).map((i) => {
    if (!['queued', 'downloading'].includes(i.status)) return { ...i }
    return i.auto ? { ...i, status: 'waiting', retryAt: clock() + RESTART_RETRY_MS } : { ...i, status: 'paused' }
  })
  let active = null // { item, session, fetch, stopped }
  let retryTimer = null
  let disposed = false
  const MAX_TIMER_MS = 2 ** 31 - 1 // setTimeout overflows beyond this

  // Called once per item that ends as done or error (never for cancelled/paused).
  const finished = (item) => {
    try { onFinished({ title: item.title, episode: item.episode, status: item.status }) } catch (err) { console.warn('downloads: onFinished failed', err?.message) }
  }

  const emit = () => {
    db.queue = queue.filter((i) => !['done', 'cancelled'].includes(i.status))
    // a full disk must not stop the queue
    try { save() } catch (err) { console.warn('downloads: saving the queue failed', err?.message) }
    armRetryTimer()
    onChange()
  }

  // One timer, set for the earliest retryAt among waiting items; emit() re-arms it after every change.
  function armRetryTimer() {
    if (retryTimer != null) { clearTimer(retryTimer); retryTimer = null }
    if (disposed) return
    let earliest = null
    for (const i of queue) if (i.status === 'waiting' && (earliest == null || i.retryAt < earliest)) earliest = i.retryAt
    if (earliest == null) return
    retryTimer = setTimer(onRetryTimer, Math.min(Math.max(0, earliest - clock()), MAX_TIMER_MS))
  }

  function onRetryTimer() {
    retryTimer = null
    if (disposed) return
    const nowMs = clock()
    for (const i of queue) {
      if (i.status === 'waiting' && i.retryAt <= nowMs) { i.status = 'queued'; i.retryAt = null }
    }
    emit()
    pump()
  }

  // An auto item with a retryable error waits for its next attempt until it has been tried for too long.
  // Returns true when the item went to waiting.
  function scheduleRetry(item, error) {
    if (!item.auto || !RETRYABLE_ERRORS.includes(error)) return false
    const nowMs = clock()
    item.attempts = (item.attempts ?? 0) + 1
    item.firstTriedAt = item.firstTriedAt ?? nowMs
    if (shouldGiveUp({ firstTriedAt: item.firstTriedAt, now: nowMs })) return false
    item.status = 'waiting'
    item.error = error
    item.percent = 0
    item.retryAt = nowMs + retryDelayMs(item.attempts)
    return true
  }

  const samePath = (a, b) => {
    const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
    return norm(a) === norm(b)
  }
  const isRegistered = (file) => db.items.some((e) => samePath(e.path, file))

  function register(item, filePath) {
    if (isRegistered(filePath)) return
    const before = db.items
    db.items = [...before, { id: uuid(), title: item.title, episode: item.episode, path: filePath, size: fs.statSync(filePath).size, downloadedAt: now(), ...(item.mode ? { mode: item.mode } : {}) }]
    try { save() } catch (err) { db.items = before; throw err }
  }

  const targetDirOf = (item) => path.join(item.dir, safeDirName(item.title))

  // A download that is not running can still have left its unfinished file (app quit, crash).
  function removeLeftover(item) {
    const dir = targetDirOf(item)
    if (active && targetDirOf(active.item) === dir && active.item.episode === item.episode) return
    const suffix = ` Episode ${item.episode}.part.mp4`
    try {
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name)
        if (name.endsWith(suffix) && !isRegistered(file)) fs.rmSync(file, { force: true })
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('downloads: removing the unfinished file failed', err?.message)
    }
  }

  function stop(job) {
    job.stopped = true
    job.fetch?.kill()
    job.session.kill()
  }

  function start(item) {
    const targetDir = targetDirOf(item)
    item.status = 'downloading'
    item.percent = 0
    item.error = null
    let session
    let notFound = false
    const job = { item, session: null, fetch: null, stopped: false }
    try {
      fs.mkdirSync(targetDir, { recursive: true }) // ani-cli never creates it
      const prefs = resolvePrefs ? resolvePrefs(item.aniCliTitle) : {}
      item.mode = prefs.mode ?? null
      session = aniCli.startSession({
        query: item.aniCliTitle,
        quality: prefs.quality,
        mode: prefs.mode,
        player: 'play', // ani-cli only finds the link; the fetcher downloads it
        episodes: item.episode,
        onMenu: async ({ prompt, lines }) => {
          if (menuKind(prompt) === 'episode' && item.mode) {
            try { episodeLists?.set(item.aniCliTitle, item.mode, lines) } catch (err) { console.warn('downloads: saving the episode list failed', err?.message) }
          }
          const answer = autoAnswer(prompt, lines, { anime: item.aniCliTitle, episode: item.episode })
          if (answer == null && menuKind(prompt) === 'anime') notFound = true
          return answer
        },
        onPlay: async ({ args }) => {
          if (job.stopped || job.fetch) return 1
          job.fetch = fetcher.fetch({
            info: parsePlayerArgs(args),
            dir: targetDir,
            isProtected: isRegistered,
            onPercent: (p) => { if (!job.stopped) { item.percent = p; onChange() } }, // progress is not worth a disk write
          })
          return (await job.fetch.done).ok ? 0 : 1
        },
      })
    } catch (err) {
      // e.g. "tools-missing" or a folder that cannot be created: fail this item, keep the queue moving
      item.status = 'error'
      item.error = err.message
      emit()
      finished(item)
      pump()
      return
    }
    job.session = session
    active = job
    emit()
    session.done.then(async (r) => {
      // the fetch decides the outcome; it may still be cleaning up when ani-cli is already gone
      const fetched = job.fetch ? await job.fetch.done : null
      active = null
      // quitting: what is on disk keeps saying "downloading", so the restart rules apply
      if (disposed && !fetched?.ok) return
      const wasDownloading = item.status === 'downloading'
      if (wasDownloading) {
        if (fetched?.ok) {
          try {
            register(item, fetched.path)
            item.status = 'done'
            item.percent = 100
          } catch (err) {
            // the finished file stays where it is
            console.warn('downloads: registering the finished download failed', err?.message)
            item.status = 'error'
            item.error = 'unknown'
          }
        } else {
          // no fetch: ani-cli failed, or ended without ever handing over a link
          const error = fetched ? fetched.error : r.ok ? 'file-not-found' : notFound ? 'not-found' : (r.error ?? 'unknown')
          if (!scheduleRetry(item, error)) {
            item.status = 'error'
            item.error = error
          }
        }
      }
      emit()
      if (wasDownloading && item.status !== 'waiting') finished(item)
      if (!disposed) pump() // a session ending while the app quits must not start the next item
    })
  }

  function pump() {
    if (active) return
    const next = queue.find((i) => i.status === 'queued')
    if (next) start(next)
  }

  const isDownloaded = (title, episode) => {
    const key = titleKey(title)
    return db.items.some((e) => e.episode === episode && titleKey(e.title) === key && fs.existsSync(e.path))
  }

  function enqueue({ title, aniCliTitle, episodes, dir, auto = false }) {
    for (const ep of episodes) {
      const episode = String(ep)
      const key = titleKey(aniCliTitle)
      const existing = queue.find((i) => i.episode === episode && titleKey(i.aniCliTitle) === key && !['done', 'cancelled'].includes(i.status))
      if (existing) {
        // asking again for a stopped episode means "try again", never a second copy; an episode the
        // user paused stays paused when only the auto-downloader asks
        if (existing.status === 'error' || (existing.status === 'paused' && !auto)) existing.status = 'queued'
        continue
      }
      if (isDownloaded(title, episode)) continue
      queue.push({ id: uuid(), title, aniCliTitle, episode, dir, status: 'queued', percent: 0, error: null, ...(auto ? { auto: true } : {}) })
    }
    emit()
    pump()
    return queueItems()
  }

  // The user retrying a failed auto item starts a new full waiting cycle.
  const restartCycle = (item) => { if (item.auto) { item.attempts = 0; item.firstTriedAt = null } }

  function retryFailed() {
    for (const i of queue) if (i.status === 'error') { restartCycle(i); i.status = 'queued' }
    emit()
    pump()
  }

  function pause(id) {
    const item = queue.find((i) => i.id === id)
    if (!item) return
    if (item.status === 'downloading' && active?.item === item) {
      item.status = 'paused'
      stop(active)
    } else if (item.status === 'queued') {
      item.status = 'paused'
    }
    emit()
  }

  function resume(id) {
    const item = queue.find((i) => i.id === id)
    if (!item || !['paused', 'error', 'waiting'].includes(item.status)) return
    if (item.status === 'error') restartCycle(item) // a waiting item keeps its cycle
    item.status = 'queued'
    item.retryAt = null
    emit()
    pump()
  }

  function cancel(id) {
    const item = queue.find((i) => i.id === id)
    if (!item) return
    queue = queue.filter((i) => i !== item)
    if (active?.item === item) {
      item.status = 'cancelled'
      stop(active)
    } else {
      removeLeftover(item)
    }
    emit()
  }

  const queueItems = () => queue.map((i) => ({ ...i }))
  const withMissing = (e) => ({ ...e, missing: !fs.existsSync(e.path) })

  armRetryTimer() // a retryAt that passed while the app was closed fires right away

  return {
    dispose() {
      disposed = true
      if (retryTimer != null) { clearTimer(retryTimer); retryTimer = null }
      if (active) stop(active) // no ffmpeg may outlive the app
    },
    // After the computer wakes up, timers may have slept through retryAt.
    rearm: armRetryTimer,
    enqueue, retryFailed, pause, resume, cancel, queueItems,
    listDownloaded: () => db.items.map(withMissing),
    getDownloaded: (id) => { const e = db.items.find((x) => x.id === id); return e ? withMissing(e) : null },
    removeDownloaded(id, { deleteFile = false } = {}) {
      const e = db.items.find((x) => x.id === id)
      if (!e) return false
      if (deleteFile) fs.rmSync(e.path, { force: true })
      db.items = db.items.filter((x) => x !== e)
      save()
      return true
    },
  }
}
