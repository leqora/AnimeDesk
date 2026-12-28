import fs from 'node:fs'
import path from 'node:path'
import { run } from './run.js'
import { abortableSleep } from './streamServer.js'

// ani-cli only finds the link; the episode is fetched here, through the local proxy, which waits out CDN
// rate limits. ffmpeg exits 0 on a cut file, so nothing counts as downloaded until it is proven complete.
const SLACK_SECONDS = 5
// A segment that only failed to open may be fetched again; a skipped one is gone for good.
const SKIPPED = /failed too many times, skipping/i
const BROKEN = new RegExp(`Error during demuxing|${SKIPPED.source}`, 'i')
const IDLE_MS = 120_000 // well above the longest the proxy may keep ffmpeg waiting on a rate limit
const SUBTITLE_MS = 20_000
const SUBTITLE_TRIES = 3
const SUBTITLE_RETRY_MS = 2000
const LOCKED = ['EPERM', 'EBUSY', 'EACCES'] // e.g. a virus scanner still reading the new file
const RENAME_DELAYS = [200, 500, 1000, 2000]
const HLS_INPUT = ['-allowed_extensions', 'ALL', '-extension_picky', '0'] // local proxy URLs have no extension
const BOTH_STREAMS = ['-map', '0:v:0', '-map', '0:a:0?']

const toSeconds = (m) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
const remove = (file) => { try { fs.rmSync(file, { force: true }) } catch (err) { console.warn('episodeFetcher: could not remove', file, err?.message) } }

export function createEpisodeFetcher({ streams, ffmpegPath, runImpl = run, fetchImpl = fetch, sleep = abortableSleep }) {
  // What the playlist address holds: a direct file, or HLS whose #EXTINF sum says how long the episode is.
  async function probe(url, signal) {
    const res = await fetchImpl(url, { signal })
    if (!res.ok) throw new Error(`playlist ${res.status}`)
    if (!/mpegurl/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel()
      return { hls: false, duration: null }
    }
    let text = await res.text()
    const lines = text.split('\n')
    const level = lines.findIndex((l) => l.startsWith('#EXT-X-STREAM-INF:'))
    if (level >= 0) {
      const variant = lines.slice(level + 1).find((l) => l.trim() && !l.startsWith('#'))
      const inner = await fetchImpl(variant.trim(), { signal })
      if (!inner.ok) throw new Error(`variant ${inner.status}`)
      text = await inner.text()
    }
    const duration = [...text.matchAll(/^#EXTINF:\s*([\d.]+)/gm)].reduce((sum, m) => sum + Number(m[1]), 0)
    if (!(duration > 0)) throw new Error('playlist without a duration')
    return { hls: true, duration }
  }

  // ffmpeg would go on for hours through a source that rate-limits every segment, so it is killed as soon
  // as the result is certain to be rejected, or when nothing happens any more.
  async function runFfmpeg(ffmpeg, args, onLine, started) {
    let idle = null
    let time = null
    let proc = null
    const giveUp = () => { clearTimeout(idle); proc.kill() }
    const rearm = () => { clearTimeout(idle); idle = setTimeout(giveUp, IDLE_MS) }
    proc = runImpl(ffmpeg, args, {
      onLine: (line) => {
        const at = /time=\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(line)
        const now = at ? toSeconds(at) : null
        // ffmpeg repeats its status line also while it hangs: only an advancing one counts
        if (!/time=/.test(line) || (now != null && (time == null || now > time))) rearm()
        if (now != null) time = now
        onLine(line, now)
        if (SKIPPED.test(line)) giveUp()
      },
    })
    started(proc)
    rearm()
    try {
      return await proc.done
    } finally {
      clearTimeout(idle)
    }
  }

  async function subtitleText(url, signal) {
    for (let attempt = 1; attempt <= SUBTITLE_TRIES && !signal.aborted; attempt++) {
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(SUBTITLE_MS)]) })
        if (res.ok) return await res.text()
        console.warn('episodeFetcher: subtitle failed', res.status)
      } catch (err) { console.warn('episodeFetcher: subtitle failed', err?.message) }
      if (attempt < SUBTITLE_TRIES) await sleep(SUBTITLE_RETRY_MS, signal)
    }
    return null
  }

  async function renameWhenFree(from, to, signal) {
    for (let attempt = 0; !signal.aborted; attempt++) {
      try { return fs.renameSync(from, to) } catch (err) {
        if (!LOCKED.includes(err.code) || attempt >= RENAME_DELAYS.length) throw err
        await sleep(RENAME_DELAYS[attempt], signal)
      }
    }
  }

  // info: parsePlayerArgs of ani-cli's player call. isProtected: files that must not be overwritten.
  function fetchEpisode({ info, dir, onPercent = () => {}, isProtected = () => false }) {
    const ac = new AbortController()
    let proc = null
    const fail = (error) => ({ ok: false, error, path: null })
    const failure = () => fail(ac.signal.aborted ? 'cancelled' : 'incomplete')

    async function download() {
      const ffmpeg = ffmpegPath()
      if (!ffmpeg) return fail('tools-missing')
      const name = `${info.title} Episode ${info.episode}`.replace(/[<>:"/\\|?*]/g, '_')
      const target = path.join(dir, `${name}.mp4`)
      const part = path.join(dir, `${name}.part.mp4`)
      if (fs.existsSync(target) && isProtected(target)) return { ok: true, error: null, path: target }
      remove(part)
      const reg = streams.register({ url: info.url, referrer: info.referrer, origin: info.origin, subUrl: info.subUrl, audioUrl: info.audioUrl, patience: 'download' })
      try {
        const master = reg.playlistUrl.endsWith('/master')
        // a master holds no durations: the video playlist of the same registration does
        const source = await probe(reg.playlistUrl.replace(/\/master$/, '/playlist'), ac.signal)
        if (ac.signal.aborted) return failure()
        let duration = source.duration
        let time = 0
        const args = ['-y', '-nostdin', ...(source.hls ? HLS_INPUT : []), '-i', reg.playlistUrl, ...(master ? BOTH_STREAMS : []), '-c', 'copy', part]
        const r = await runFfmpeg(ffmpeg, args, (line, at) => {
          const total = duration == null && /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(line)
          if (total) duration = toSeconds(total)
          if (at == null) return
          time = at
          // 100 belongs to the renamed file
          if (duration) onPercent(Math.min(99, Math.floor((time / duration) * 100)))
        }, (p) => { proc = p })
        const complete = r.code === 0 && streams.stats(reg.id).failed === 0 && !BROKEN.test(r.stderr) && duration != null && time >= duration - SLACK_SECONDS
        if (ac.signal.aborted || !complete) return failure()
        const subtitle = reg.subtitleUrl ? await subtitleText(reg.subtitleUrl, ac.signal) : null
        if (ac.signal.aborted) return failure()
        await renameWhenFree(part, target, ac.signal)
        if (ac.signal.aborted) return failure()
        if (subtitle != null) {
          try { fs.writeFileSync(path.join(dir, `${name}.vtt`), subtitle) } catch (err) { console.warn('episodeFetcher: saving the subtitle failed', err?.message) }
        }
        return { ok: true, error: null, path: target }
      } finally {
        streams.unregister(reg.id)
        remove(part) // gone already after a successful rename
      }
    }

    const done = download().catch((err) => {
      if (!ac.signal.aborted) console.warn('episodeFetcher: download failed', err?.message)
      return failure()
    })
    return { done, kill: () => { ac.abort(); proc?.kill() } }
  }

  return { fetch: fetchEpisode }
}
