import http from 'node:http'
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { Readable, pipeline } from 'node:stream'
import { toVtt } from '../shared/subtitles.js'

export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const CORS = { 'Access-Control-Allow-Origin': '*' }
const VTT_HEAD = { ...CORS, 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'no-store' }
// Every subtitle reaches the player as WebVTT; formats it cannot show get 415 so the player can say so.
function sendSubtitle(req, res, status, text) {
  const { vtt } = toVtt(text)
  if (vtt == null) return res.writeHead(415, { ...CORS, 'Cache-Control': 'no-store' }).end()
  res.writeHead(status, VTT_HEAD)
  return req.method === 'HEAD' ? res.end() : res.end(vtt)
}
// Local subtitle files: UTF-16 by BOM, else UTF-8, else Windows-1250 (Serbian/Central European legacy .srt).
export function decodeSubtitleBytes(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf)
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf)
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf) } catch { return new TextDecoder('windows-1250').decode(buf) }
}
const SUB_SUFFIXES = ['.vtt', '.srt', '.en.vtt', '.en.srt', '.ass', '.en.ass']

// Every non-comment line and every URI="…" attribute becomes a local, allow-listed URL (toLocal returning null leaves the entry untouched).
export function rewritePlaylist(text, baseUrl, toLocal) {
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim()
    if (!t) return line
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (m, uri) => { const l = toLocal(new URL(uri, baseUrl).href); return l == null ? m : `URI="${l}"` })
    return toLocal(new URL(t, baseUrl).href) ?? line
  }).join('\n')
}

const audioRendition = (uri) => `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,AUTOSELECT=YES,URI="${uri}"`

// An upstream master keeps its own levels; every level without an audio group gets ours.
function addAudio(text, uri) {
  const lines = text.split('\n').map((l) => (l.startsWith('#EXT-X-STREAM-INF:') && !/[:,]AUDIO=/.test(l) ? `${l.trimEnd()},AUDIO="a"` : l))
  lines.splice(lines.findIndex((l) => l.includes('#EXTM3U')) + 1, 0, audioRendition(uri))
  return lines.join('\n')
}

// The frame preview only draws video, so it is never told about audio renditions.
function dropAudio(text) {
  return text.split(/\r?\n/)
    .filter((l) => !(l.startsWith('#EXT-X-MEDIA:') && /[:,]TYPE=AUDIO(,|$)/.test(l)))
    .map((l) => (l.startsWith('#EXT-X-STREAM-INF:') ? l.replace(/AUDIO="[^"]*",?/, '').replace(/,\s*$/, '') : l))
    .join('\n')
}

// Retry-After is either seconds or an HTTP date; anything else counts as absent.
function retryAfterSeconds(header) {
  if (/^\s*\d+\s*$/.test(header ?? '')) return Number(header)
  const at = /^\s*(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(header ?? '') ? Date.parse(/GMT/i.test(header) ? header : `${header} GMT`) : NaN
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000))
}

// How long to wait after a 429 before attempt number `tried + 1`.
function retryDelay(download, tried, header) {
  const asked = retryAfterSeconds(header)
  if (!download) return Math.min(asked ?? 1, 5) * 1000
  return Math.min(Math.max(DOWNLOAD_WAITS[tried - 1], asked ?? 0), 15) * 1000
}
const DOWNLOAD_WAITS = [1, 2, 4, 8, 15] // seconds

export function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

const SNIFF_BYTES = 1024
const BOM = '\xEF\xBB\xBF'

// true / false, or null while the bytes so far could still be the start of a playlist.
function playlistStart(buf) {
  const head = buf.toString('latin1', 0, SNIFF_BYTES)
  if (head.length < BOM.length && BOM.startsWith(head)) return null
  const rest = head.replace(/^(?:\xEF\xBB\xBF)?[ \t\r\n]*/, '')
  if (rest.length >= 7) return rest.startsWith('#EXTM3U')
  return buf.length < SNIFF_BYTES && '#EXTM3U'.startsWith(rest) ? null : false
}

// Reads just enough of a body to tell a playlist from anything else. A playlist comes back as text;
// otherwise `body` replays the bytes already read and streams on.
async function sniffBody(source) {
  const reader = source.getReader()
  const chunks = []
  let head = Buffer.alloc(0)
  let verdict = null
  let done = false
  while (verdict === null && !done) {
    const r = await reader.read()
    done = r.done
    if (r.value) { chunks.push(r.value); head = Buffer.concat([head, r.value]); verdict = playlistStart(head) }
  }
  if (verdict) {
    for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value)
    return { text: new TextDecoder().decode(Buffer.concat(chunks)) }
  }
  const body = new ReadableStream({
    start: (c) => { for (const chunk of chunks) c.enqueue(chunk) },
    pull: async (c) => { const r = await reader.read(); if (r.done) c.close(); else c.enqueue(r.value) },
    cancel: (reason) => reader.cancel(reason),
  })
  return { text: null, body }
}

// pipeline destroys the read stream on client abort and swallows read errors (no fd leak, no uncaught 'error').
function sendFile(res, file, range) {
  pipeline(fs.createReadStream(file, range), res, () => {})
}

const looksLikePlaylist = (type, url) => /mpegurl/i.test(type) || /\.m3u8(\?|$)/i.test(url)

export function createStreamServer({ fetchImpl = fetch, userAgent = DEFAULT_USER_AGENT, headerTimeoutMs = 20000, sleep = abortableSleep } = {}) {
  const token = crypto.randomBytes(16).toString('hex')
  const playbacks = new Map()
  let server = null
  let port = 0
  const base = (id) => `http://127.0.0.1:${port}/s/${token}/${id}`

  function allow(pb, id, url, route = 'r') {
    if (!/^https?:\/\//i.test(url)) return null
    let n = pb.index.get(url)
    if (n == null) { n = pb.urls.push(url) - 1; pb.index.set(url, n) }
    return `${base(id)}/${route}/${n}`
  }

  // ani-cli downloads soft subs next to the video ("<same name>.vtt"); a hand-added .srt works too (the in-app player gets /sub).
  function siblingSubtitle(filePath) {
    const { dir, name } = path.parse(filePath)
    for (const suffix of SUB_SUFFIXES) {
      const f = path.join(dir, name + suffix)
      try { if (fs.statSync(f).isFile()) return f } catch { /* not there */ }
    }
    return null
  }

  function registerFile(filePath) {
    const id = crypto.randomUUID()
    const subFile = siblingSubtitle(filePath)
    playbacks.set(id, { file: filePath, subFile, urls: [], index: new Map() })
    return { id, fileUrl: `${base(id)}/file`, subtitleUrl: subFile ? `${base(id)}/sub` : null }
  }

  function serveSubFile(req, res, file) {
    fs.readFile(file, (err, buf) => {
      if (err) return res.writeHead(404, CORS).end()
      return sendSubtitle(req, res, 200, decodeSubtitleBytes(buf))
    })
  }

  function serveFile(req, res, file) {
    let size
    try { size = fs.statSync(file).size } catch { return res.writeHead(404, CORS).end() }
    const head = { ...CORS, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' }
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    if (!m) {
      res.writeHead(200, { ...head, 'Content-Length': size })
      return req.method === 'HEAD' ? res.end() : sendFile(res, file)
    }
    const start = Number(m[1])
    const end = Math.min(m[2] ? Number(m[2]) : size - 1, size - 1)
    if (start >= size || start > end) return res.writeHead(416, { ...CORS, 'Content-Range': `bytes */${size}` }).end()
    res.writeHead(206, { ...head, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}` })
    return req.method === 'HEAD' ? res.end() : sendFile(res, file, { start, end })
  }

  // patience: how long segments wait out a CDN rate limit ('player' gives up fast, 'download' insists).
  function register({ url, referrer = null, origin = null, subUrl = null, audioUrl = null, patience = 'player' }) {
    const id = crypto.randomUUID()
    const fromReferrer = referrer ? new URL(referrer).origin : null
    const audio = /^https?:\/\//i.test(audioUrl ?? '') ? audioUrl : null
    playbacks.set(id, { playlist: url, sub: subUrl, audio, patience, referrer, origin: origin ?? fromReferrer, failures: new Map(), urls: [], index: new Map() })
    return { id, playlistUrl: `${base(id)}/${audio ? 'master' : 'playlist'}`, previewUrl: `${base(id)}/preview`, subtitleUrl: subUrl ? `${base(id)}/sub` : null }
  }

  // Deadline for the response headers only: a long segment body may keep streaming past it.
  async function fetchUpstream(url, headers, parent) {
    const ac = new AbortController()
    parent.addEventListener('abort', () => ac.abort(), { once: true })
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; ac.abort() }, headerTimeoutMs)
    try {
      return { up: await fetchImpl(url, { headers, signal: ac.signal }) }
    } catch {
      return { error: timedOut ? 'timeout' : 'network' }
    } finally {
      clearTimeout(timer)
    }
  }

  async function proxy(req, res, pb, id, url, kind) {
    const ac = new AbortController()
    res.on('close', () => ac.abort())
    const headers = { 'User-Agent': userAgent, 'Accept-Encoding': 'identity' }
    if (pb.referrer) headers.Referer = pb.referrer
    if (pb.origin) headers.Origin = pb.origin
    if (req.headers.range) headers.Range = req.headers.range
    // Segments get one more try (CDN hiccups); playlists and subtitles are re-requested by hls.js itself.
    // Rate limits are waited out for what playback needs: the frame preview must not add to them.
    const waitsOutLimits = kind === 'r' || kind === 'playlist' || kind === 'master'
    const entry = kind === 'playlist' || kind === 'master' || kind === 'preview'
    const download = pb.patience === 'download'
    const maxLimited = !waitsOutLimits ? 1 : download ? DOWNLOAD_WAITS.length + 1 : 2
    // A failure stays open until the same URL is served to its end. A body that broke off is only made good
    // by an answer from the same range start: the client may already hold the bytes before a later one.
    const from = Number(/^bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0)
    const countFailure = (brokeOff = false) => {
      if (!waitsOutLimits) return
      const open = pb.failures.get(url) ?? { whole: false, brokenFrom: new Set() }
      if (brokeOff) open.brokenFrom.add(from)
      else open.whole = true
      pb.failures.set(url, open)
    }
    const served = () => {
      const open = pb.failures.get(url)
      if (!open || !waitsOutLimits) return
      open.whole = false
      open.brokenFrom.delete(from)
      if (!open.brokenFrom.size) pb.failures.delete(url)
    }
    // 'finish' fires only when the whole answer went out, never for one that was destroyed
    const trackSuccess = (status) => { if (status < 400 && req.method !== 'HEAD') res.once('finish', served) }
    const drop = async (r) => { try { await r.body?.cancel() } catch { /* already closed */ } }
    let errorsLeft = kind === 'r' ? 2 : 1
    let limited = 0
    let up = null
    let failure = 'network'
    while (!ac.signal.aborted) {
      const r = await fetchUpstream(url, headers, ac.signal)
      if (r.up?.status === 429 && ++limited < maxLimited) {
        await drop(r.up)
        await sleep(retryDelay(download, limited, r.up.headers.get('retry-after')), ac.signal)
        continue
      }
      if (!r.up) failure = r.error
      if (--errorsLeft <= 0 || (r.up && r.up.status < 500)) { up = r.up ?? null; break }
      if (r.up) await drop(r.up)
    }
    // the client is gone: there is nobody to answer
    if (ac.signal.aborted) return
    if (!up) {
      countFailure()
      if (!res.headersSent) res.writeHead(failure === 'timeout' ? 504 : 502, CORS).end()
      return
    }
    const type = up.headers.get('content-type') ?? ''
    try {
      if (kind === 'sub') {
        // an error page from the source is not "unsupported format": pass its status through
        if (up.status >= 400) { await drop(up); return res.writeHead(up.status, CORS).end() }
        return sendSubtitle(req, res, up.status, await up.text())
      }
      if (up.status >= 400) countFailure()
      // hls.js never retries a 4xx, but it does retry a 503
      if (waitsOutLimits && up.status === 429) { await drop(up); return res.writeHead(503, CORS).end() }
      // some CDNs label playlists video/x-mpegurl; any other video/* answer is media and stays binary
      const video = /^video\//i.test(type) && !/mpegurl/i.test(type)
      let body = up.body
      let text = null
      if (!(entry && video) && looksLikePlaylist(type, url)) text = await up.text()
      // neither type nor URL says playlist: the first bytes do (only an answer from the start of the file can)
      else if (!video && body && req.method !== 'HEAD' && (up.status === 200 || /^bytes 0-/.test(up.headers.get('content-range') ?? ''))) {
        ({ text, body } = await sniffBody(body))
      }
      if (text != null) {
        if (text.trimStart().startsWith('#EXTM3U')) {
          const body = playlistBody(pb, id, kind, text, up.url || url)
          // ffmpeg (downloads) calls a chunked playlist an I/O error once the episode ends, so state the length
          trackSuccess(up.status)
          return res.writeHead(up.status, { ...CORS, 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' })
            .end(body)
        }
        trackSuccess(up.status)
        return res.writeHead(up.status, { ...CORS, 'Content-Type': type || 'application/octet-stream' }).end(text)
      }
      const out = { ...CORS, 'Content-Type': type || 'application/octet-stream' }
      for (const h of ['content-length', 'content-range', 'accept-ranges']) { const v = up.headers.get(h); if (v) out[h] = v }
      res.writeHead(up.status, out)
      if (req.method === 'HEAD' || !body) return res.end()
      trackSuccess(up.status)
      // a body that breaks off is a failed segment too, unless it was our own client that left
      Readable.fromWeb(body).on('error', () => { if (!ac.signal.aborted && up.status < 400) countFailure(true); res.destroy() }).pipe(res)
    } catch {
      if (ac.signal.aborted) return res.destroy() // our own client left: not a failure
      if (!res.headersSent) { countFailure(); res.writeHead(502, CORS).end() }
      else res.destroy()
    }
  }

  function playlistBody(pb, id, kind, text, baseUrl) {
    const preview = kind === 'preview' || kind === 'p'
    const rewrite = () => rewritePlaylist(preview ? dropAudio(text) : text, baseUrl, (u) => allow(pb, id, u, preview ? 'p' : 'r'))
    if (kind !== 'master') return rewrite()
    const audio = () => allow(pb, id, pb.audio)
    if (text.includes('#EXT-X-STREAM-INF:')) return addAudio(rewrite(), audio())
    // a plain media playlist: wrap it in a master that pairs it with the audio one
    return ['#EXTM3U', audioRendition(audio()), '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="a"', `${base(id)}/playlist`].join('\n')
  }

  function tokenOk(given) {
    const a = Buffer.from(given)
    const b = Buffer.from(token)
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  }

  function handle(req, res) {
    const m = /^\/s\/([0-9a-f]{32})\/([0-9a-f-]{36})\/(playlist|master|preview|sub|file|([rp])\/(\d+))$/.exec(new URL(req.url, 'http://local').pathname)
    if (!m) return res.writeHead(404, CORS).end()
    if (!tokenOk(m[1])) return res.writeHead(403, CORS).end()
    if (req.method === 'OPTIONS') return res.writeHead(204, { ...CORS, 'Access-Control-Allow-Headers': 'Range' }).end()
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405, CORS).end()
    const pb = playbacks.get(m[2])
    if (!pb) return res.writeHead(404, CORS).end()
    if (pb.file) {
      if (m[3] === 'file') return serveFile(req, res, pb.file)
      if (m[3] === 'sub' && pb.subFile) return serveSubFile(req, res, pb.subFile)
      return res.writeHead(404, CORS).end()
    }
    if (m[3] === 'file') return res.writeHead(404, CORS).end()
    if (m[3] === 'playlist') return proxy(req, res, pb, m[2], pb.playlist, 'playlist')
    if (m[3] === 'sub') return pb.sub ? proxy(req, res, pb, m[2], pb.sub, 'sub') : res.writeHead(404, CORS).end()
    if (m[3] === 'master') return pb.audio ? proxy(req, res, pb, m[2], pb.playlist, 'master') : res.writeHead(404, CORS).end()
    if (m[3] === 'preview') return proxy(req, res, pb, m[2], pb.playlist, 'preview')
    const url = pb.urls[Number(m[5])]
    return url ? proxy(req, res, pb, m[2], url, m[4]) : res.writeHead(404, CORS).end()
  }

  return {
    start: () => new Promise((resolve, reject) => {
      server = http.createServer(handle)
      server.on('error', reject)
      server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve({ port }) })
    }),
    stop: () => new Promise((resolve) => { if (!server) return resolve(); server.closeAllConnections?.(); server.close(() => resolve()) }),
    register,
    registerFile,
    stats: (id) => ({ failed: playbacks.get(id)?.failures?.size ?? 0 }),
    unregister: (id) => { playbacks.delete(id) },
  }
}
