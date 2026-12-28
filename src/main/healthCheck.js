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
  // Never update tools while an ani-cli session is alive.
  // onBusy runs on every busy poll (before each sleep).
  const waitIdle = async (onBusy) => {
    while (isBusy()) {
      if (onBusy) onBusy()
      await sleep(BUSY_POLL_MS)
    }
  }

  // One update lock: updates never overlap; a rejection does not poison the chain.
  let updateChain = Promise.resolve()
  async function updateTools({ waitForIdle = true, onProgress, onBusy, onStart } = {}) {
    // Wait before joining the lock so a user-triggered (no-wait) update never queues behind a waiter.
    if (waitForIdle) await waitIdle(onBusy)
    const job = updateChain.then(async () => {
      if (waitForIdle) await waitIdle(onBusy) // guards a session started meanwhile
      if (onStart) onStart()
      return onProgress ? toolManager.updateAll(AUTO_UPDATE_TOOLS, onProgress) : toolManager.updateAll(AUTO_UPDATE_TOOLS)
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
    // While only waiting for sessions to end, playing stays allowed; the update itself blocks it.
    const setWaiting = () => { if (!state.waiting) set(healthState('updating', { waiting: true })) }
    try {
      const job = updateTools({
        onBusy: () => {
          setWaiting()
          try { onWaitIdle() } catch (e) { warn('onWaitIdle', e) }
        },
        onStart: () => { if (state.waiting) set(healthState('updating')) },
      })
      // updateTools polls once synchronously, so a busy start has already reported 'waiting' here.
      if (!state.waiting) set(healthState('updating'))
      const updated = await job
      // Someone else may have updated while we waited.
      const after = fingerprint()
      if (updated.length > 0 || HEALTH_TOOLS.some((id) => after[id] !== before[id])) {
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
