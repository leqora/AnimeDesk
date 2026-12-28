import { AUTO_UPDATE_TOOLS } from './toolSources.js'
import { HEALTH_TOOLS, toolFingerprint, trustLastCheck } from '../shared/health.js'

const LIGHT = {
  ok: 'green',
  checking: 'yellow',
  updating: 'yellow',
  'source-slow': 'yellow',
  'missing-tools': 'red',
  'source-down': 'red',
  offline: 'red',
}

export function healthState(reason, extra = {}) {
  return { light: LIGHT[reason], reason, ...extra }
}

export function shouldDailyCheck(last, now) {
  return !last || Date.parse(now) - Date.parse(last) >= 24 * 60 * 60 * 1000
}

export const BUSY_POLL_MS = 5000
const NOOP_STORE = { read: () => null, write() {}, clear() {} }

export function createHealthCheck({
  toolManager,
  aniCli,
  isOnline,
  onState = () => {},
  store = NOOP_STORE,
  now = () => Date.now(),
  isBusy = () => false,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  onWaitIdle = () => {},
}) {
  let state = healthState('checking')
  let running = null

  const set = (s) => { state = s; onState(s); return s }
  const safeTest = async () => { try { return await aniCli.selfTest() } catch { return 'failed' } }
  const versionOf = (id) => (typeof toolManager.version === 'function' ? toolManager.version(id) : null)
  const fingerprint = () => toolFingerprint(versionOf)
  const warn = (what, e) => console.warn(`[health] ${what} failed:`, e?.message ?? e)

  const readRecord = () => {
    try { return store.read() } catch (e) { warn('record read', e); return null }
  }
  const writeRecord = (tools) => {
    try { store.write({ okAt: new Date(now()).toISOString(), tools }) } catch (e) { warn('record write', e) }
  }
  const clearRecord = () => {
    try { store.clear() } catch (e) { warn('record clear', e) }
  }
  // One update lock: updates never overlap; a rejection does not poison the chain.
  let updateChain = Promise.resolve()
  // True while a health check waits for its update; only then do updates change the published state.
  let checkUpdating = false
  // True while any update is replacing tools.
  let replacing = false
  // Queued user-triggered updates: they ignore sessions, so nothing ahead of them keeps waiting for one.
  let urgent = 0

  const publishUpdate = (waiting) => {
    if (state.reason !== 'updating' || Boolean(state.waiting) !== waiting) set(healthState('updating', waiting ? { waiting } : {}))
  }

  // Never update tools while an ani-cli session is alive.
  // onBusy runs on every busy poll (before each sleep).
  const waitIdle = async (onBusy, skip = () => false) => {
    while (isBusy() && !skip()) {
      if (onBusy) onBusy()
      await sleep(BUSY_POLL_MS)
    }
  }
  const waitInLock = (onBusy) => waitIdle(onBusy, () => urgent > 0)

  // A session may start while the download runs: wait again right before the old tool is swapped out.
  const beforeSwap = (onBusy) => async () => {
    if (!isBusy() || urgent > 0) return
    replacing = false
    await waitInLock(() => {
      if (checkUpdating) publishUpdate(true)
      if (onBusy) onBusy()
    })
    replacing = true
    if (checkUpdating) publishUpdate(false)
  }

  async function replaceTools({ waitForIdle, onProgress, onBusy, forCheck }) {
    replacing = true
    if (checkUpdating) publishUpdate(false)
    try {
      if (waitForIdle) return await toolManager.updateAll(AUTO_UPDATE_TOOLS, onProgress, { beforeSwap: beforeSwap(onBusy) })
      return await (onProgress ? toolManager.updateAll(AUTO_UPDATE_TOOLS, onProgress) : toolManager.updateAll(AUTO_UPDATE_TOOLS))
    } finally {
      replacing = false
      // Someone else's update ended; the health check is still waiting for its turn.
      if (checkUpdating && !forCheck) publishUpdate(true)
    }
  }

  async function updateTools({ waitForIdle = true, onProgress, onBusy, forCheck = false } = {}) {
    // Wait before joining the lock so a user-triggered (no-wait) update never queues behind a waiter.
    if (waitForIdle) await waitIdle(onBusy)
    else urgent++
    const job = updateChain.then(async () => {
      if (waitForIdle) await waitInLock(onBusy) // guards a session started meanwhile
      else urgent--
      return replaceTools({ waitForIdle, onProgress, onBusy, forCheck })
    })
    updateChain = job.catch(() => {})
    return job
  }

  async function check(optimistic) {
    const missing = toolManager.missing()
    if (missing.length) return set(healthState('missing-tools', { missing }))
    const trusted = optimistic && trustLastCheck({ record: readRecord(), tools: fingerprint(), now: now() })
    set(trusted ? healthState('ok', { pending: true }) : healthState('checking'))
    if (!(await isOnline())) return set(healthState('offline'))
    const before = fingerprint()
    const first = await safeTest()
    if (first === 'ok') {
      writeRecord(before)
      return set(healthState('ok'))
    }
    if (first === 'timeout') return set(healthState('source-slow'))
    try {
      checkUpdating = true
      let updated
      try {
        const job = updateTools({
          forCheck: true,
          // While only waiting for sessions to end, playing stays allowed; replacing tools blocks it.
          onBusy: () => {
            if (!replacing) publishUpdate(true)
            try { onWaitIdle() } catch (e) { warn('onWaitIdle', e) }
          },
        })
        // updateTools polls once synchronously, so a busy start has already reported 'waiting' here.
        if (!state.waiting) publishUpdate(false)
        updated = await job
      } finally {
        checkUpdating = false
      }
      // Someone else may have updated while we waited.
      const after = fingerprint()
      if (updated.length > 0 || HEALTH_TOOLS.some((id) => after[id] !== before[id])) {
        set(healthState('checking')) // nothing is being replaced any more, so playing is allowed again
        const second = await safeTest()
        if (second === 'ok') {
          writeRecord(after)
          return set(healthState('ok'))
        }
        if (second === 'timeout') return set(healthState('source-slow'))
      }
    } catch {
      // fall through to source-down
    }
    clearRecord()
    return set(healthState('source-down'))
  }

  function run({ optimistic = false } = {}) {
    if (!running) running = check(optimistic).finally(() => { running = null })
    return running
  }

  async function dailyUpdate({ enabled, now: at }) {
    if (!enabled || !shouldDailyCheck(toolManager.lastUpdateCheck(), at)) return []
    toolManager.markUpdateCheck(at)
    try {
      return await updateTools()
    } catch {
      return []
    }
  }

  return { run, get: () => state, dailyUpdate, updateTools, whenIdle: waitIdle }
}
