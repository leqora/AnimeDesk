import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDownloads as createRealDownloads } from '../../src/main/downloads.js'

let base, sessions, aniCli, dl, changes, fetches, fetcher
const realWrite = fs.writeFileSync
// Every queue in this file gets the fake fetcher unless a test brings its own.
const createDownloads = (opts) => createRealDownloads({ fetcher, ...opts })
function fakeFetcher() {
  fetches = []
  return {
    fetch: vi.fn((opts) => {
      let resolve
      const done = new Promise((r) => { resolve = r })
      const fail = (error) => resolve({ ok: false, error, path: null })
      const f = {
        opts, done, fail, kill: vi.fn(() => fail('cancelled')),
        succeed: () => {
          const out = path.join(opts.dir, `${opts.info.title.replace(/[<>:"/\\|?*]/g, '_')} Episode ${opts.info.episode}.mp4`)
          fs.writeFileSync(out, 'video')
          resolve({ ok: true, error: null, path: out })
        },
      }
      fetches.push(f)
      return f
    }),
  }
}
function fakeAniCli() {
  sessions = []
  return {
    startSession: vi.fn((opts) => {
      let finish
      const s = { opts, done: new Promise((r) => { finish = r }), kill: vi.fn(() => finish({ ok: false, error: 'cancelled' })) }
      s.play = () => opts.onPlay({ args: ['--referrer=https://ref.example/', `--force-media-title=${opts.query} Episode ${opts.episodes}`, 'https://cdn.example/v.m3u8'] })
      // ok + download: ani-cli finds the link, AnimeDesk fetches it, ani-cli exits
      s.finish = (ok = true, download = true) => {
        if (!ok) return finish({ ok: false, error: 'unknown' })
        if (!download) return finish({ ok: true, error: null })
        const played = s.play()
        fetches.at(-1).succeed()
        played.then((code) => { s.code = code; finish({ ok: true, error: null }) })
      }
      s.fail = (error) => finish({ ok: false, error })
      s.end = (ok) => finish({ ok, error: ok ? null : 'unknown' })
      sessions.push(s)
      return s
    }),
  }
}
const flush = () => new Promise((r) => setTimeout(r, 10))

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-dls-'))
  aniCli = fakeAniCli()
  fetcher = fakeFetcher()
  changes = 0
  let n = 0
  dl = createDownloads({ file: path.join(base, 'downloads.json'), aniCli, onChange: () => changes++, uuid: () => `d${++n}`, now: () => '2026-10-01T00:00:00Z' })
})

describe('downloads', () => {
  it('downloads with the series quality and mode', async () => {
    const resolvePrefs = vi.fn(() => ({ quality: '360', mode: 'dub' }))
    let n = 0
    dl = createDownloads({ file: path.join(base, 'downloads2.json'), aniCli, onChange: () => changes++, uuid: () => `p${++n}`, now: () => '2026-10-01T00:00:00Z', resolvePrefs })
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1'], dir: base })
    expect(resolvePrefs).toHaveBeenCalledWith('Show')
    expect(aniCli.startSession).toHaveBeenCalledWith(expect.objectContaining({ quality: '360', mode: 'dub' }))
  })
  it('stores the mode in the finished record only when it is known', async () => {
    const mk = (file, resolvePrefs) => createDownloads({ file: path.join(base, file), aniCli, onChange: () => {}, uuid: () => file, now: () => '2026-10-01T00:00:00Z', ...(resolvePrefs ? { resolvePrefs } : {}) })
    const withMode = mk('m1.json', () => ({ quality: 'best', mode: 'dub' }))
    withMode.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1'], dir: base })
    sessions.at(-1).finish()
    await flush()
    expect(withMode.listDownloaded()[0].mode).toBe('dub')
    const without = mk('m2.json')
    without.enqueue({ title: 'Other', aniCliTitle: 'Other', episodes: ['1'], dir: base })
    sessions.at(-1).finish()
    await flush()
    expect(without.listDownloaded()[0]).not.toHaveProperty('mode')
  })
  it('runs one episode at a time into a safe series folder', async () => {
    dl.enqueue({ title: 'Re:Zero', aniCliTitle: 'Re:Zero', episodes: ['1', '2'], dir: base })
    expect(aniCli.startSession).toHaveBeenCalledTimes(1)
    const opts = sessions[0].opts
    expect(opts).toMatchObject({ query: 'Re:Zero', player: 'play', episodes: '1' })
    await expect(opts.onMenu({ prompt: 'Select anime: ', lines: ['1 Other', '2 Re:Zero'] })).resolves.toBe('2 Re:Zero')
    expect(dl.queueItems().map((i) => i.status)).toEqual(['downloading', 'queued'])
    const played = sessions[0].play()
    expect(fetches[0].opts.dir).toBe(path.join(base, 'Re Zero'))
    expect(fetches[0].opts.info).toMatchObject({ title: 'Re:Zero', episode: '1', url: 'https://cdn.example/v.m3u8' })
    fetches[0].opts.onPercent(42)
    expect(dl.queueItems()[0].percent).toBe(42)
    fetches[0].succeed()
    await expect(played).resolves.toBe(0)
    sessions[0].end(true)
    await flush()
    expect(aniCli.startSession).toHaveBeenCalledTimes(2)
    expect(dl.queueItems().map((i) => i.status)).toEqual(['done', 'downloading'])
    const [entry] = dl.listDownloaded()
    expect(entry).toMatchObject({ title: 'Re:Zero', episode: '1', path: path.join(base, 'Re Zero', 'Re_Zero Episode 1.mp4'), size: 5, missing: false })
    expect(changes).toBeGreaterThan(0)
  })
  it('does not queue the same episode twice', () => {
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1', '2'], dir: base })
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['2', '3'], dir: base })
    expect(dl.queueItems().map((i) => i.episode)).toEqual(['1', '2', '3'])
  })
  it('re-queues a failed or paused episode instead of adding a copy', async () => {
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1', '2'], dir: base })
    dl.pause('d2')
    sessions[0].finish(false)
    await flush()
    expect(dl.queueItems().map((i) => i.status)).toEqual(['error', 'paused'])
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1', '2'], dir: base })
    expect(dl.queueItems().map((i) => [i.id, i.episode])).toEqual([['d1', '1'], ['d2', '2']])
    expect(dl.queueItems().map((i) => i.status)).toEqual(['downloading', 'queued'])
  })
  it('skips episodes that are already downloaded, unless the file is gone', async () => {
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1'], dir: base })
    sessions[0].finish()
    await flush()
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1'], dir: base })
    expect(aniCli.startSession).toHaveBeenCalledTimes(1)
    fs.rmSync(dl.listDownloaded()[0].path)
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1'], dir: base })
    expect(aniCli.startSession).toHaveBeenCalledTimes(2)
  })
  it('retries every failed item at once', async () => {
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1', '2'], dir: base })
    sessions[0].finish(false)
    await flush()
    sessions[1].finish(false)
    await flush()
    expect(dl.queueItems().map((i) => i.status)).toEqual(['error', 'error'])
    dl.retryFailed()
    expect(dl.queueItems().map((i) => i.status)).toEqual(['downloading', 'queued'])
  })
  it('creates the series folder before the fetch', () => {
    dl.enqueue({ title: 'Fate/stay night', aniCliTitle: 'Fate/stay night', episodes: ['1'], dir: base })
    sessions[0].play()
    expect(fs.existsSync(path.join(base, 'Fate stay night'))).toBe(true)
  })
  it('marks an item as error and moves on when the session cannot start (tool missing)', () => {
    const real = aniCli.startSession.getMockImplementation()
    aniCli.startSession.mockImplementationOnce(() => { throw new Error('tools-missing') })
    aniCli.startSession.mockImplementation(real)
    dl.enqueue({ title: 'A', aniCliTitle: 'A', episodes: ['1', '2'], dir: base })
    expect(dl.queueItems().map((i) => [i.status, i.error])).toEqual([['error', 'tools-missing'], ['downloading', null]])
    expect(aniCli.startSession).toHaveBeenCalledTimes(2)
  })
  it('keeps the queue across an app restart, paused, without finished items', async () => {
    dl.enqueue({ title: 'A', aniCliTitle: 'A', episodes: ['1', '2', '3'], dir: base })
    sessions[0].finish()
    await flush()
    // app closes here (episode 2 downloading, 3 queued) and starts again
    const after = createDownloads({ file: path.join(base, 'downloads.json'), aniCli: fakeAniCli() })
    expect(after.queueItems().map((i) => [i.episode, i.status])).toEqual([['2', 'paused'], ['3', 'paused']])
    after.resume(after.queueItems()[0].id)
    expect(after.queueItems()[0].status).toBe('downloading')
  })
  it('reports not-found when the stored title is no longer in the search results', async () => {
    dl.enqueue({ title: 'Gone', aniCliTitle: 'Gone', episodes: ['1'], dir: base })
    expect(await sessions[0].opts.onMenu({ prompt: 'Select anime: ', lines: ['1 Other'] })).toBeNull()
    sessions[0].finish(false)
    await flush()
    expect(dl.queueItems()[0]).toMatchObject({ status: 'error', error: 'not-found' })
  })
  it('pauses (killing the session) and resumes', async () => {
    const [item] = dl.enqueue({ title: 'A', aniCliTitle: 'A', episodes: ['1'], dir: base })
    dl.pause(item.id)
    await flush()
    expect(sessions[0].kill).toHaveBeenCalled()
    expect(dl.queueItems()[0].status).toBe('paused')
    dl.resume(item.id)
    expect(aniCli.startSession).toHaveBeenCalledTimes(2)
    expect(dl.queueItems()[0].status).toBe('downloading')
  })
  it('cancel removes the item from the queue', async () => {
    const [item] = dl.enqueue({ title: 'A', aniCliTitle: 'A', episodes: ['1'], dir: base })
    dl.cancel(item.id)
    await flush()
    expect(dl.queueItems()).toEqual([])
  })
  it('marks errors and continues with the next item', async () => {
    dl.enqueue({ title: 'A', aniCliTitle: 'A', episodes: ['1', '2'], dir: base })
    sessions[0].finish(false)
    await flush()
    expect(dl.queueItems()[0]).toMatchObject({ status: 'error', error: 'unknown' })
    expect(aniCli.startSession).toHaveBeenCalledTimes(2)
  })
  it('reports file-not-found when ani-cli succeeded without ever playing', async () => {
    dl.enqueue({ title: 'A', aniCliTitle: 'A', episodes: ['1'], dir: base })
    sessions[0].finish(true, false)
    await flush()
    expect(dl.queueItems()[0]).toMatchObject({ status: 'error', error: 'file-not-found' })
  })
  it('persists downloaded entries, flags missing files and deletes on request', async () => {
    dl.enqueue({ title: 'A', aniCliTitle: 'A', episodes: ['1'], dir: base })
    sessions[0].finish()
    await flush()
    const again = createDownloads({ file: path.join(base, 'downloads.json'), aniCli })
    const [entry] = again.listDownloaded()
    expect(again.getDownloaded(entry.id).path).toBe(entry.path)
    fs.rmSync(entry.path)
    expect(again.listDownloaded()[0].missing).toBe(true)
    expect(again.removeDownloaded(entry.id, { deleteFile: true })).toBe(true)
    expect(again.listDownloaded()).toEqual([])
  })
})

describe('downloads episode lists', () => {
  it('remembers the episode list seen while downloading', async () => {
    const episodeLists = { set: vi.fn() }
    const d = createDownloads({ file: path.join(base, 'dl2.json'), aniCli, episodeLists, resolvePrefs: () => ({ quality: 'best', mode: 'sub' }), uuid: () => 'x1' })
    d.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['2'], dir: base })
    await flush()
    const s = sessions.at(-1)
    await s.opts.onMenu({ prompt: 'Select episode: ', lines: ['1', '2'] })
    expect(episodeLists.set).toHaveBeenCalledWith('Show', 'sub', ['1', '2'])
  })
})

describe('downloads onFinished', () => {
  const mk = (onFinished) => createDownloads({ file: path.join(base, 'fin.json'), aniCli, onChange: () => {}, uuid: () => 'f1', now: () => '2026-10-01T00:00:00Z', onFinished })
  it('fires once on done and on error', async () => {
    const onFinished = vi.fn()
    const d = mk(onFinished)
    d.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1', '2'], dir: base })
    sessions[0].finish(true); await flush()
    expect(onFinished).toHaveBeenCalledTimes(1)
    expect(onFinished).toHaveBeenLastCalledWith({ title: 'Show', episode: '1', status: 'done' })
    sessions[1].finish(false); await flush()
    expect(onFinished).toHaveBeenCalledTimes(2)
    expect(onFinished).toHaveBeenLastCalledWith({ title: 'Show', episode: '2', status: 'error' })
  })
  it('does not fire on cancel or pause', async () => {
    const onFinished = vi.fn()
    const d = mk(onFinished)
    d.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1', '2'], dir: base })
    const id1 = d.queueItems()[0].id
    d.pause(id1); await flush()
    const id2 = d.queueItems()[1].id
    d.cancel(id2); await flush()
    expect(onFinished).not.toHaveBeenCalled()
  })
  it('fires when the session cannot even start', () => {
    const onFinished = vi.fn()
    aniCli.startSession.mockImplementationOnce(() => { throw new Error('tools-missing') })
    const d = mk(onFinished)
    d.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1'], dir: base })
    expect(onFinished).toHaveBeenCalledWith({ title: 'Show', episode: '1', status: 'error' })
  })
  it('survives a throwing onFinished', async () => {
    const d = mk(() => { throw new Error('boom') })
    d.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1'], dir: base })
    sessions[0].finish(true); await flush()
    expect(d.queueItems()[0].status).toBe('done')
  })
})

describe('downloads waiting and timed retries', () => {
  const MIN = 60 * 1000
  const DAY = 24 * 60 * MIN
  let t, timers, onFinished, file, nextId
  const fakeSetTimeout = (fn, ms) => { const h = { fn, at: t + ms, cleared: false }; timers.push(h); return h }
  const fakeClearTimeout = (h) => { if (h) h.cleared = true }
  const advance = (ms) => {
    t += ms
    for (const h of [...timers].sort((a, b) => a.at - b.at)) {
      if (!h.cleared && !h.fired && h.at <= t) { h.fired = true; h.fn() }
    }
  }
  const live = () => timers.filter((h) => !h.cleared && !h.fired)
  const mk = (extra = {}) => createDownloads({
    file, aniCli, onChange: () => {}, onFinished, uuid: () => `w${++nextId}`, now: () => '2026-10-01T00:00:00Z',
    clock: () => t, setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout, ...extra,
  })
  const add = (d, opts = {}) => d.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1'], dir: base, auto: true, ...opts })
  const failWith = async (error) => { sessions.at(-1).fail(error); await flush() }
  let w
  beforeEach(() => {
    t = 1_000_000_000_000
    timers = []
    nextId = 0
    onFinished = vi.fn()
    file = path.join(base, 'wait.json')
    w = mk()
  })

  it('puts an auto item that hit a retryable error into waiting and starts the next one', async () => {
    add(w, { episodes: ['1', '2'] })
    await failWith('episode-not-released')
    expect(w.queueItems()[0]).toMatchObject({ status: 'waiting', auto: true, attempts: 1, firstTriedAt: t, retryAt: t + 30 * MIN })
    expect(w.queueItems()[1].status).toBe('downloading')
    expect(onFinished).not.toHaveBeenCalled()
  })
  it('re-queues when retryAt passes, then backs off to one hour', async () => {
    add(w)
    await failWith('no-sources')
    expect(aniCli.startSession).toHaveBeenCalledTimes(1)
    advance(30 * MIN)
    expect(aniCli.startSession).toHaveBeenCalledTimes(2)
    expect(w.queueItems()[0].status).toBe('downloading')
    await failWith('no-sources')
    expect(w.queueItems()[0]).toMatchObject({ status: 'waiting', attempts: 2, retryAt: t + 60 * MIN })
    expect(onFinished).not.toHaveBeenCalled()
  })
  it('does not wake up before retryAt', async () => {
    add(w)
    await failWith('blocked')
    advance(29 * MIN)
    expect(w.queueItems()[0].status).toBe('waiting')
    expect(aniCli.startSession).toHaveBeenCalledTimes(1)
  })
  it('gives up as error after three days and notifies once', async () => {
    add(w)
    await failWith('unknown')
    const first = w.queueItems()[0].firstTriedAt
    t = first + 3 * DAY
    w.resume(w.queueItems()[0].id)
    await failWith('episode-not-released')
    expect(w.queueItems()[0]).toMatchObject({ status: 'error', error: 'episode-not-released' })
    expect(onFinished).toHaveBeenCalledTimes(1)
    expect(onFinished).toHaveBeenCalledWith({ title: 'Show', episode: '1', status: 'error' })
  })
  it('does not retry when the anime is not found or the error is permanent', async () => {
    add(w, { episodes: ['1', '2'] })
    expect(await sessions[0].opts.onMenu({ prompt: 'Select anime: ', lines: ['1 Other'] })).toBeNull()
    await failWith('unknown')
    expect(w.queueItems()[0]).toMatchObject({ status: 'error', error: 'not-found' })
    await failWith('tools-missing')
    expect(w.queueItems()[1]).toMatchObject({ status: 'error', error: 'tools-missing' })
    expect(onFinished).toHaveBeenCalledTimes(2)
  })
  it('keeps manual items on the old behaviour', async () => {
    add(w, { auto: false })
    await failWith('unknown')
    expect(w.queueItems()[0]).toMatchObject({ status: 'error', error: 'unknown' })
    expect(w.queueItems()[0].auto).toBeUndefined()
    expect(onFinished).toHaveBeenCalledTimes(1)
  })
  it('keeps a waiting item across a restart and re-queues a past retryAt on its own', async () => {
    add(w)
    await failWith('unknown')
    t += 40 * MIN // app was closed past retryAt
    w.dispose() // the old process is gone
    const again = mk()
    expect(again.queueItems()[0]).toMatchObject({ status: 'waiting', retryAt: expect.any(Number) })
    expect(aniCli.startSession).toHaveBeenCalledTimes(1)
    advance(0)
    expect(again.queueItems()[0].status).toBe('downloading')
    expect(aniCli.startSession).toHaveBeenCalledTimes(2)
  })
  it('keeps a future retryAt waiting after a restart until the timer fires', async () => {
    add(w)
    await failWith('unknown')
    advance(10 * MIN)
    w.dispose()
    const again = mk()
    advance(0)
    expect(again.queueItems()[0].status).toBe('waiting')
    advance(20 * MIN)
    expect(again.queueItems()[0].status).toBe('downloading')
  })
  it('resume turns waiting into queued and starts it', async () => {
    add(w)
    await failWith('unknown')
    w.resume(w.queueItems()[0].id)
    expect(w.queueItems()[0].status).toBe('downloading')
    expect(aniCli.startSession).toHaveBeenCalledTimes(2)
  })
  it('retryFailed leaves waiting items alone', async () => {
    add(w, { episodes: ['1', '2'] })
    await failWith('unknown')
    sessions.at(-1).fail('tools-missing')
    await flush()
    w.retryFailed()
    expect(w.queueItems().map((i) => i.status)).toEqual(['waiting', 'downloading'])
  })
  it('cancel removes a waiting item and its timer never revives it', async () => {
    add(w)
    await failWith('unknown')
    w.cancel(w.queueItems()[0].id)
    expect(w.queueItems()).toEqual([])
    advance(DAY)
    expect(aniCli.startSession).toHaveBeenCalledTimes(1)
  })
  it('dispose stops the retry timer', async () => {
    add(w)
    await failWith('unknown')
    w.dispose()
    expect(live()).toEqual([])
    advance(DAY)
    expect(w.queueItems()[0].status).toBe('waiting')
    expect(aniCli.startSession).toHaveBeenCalledTimes(1)
  })
  it('enqueueing an episode that is already waiting changes nothing', async () => {
    add(w)
    await failWith('unknown')
    const before = w.queueItems()
    add(w)
    expect(w.queueItems()).toEqual(before)
    expect(aniCli.startSession).toHaveBeenCalledTimes(1)
  })
  it('an auto item interrupted by quitting comes back waiting for two minutes, a manual one paused', async () => {
    add(w, { episodes: ['1', '2'] })
    w.enqueue({ title: 'Other', aniCliTitle: 'Other', episodes: ['1'], dir: base })
    await failWith('unknown') // auto 1 waits with attempts 1
    const cycle = w.queueItems()[0]
    w.resume(cycle.id) // auto 1 is queued again behind auto 2, which is downloading; Other is queued
    expect(w.queueItems().map((i) => i.status)).toEqual(['queued', 'downloading', 'queued'])
    w.dispose()
    const again = mk()
    expect(again.queueItems()).toEqual([
      expect.objectContaining({ episode: '1', auto: true, status: 'waiting', retryAt: t + 2 * MIN, attempts: 1, firstTriedAt: cycle.firstTriedAt }),
      expect.objectContaining({ episode: '2', auto: true, status: 'waiting', retryAt: t + 2 * MIN }),
      expect.objectContaining({ title: 'Other', status: 'paused' }),
    ])
    expect(again.queueItems()[1].attempts).toBeUndefined()
    advance(2 * MIN - 1)
    expect(aniCli.startSession).toHaveBeenCalledTimes(2)
    advance(1)
    expect(aniCli.startSession).toHaveBeenCalledTimes(3)
    expect(again.queueItems().map((i) => i.status)).toEqual(['downloading', 'queued', 'paused'])
  })
  it('a session ending after dispose does not start the next item', async () => {
    add(w, { episodes: ['1', '2'] })
    w.dispose()
    sessions[0].end(true)
    await flush()
    expect(aniCli.startSession).toHaveBeenCalledTimes(1)
    expect(w.queueItems()[1].status).toBe('queued')
  })
  it('the user resuming a failed auto item starts a new full waiting cycle', async () => {
    add(w)
    await failWith('unknown')
    t += 3 * 24 * 60 * MIN
    advance(0)
    await failWith('unknown') // gave up
    expect(w.queueItems()[0]).toMatchObject({ status: 'error', attempts: 2 })
    w.resume(w.queueItems()[0].id)
    expect(w.queueItems()[0]).toMatchObject({ status: 'downloading', attempts: 0, firstTriedAt: null })
    await failWith('unknown')
    expect(w.queueItems()[0]).toMatchObject({ status: 'waiting', attempts: 1, firstTriedAt: t, retryAt: t + 30 * MIN })
  })
  it('retryFailed also starts a new full waiting cycle for a failed auto item', async () => {
    add(w)
    await failWith('unknown')
    t += 3 * 24 * 60 * MIN
    advance(0)
    await failWith('unknown')
    expect(w.queueItems()[0].status).toBe('error')
    w.retryFailed()
    expect(w.queueItems()[0]).toMatchObject({ status: 'downloading', attempts: 0, firstTriedAt: null })
    await failWith('unknown')
    expect(w.queueItems()[0]).toMatchObject({ status: 'waiting', attempts: 1, firstTriedAt: t })
  })
  it('resuming a waiting auto item keeps its waiting cycle', async () => {
    add(w)
    await failWith('unknown')
    const first = w.queueItems()[0].firstTriedAt
    t += 5 * MIN
    w.resume(w.queueItems()[0].id)
    await failWith('unknown')
    expect(w.queueItems()[0]).toMatchObject({ status: 'waiting', attempts: 2, firstTriedAt: first })
  })
  it('an auto enqueue leaves an episode the user paused alone; a manual one re-queues it', () => {
    add(w, { episodes: ['1', '2'] })
    const second = w.queueItems()[1]
    w.pause(second.id)
    add(w, { episodes: ['2'] })
    expect(w.queueItems()[1].status).toBe('paused')
    w.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['2'], dir: base })
    expect(w.queueItems()[1].status).toBe('queued')
  })
  it('rearm() re-arms the retry timer from the current state', async () => {
    add(w)
    await failWith('unknown')
    for (const h of live()) h.cleared = true // a timer lost while the computer slept
    t += 40 * MIN
    w.rearm()
    expect(live()).toHaveLength(1)
    advance(0)
    expect(w.queueItems()[0].status).toBe('downloading')
  })
  it('pausing or killing an active item never turns it into waiting', async () => {
    add(w)
    w.pause(w.queueItems()[0].id)
    await flush()
    expect(w.queueItems()[0].status).toBe('paused')
    w.resume(w.queueItems()[0].id)
    w.cancel(w.queueItems()[0].id)
    await flush()
    expect(w.queueItems()).toEqual([])
  })
})

describe('typographic title variants', () => {
  it('neither downloads nor queues the other variant again, and keeps stored titles', async () => {
    const dir = path.join(base, 'out')
    dl.enqueue({ title: 'Journey’s End', aniCliTitle: 'Journey’s End', episodes: [1], dir })
    expect(dl.enqueue({ title: "Journey's End", aniCliTitle: "Journey's End", episodes: [1], dir })).toHaveLength(1)
    expect(dl.queueItems()[0].aniCliTitle).toBe('Journey’s End')
    sessions[0].finish()
    await flush()
    expect(dl.enqueue({ title: "Journey's End", aniCliTitle: "Journey's End", episodes: [1], dir }).map((i) => i.status)).toEqual(['done'])
    expect(dl.listDownloaded().map((e) => e.title)).toEqual(['Journey’s End'])
  })
})

describe('downloads fetching through the proxy', () => {
  const add = (episodes = ['1', '2'], extra = {}) => dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes, dir: base, ...extra })
  it('answers 1 and fails the item when the file was cut; an auto item waits', async () => {
    add(['1'], { auto: true })
    const played = sessions[0].play()
    fetches[0].fail('incomplete')
    await expect(played).resolves.toBe(1)
    sessions[0].end(false)
    await flush()
    expect(dl.queueItems()[0]).toMatchObject({ status: 'waiting', error: 'incomplete' })
    expect(dl.listDownloaded()).toEqual([])
    dl.dispose()
  })
  it('keeps the fetch result even when ani-cli exits with an error', async () => {
    add(['1'])
    sessions[0].play()
    sessions[0].end(false)
    fetches[0].succeed()
    await flush()
    expect(dl.queueItems()[0].status).toBe('done')
  })
  it.each(['pause', 'cancel'])('%s during the fetch kills it and starts the next item', async (action) => {
    add()
    sessions[0].play()
    dl[action](dl.queueItems()[0].id)
    await flush()
    expect(fetches[0].kill).toHaveBeenCalled()
    expect(sessions[0].kill).toHaveBeenCalled()
    expect(aniCli.startSession).toHaveBeenCalledTimes(2)
    expect(dl.queueItems().at(-1).status).toBe('downloading')
  })
  it('never starts the fetcher for an item stopped before the link arrived', async () => {
    add(['1'])
    const id = dl.queueItems()[0].id
    sessions[0].kill.mockImplementation(() => {}) // ani-cli is still dying
    dl.pause(id)
    await expect(sessions[0].play()).resolves.toBe(1)
    dl.resume(id)
    await expect(sessions[0].play()).resolves.toBe(1)
    expect(fetcher.fetch).not.toHaveBeenCalled()
  })
  it('dispose kills the fetch and keeps the item to be restored', async () => {
    add()
    sessions[0].play()
    dl.dispose()
    await flush()
    expect(fetches[0].kill).toHaveBeenCalled()
    expect(sessions[0].kill).toHaveBeenCalled()
    expect(dl.queueItems().map((i) => i.status)).toEqual(['downloading', 'queued'])
    expect(createDownloads({ file: path.join(base, 'downloads.json'), aniCli: fakeAniCli() }).queueItems().map((i) => i.status)).toEqual(['paused', 'paused'])
  })
  it('protects registered files and never records one path twice', async () => {
    add(['1'])
    sessions[0].finish()
    await flush()
    const [entry] = dl.listDownloaded()
    dl.enqueue({ title: 'Other', aniCliTitle: 'Other', episodes: ['1'], dir: base })
    sessions[1].play()
    expect(fetches[1].opts.isProtected(entry.path)).toBe(true)
    expect(fetches[1].opts.isProtected(path.join(base, 'Show', 'else.mp4'))).toBe(false)
    fetches[1].opts.dir = path.dirname(entry.path)
    fetches[1].opts.info = { title: 'Show', episode: '1' }
    fetches[1].succeed()
    sessions[1].end(true)
    await flush()
    expect(dl.listDownloaded()).toHaveLength(1)
    expect(fs.existsSync(entry.path)).toBe(true)
  })
})

describe('downloads bookkeeping failures', () => {
  afterEach(() => vi.restoreAllMocks())
  const add = () => dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1', '2'], dir: base })
  const finishFirst = async () => {
    const played = sessions[0].play()
    fetches[0].succeed()
    await played
  }
  it.each([
    ['statSync', () => { const real = fs.statSync; vi.spyOn(fs, 'statSync').mockImplementation((p, o) => { if (String(p).endsWith('Episode 1.mp4')) throw new Error('EPERM'); return real(p, o) }) }],
    ['saving', () => { vi.spyOn(fs, 'writeFileSync').mockImplementation((p, ...rest) => { if (String(p).includes('downloads.json')) throw new Error('ENOSPC'); return realWrite(p, ...rest) }) }],
  ])('ends the item as an error when %s throws, keeps the file and goes on', async (_, breakIt) => {
    const onFinished = vi.fn()
    dl = createDownloads({ file: path.join(base, 'downloads.json'), aniCli, onFinished })
    add()
    await finishFirst()
    breakIt()
    sessions[0].end(true)
    await flush()
    expect(dl.queueItems().map((i) => [i.status, i.error])).toEqual([['error', 'unknown'], ['downloading', null]])
    expect(dl.listDownloaded()).toEqual([])
    expect(onFinished).toHaveBeenCalledWith({ title: 'Show', episode: '1', status: 'error' })
    expect(fs.existsSync(path.join(base, 'Show', 'Show Episode 1.mp4'))).toBe(true)
  })
})

describe('downloads cancelling what is not running', () => {
  const put = (name) => { const f = path.join(base, 'Show', name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); return f }
  it('removes the leftover .part of that episode only', () => {
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1', '2'], dir: base })
    dl.pause(dl.queueItems()[1].id)
    const part = put('Show Episode 2.part.mp4')
    const other = put('Show Episode 12.part.mp4')
    const done = put('Show Episode 2.mp4')
    dl.cancel(dl.queueItems()[1].id)
    expect([part, other, done].map((f) => fs.existsSync(f))).toEqual([false, true, true])
  })
  it('also works for an item restored after a restart', () => {
    dl.enqueue({ title: 'Show', aniCliTitle: 'Show', episodes: ['1'], dir: base })
    const part = put('Show Episode 1.part.mp4')
    const again = createDownloads({ file: path.join(base, 'downloads.json'), aniCli: fakeAniCli() })
    again.cancel(again.queueItems()[0].id)
    expect(fs.existsSync(part)).toBe(false)
  })
})
