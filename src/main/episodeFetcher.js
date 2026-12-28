import fs from 'node:fs'
import path from 'node:path'
import { run } from './run.js'

// ani-cli only finds the link; the episode is fetched here, through the local proxy, which waits out CDN
// rate limits. ffmpeg exits 0 on a cut file, so nothing counts as downloaded until it is proven complete.
const SLACK_SECONDS = 5
const BROKEN = /Error during demuxing|Failed to open segment/i
const HLS_INPUT = ['-allowed_extensions', 'ALL', '-extension_picky', '0'] // local proxy URLs have no extension
const BOTH_STREAMS = ['-map', '0:v:0', '-map', '0:a:0?']

const toSeconds = (m) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
const remove = (file) => { try { fs.rmSync(file, { force: true }) } catch (err) { console.warn('episodeFetcher: could not remove', file, err?.message) } }

export function createEpisodeFetcher({ streams, ffmpegPath, runImpl = run, fetchImpl = fetch }) {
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
        proc = runImpl(ffmpeg, ['-y', '-nostdin', ...(source.hls ? HLS_INPUT : []), '-i', reg.playlistUrl, ...(master ? BOTH_STREAMS : []), '-c', 'copy', part], {
          onLine: (line) => {
            const total = duration == null && /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(line)
            if (total) duration = toSeconds(total)
            const at = /time=\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(line)
            if (!at) return
            time = toSeconds(at)
            // 100 belongs to the renamed file
            if (duration) onPercent(Math.min(99, Math.floor((time / duration) * 100)))
          },
        })
        const r = await proc.done
        const complete = r.code === 0 && streams.stats(reg.id).failed === 0 && !BROKEN.test(r.stderr) && duration != null && time >= duration - SLACK_SECONDS
        if (ac.signal.aborted || !complete) return failure()
        let subtitle = null
        if (reg.subtitleUrl) {
          try {
            const res = await fetchImpl(reg.subtitleUrl, { signal: ac.signal })
            if (res.ok) subtitle = await res.text()
          } catch (err) { console.warn('episodeFetcher: subtitle failed', err?.message) }
        }
        if (ac.signal.aborted) return failure()
        fs.renameSync(part, target)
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
