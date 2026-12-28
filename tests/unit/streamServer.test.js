import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStreamServer, rewritePlaylist, abortableSleep, DEFAULT_USER_AGENT, decodeSubtitleBytes } from '../../src/main/streamServer.js'

let upstream, upBase, seen, streams
const routes = {}
beforeEach(async () => {
  for (const k of Object.keys(routes)) delete routes[k]
  seen = []
  upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers })
    const r = routes[req.url.split('?')[0]]
    if (!r) return res.writeHead(404).end()
    r(req, res)
  })
  await new Promise((ok) => upstream.listen(0, '127.0.0.1', ok))
  upBase = `http://127.0.0.1:${upstream.address().port}`
  streams = createStreamServer({})
  await streams.start()
})
afterEach(async () => { await streams.stop(); await new Promise((ok) => upstream.close(ok)) })

const media = () => `#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:10,\n${upBase}/seg/0.ts.jpg\n#EXTINF:10,\nseg/1.ts.jpg\n#EXT-X-ENDLIST\n`

describe('rewritePlaylist', () => {
  it('rewrites URI lines and URI attributes against the playlist url', () => {
    const out = rewritePlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:5,\na/1.ts\n\nhttps://x.example/2.ts\n', 'https://h.example/p/index.m3u8', (u) => `L(${u})`)
    expect(out).toBe('#EXTM3U\n#EXT-X-MAP:URI="L(https://h.example/p/init.mp4)"\n#EXTINF:5,\nL(https://h.example/p/a/1.ts)\n\nL(https://x.example/2.ts)\n')
  })
})

describe('streamServer', () => {
  it('proxies the playlist with the site headers and allow-lists its entries', async () => {
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(media())
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/x/', subUrl: null })
    expect(reg.subtitleUrl).toBeNull()
    const res = await fetch(reg.playlistUrl)
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    const text = await res.text()
    const local = text.split('\n').filter((l) => l.startsWith('http://127.0.0.1'))
    expect(local).toHaveLength(2)
    expect(text).toMatch(/URI="http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{32}\/[^/]+\/r\/\d+"/)
    expect(seen[0].headers.referer).toBe('https://ref.example/x/')
    expect(seen[0].headers.origin).toBe('https://ref.example')
    expect(seen[0].headers['user-agent']).toBe(DEFAULT_USER_AGENT)
  })
  it('streams allow-listed segments with Range and refuses everything else', async () => {
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(media())
    routes['/p/seg/1.ts.jpg'] = (req, res) => res.writeHead(206, { 'Content-Type': 'image/jpeg', 'Content-Range': 'bytes 0-3/10', 'Content-Length': '4', 'Accept-Ranges': 'bytes' }).end(Buffer.from([0x47, 1, 2, 3]))
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', subUrl: null })
    const text = await (await fetch(reg.playlistUrl)).text()
    const segUrl = text.split('\n').filter((l) => l.startsWith('http://127.0.0.1')).at(-1)
    const seg = await fetch(segUrl, { headers: { Range: 'bytes=0-3' } })
    expect(seg.status).toBe(206)
    expect(seg.headers.get('content-range')).toBe('bytes 0-3/10')
    expect([...new Uint8Array(await seg.arrayBuffer())]).toEqual([0x47, 1, 2, 3])
    expect(seen.at(-1).headers.range).toBe('bytes=0-3')
    expect(seen.at(-1).headers.origin).toBe('https://ref.example')
    const base = reg.playlistUrl.replace(/\/playlist$/, '')
    expect((await fetch(`${base}/r/99`)).status).toBe(404)
    expect((await fetch(reg.playlistUrl.replace(/\/s\/[0-9a-f]{32}\//, `/s/${'0'.repeat(32)}/`))).status).toBe(403)
    expect((await fetch(reg.playlistUrl, { method: 'POST' })).status).toBe(405)
    expect((await fetch(reg.playlistUrl, { method: 'OPTIONS' })).status).toBe(204)
    streams.unregister(reg.id)
    expect((await fetch(segUrl)).status).toBe(404)
  })
  it('rewrites nested variant playlists and serves subtitles as vtt', async () => {
    routes['/master.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/x-mpegURL' }).end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080\nv/1080.m3u8\n')
    routes['/v/1080.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'text/plain' }).end('#EXTM3U\n#EXTINF:4,\n0.ts\n')
    routes['/subs/a.vtt'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('WEBVTT\n')
    const reg = streams.register({ url: `${upBase}/master.m3u8`, referrer: 'https://ref.example/', subUrl: `${upBase}/subs/a.vtt` })
    const variant = (await (await fetch(reg.playlistUrl)).text()).split('\n').find((l) => l.startsWith('http://127.0.0.1'))
    const inner = await (await fetch(variant)).text()
    expect(inner).toMatch(/^#EXTM3U\n#EXTINF:4,\nhttp:\/\/127\.0\.0\.1/)
    const sub = await fetch(reg.subtitleUrl)
    expect(sub.headers.get('content-type')).toBe('text/vtt; charset=utf-8')
    expect(await sub.text()).toBe('WEBVTT\n')
  })
  it('converts SRT subtitles from the source to VTT', async () => {
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(media())
    routes['/subs/a.srt'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/x-subrip' }).end('1\r\n00:00:01,000 --> 00:00:02,000\r\nHi\r\n')
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', subUrl: `${upBase}/subs/a.srt` })
    const sub = await fetch(reg.subtitleUrl)
    expect(sub.status).toBe(200)
    expect(sub.headers.get('content-type')).toBe('text/vtt; charset=utf-8')
    expect(await sub.text()).toBe('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nHi\n')
  })
  it('converts ASS subtitles from the source to VTT', async () => {
    routes['/subs/talk.ass'] = (req, res) => res.writeHead(200).end('[Script Info]\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hi, there\n')
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', subUrl: `${upBase}/subs/talk.ass` })
    const sub = await fetch(reg.subtitleUrl)
    expect(sub.status).toBe(200)
    expect(sub.headers.get('content-type')).toBe('text/vtt; charset=utf-8')
    expect(await sub.text()).toBe('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi, there\n')
  })
  it('answers 415 for subtitles with nothing to show, also to HEAD', async () => {
    routes['/subs/a.ass'] = (req, res) => res.writeHead(200).end('[Script Info]\nTitle: x\n')
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', subUrl: `${upBase}/subs/a.ass` })
    const get = await fetch(reg.subtitleUrl)
    expect(get.status).toBe(415)
    expect(get.headers.get('access-control-allow-origin')).toBe('*')
    expect((await fetch(reg.subtitleUrl, { method: 'HEAD' })).status).toBe(415)
  })
  it('passes upstream subtitle errors through', async () => {
    routes['/subs/gone.vtt'] = (req, res) => res.writeHead(404, { 'Content-Type': 'text/html' }).end('<html>not found</html>')
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', subUrl: `${upBase}/subs/gone.vtt` })
    expect((await fetch(reg.subtitleUrl)).status).toBe(404)
  })
  it('answers HEAD for a good subtitle without a body', async () => {
    routes['/subs/a.vtt'] = (req, res) => res.writeHead(200).end('WEBVTT\n')
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', subUrl: `${upBase}/subs/a.vtt` })
    const head = await fetch(reg.subtitleUrl, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-type')).toBe('text/vtt; charset=utf-8')
    expect(await head.text()).toBe('')
  })
  it('answers 502 when the site is unreachable', async () => {
    const reg = streams.register({ url: 'http://127.0.0.1:1/nothing.m3u8', referrer: 'https://ref.example/', subUrl: null })
    expect((await fetch(reg.playlistUrl)).status).toBe(502)
  })
  it('aborts the upstream request when the player goes away mid-segment', async () => {
    let upstreamClosed = false
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXTINF:10,\nslow.ts\n')
    routes['/p/slow.ts'] = (req, res) => { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); res.write(Buffer.alloc(1024)); req.on('close', () => { upstreamClosed = true }) }
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', subUrl: null })
    const segUrl = (await (await fetch(reg.playlistUrl)).text()).split('\n').find((l) => l.startsWith('http://127.0.0.1'))
    const ac = new AbortController()
    const res = await fetch(segUrl, { signal: ac.signal })
    const reader = res.body.getReader()
    await reader.read()
    ac.abort()
    await new Promise((r) => setTimeout(r, 200))
    expect(upstreamClosed).toBe(true)
    expect((await fetch(reg.playlistUrl)).status).toBe(200)
  })
  it('serves a registered local file with byte ranges', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-ss-')), 'Show Episode 1.mp4')
    fs.writeFileSync(file, Buffer.from('0123456789'))
    const { id, fileUrl } = streams.registerFile(file)
    const full = await fetch(fileUrl)
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('video/mp4')
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(await full.text()).toBe('0123456789')
    const part = await fetch(fileUrl, { headers: { Range: 'bytes=2-5' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(await part.text()).toBe('2345')
    const tail = await fetch(fileUrl, { headers: { Range: 'bytes=7-' } })
    expect(tail.status).toBe(206)
    expect(tail.headers.get('content-range')).toBe('bytes 7-9/10')
    expect(await tail.text()).toBe('789')
    expect((await fetch(fileUrl, { headers: { Range: 'bytes=20-' } })).status).toBe(416)
    fs.rmSync(file)
    expect((await fetch(fileUrl)).status).toBe(404)
    streams.unregister(id)
  })
  it('serves the sibling .vtt of a local file as its subtitles', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-ss-'))
    const file = path.join(dir, 'Show Episode 1.mp4')
    fs.writeFileSync(file, Buffer.from('0123456789'))
    fs.writeFileSync(path.join(dir, 'Show Episode 1.vtt'), 'WEBVTT\n\n00:00.000 --> 00:01.000\nČao\n')
    const reg = streams.registerFile(file)
    expect(reg.subtitleUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{32}\/[0-9a-f-]{36}\/sub$/)
    const sub = await fetch(reg.subtitleUrl)
    expect(sub.status).toBe(200)
    expect(sub.headers.get('content-type')).toBe('text/vtt; charset=utf-8')
    expect(sub.headers.get('access-control-allow-origin')).toBe('*')
    expect(await sub.text()).toContain('Čao')
    expect((await fetch(reg.subtitleUrl.replace(/\/s\/[0-9a-f]{32}\//, `/s/${'0'.repeat(32)}/`))).status).toBe(403)
    expect((await fetch(reg.subtitleUrl, { method: 'POST' })).status).toBe(405)
    streams.unregister(reg.id)
    expect((await fetch(reg.subtitleUrl)).status).toBe(404)
  })
  it('has no subtitles for a local file without a sibling .vtt', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-ss-')), 'Show Episode 2.mp4')
    fs.writeFileSync(file, Buffer.from('0123456789'))
    const reg = streams.registerFile(file)
    expect(reg.subtitleUrl).toBeNull()
    expect((await fetch(reg.fileUrl.replace(/file$/, 'sub'))).status).toBe(404)
    streams.unregister(reg.id)
  })
  it('finds a sibling .srt of a local file and converts it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-srt-'))
    const video = path.join(dir, 'Show Episode 1.mp4')
    fs.writeFileSync(video, 'x')
    fs.writeFileSync(path.join(dir, 'Show Episode 1.srt'), '1\n00:00:01,000 --> 00:00:02,000\nĆao\n')
    const reg = streams.registerFile(video)
    expect(reg.subtitleUrl).not.toBeNull()
    expect(await (await fetch(reg.subtitleUrl)).text()).toBe('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nĆao\n')
  })
  it('decodes a Windows-1250 local .srt (Serbian letters)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-srt-'))
    const video = path.join(dir, 'W 1.mp4')
    fs.writeFileSync(video, 'x')
    fs.writeFileSync(path.join(dir, 'W 1.srt'), Buffer.concat([Buffer.from('1\n00:00:01,000 --> 00:00:02,000\n'), Buffer.from([0x9a, 0xe8, 0xe6, 0x9e, 0xf0]), Buffer.from('\n')]))
    const reg = streams.registerFile(video)
    expect(await (await fetch(reg.subtitleUrl)).text()).toBe('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nščćžđ\n')
  })
  it('decodes a UTF-16LE local .srt with a BOM', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-srt-'))
    const video = path.join(dir, 'U 1.mp4')
    fs.writeFileSync(video, 'x')
    fs.writeFileSync(path.join(dir, 'U 1.srt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nĆao\n', 'utf16le')]))
    const res = await fetch(streams.registerFile(video).subtitleUrl)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nĆao\n')
  })
  it('decodeSubtitleBytes handles UTF-8 (with BOM), UTF-16BE and Windows-1250', () => {
    expect(decodeSubtitleBytes(Buffer.from('Ćao', 'utf8'))).toBe('Ćao')
    expect(decodeSubtitleBytes(Buffer.from([0xef, 0xbb, 0xbf, 0x41]))).toBe('A')
    expect(decodeSubtitleBytes(Buffer.from([0xfe, 0xff, 0x01, 0x06, 0x00, 0x61]))).toBe('Ća')
    expect(decodeSubtitleBytes(Buffer.from([0x9a, 0xe8]))).toBe('šč')
  })
  it('prefers .vtt, then .srt, then .en.vtt, then .en.srt next to a local file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-srt-'))
    const video = path.join(dir, 'E 1.mp4')
    fs.writeFileSync(video, 'x')
    fs.writeFileSync(path.join(dir, 'E 1.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nen-srt\n')
    expect(await (await fetch(streams.registerFile(video).subtitleUrl)).text()).toContain('en-srt')
    fs.writeFileSync(path.join(dir, 'E 1.en.vtt'), 'WEBVTT\n\n00:01.000 --> 00:02.000\nen-vtt\n')
    expect(await (await fetch(streams.registerFile(video).subtitleUrl)).text()).toContain('en-vtt')
    fs.writeFileSync(path.join(dir, 'E 1.srt'), '1\n00:00:01,000 --> 00:00:02,000\nsrt\n')
    expect(await (await fetch(streams.registerFile(video).subtitleUrl)).text()).toContain('\nsrt\n')
    fs.writeFileSync(path.join(dir, 'E 1.vtt'), 'WEBVTT\n\n00:01.000 --> 00:02.000\nvtt\n')
    expect(await (await fetch(streams.registerFile(video).subtitleUrl)).text()).toContain('\nvtt\n')
  })
  it('prefers an .en.vtt or .en.srt over an .ass next to the video', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-ass-order-'))
    const video = path.join(dir, 'P 1.mp4')
    fs.writeFileSync(video, 'x')
    fs.writeFileSync(path.join(dir, 'P 1.ass'), '[Script Info]\nTitle: x\n')
    fs.writeFileSync(path.join(dir, 'P 1.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nen-srt\n')
    const sub = await fetch(streams.registerFile(video).subtitleUrl)
    expect(sub.status).toBe(200)
    expect(await sub.text()).toContain('en-srt')
  })
  it('finds a local .ass and .en.ass next to the video', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-ass-'))
    const video = path.join(dir, 'S 1.mp4')
    fs.writeFileSync(video, 'x')
    const ass = (text) => `[Script Info]\n[Events]\nFormat: Start, End, Text\nDialogue: 0:00:01.00,0:00:02.00,${text}\n`
    fs.writeFileSync(path.join(dir, 'S 1.en.ass'), ass('en-ass'))
    expect(await (await fetch(streams.registerFile(video).subtitleUrl)).text()).toContain('en-ass')
    fs.writeFileSync(path.join(dir, 'S 1.ass'), ass('own-ass'))
    expect(await (await fetch(streams.registerFile(video).subtitleUrl)).text()).toContain('own-ass')
  })
  it('answers 415 for a local .srt that is really an empty ASS', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-srt-'))
    const video = path.join(dir, 'A 1.mp4')
    fs.writeFileSync(video, 'x')
    fs.writeFileSync(path.join(dir, 'A 1.srt'), '[Script Info]\n')
    expect((await fetch(streams.registerFile(video).subtitleUrl)).status).toBe(415)
  })
  it('asks upstream for identity encoding', async () => {
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n')
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', subUrl: null })
    await (await fetch(reg.playlistUrl)).text()
    expect(seen[0].headers['accept-encoding']).toBe('identity')
  })
  it('never allow-lists non-http(s) playlist entries', async () => {
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
      .end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain,hi"\n#EXTINF:1,\ndata:text/plain,hi\n#EXTINF:1,\nfile:///etc/passwd\n#EXTINF:1,\nok.ts\n')
    routes['/p/ok.ts'] = (req, res) => res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end('x')
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', subUrl: null })
    const text = await (await fetch(reg.playlistUrl)).text()
    expect(text).toContain('URI="data:text/plain,hi"')
    expect(text).toContain('file:///etc/passwd')
    expect(text.split('\n').filter((l) => l.startsWith('http://127.0.0.1'))).toHaveLength(1)
    const base = reg.playlistUrl.replace(/\/playlist$/, '')
    expect((await fetch(`${base}/r/0`)).status).toBe(200)
    expect((await fetch(`${base}/r/1`)).status).toBe(404)
  })
  it('survives read errors and client aborts while serving a file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-ss-'))
    const bad = streams.registerFile(dir) // stat succeeds, reading a directory fails
    const failed = await fetch(bad.fileUrl).then((r) => r.arrayBuffer().then(() => 'done'), () => 'error')
    expect(['done', 'error']).toContain(failed)
    const big = path.join(dir, 'big.mp4')
    fs.writeFileSync(big, Buffer.alloc(8 * 1024 * 1024))
    const ok = streams.registerFile(big)
    const ac = new AbortController()
    const res = await fetch(ok.fileUrl, { headers: { Range: 'bytes=0-' }, signal: ac.signal })
    await res.body.getReader().read()
    ac.abort()
    await new Promise((r) => setTimeout(r, 100))
    const next = await fetch(ok.fileUrl, { headers: { Range: 'bytes=0-3' } })
    expect(next.status).toBe(206)
    expect((await next.arrayBuffer()).byteLength).toBe(4)
  })
})

describe('streamServer upstream resilience', () => {
  const onePiece = () => `#EXTM3U\n#EXTINF:10,\n${upBase}/seg/a.ts\n#EXT-X-ENDLIST\n`
  const segmentUrl = async () => {
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(onePiece())
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: null, subUrl: null })
    const text = await (await fetch(reg.playlistUrl)).text()
    return text.split('\n').find((l) => l.startsWith('http://127.0.0.1'))
  }
  it('retries a segment once after a 5xx', async () => {
    let n = 0
    routes['/seg/a.ts'] = (req, res) => (++n === 1 ? res.writeHead(502).end() : res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end('ok'))
    const res = await fetch(await segmentUrl())
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
    expect(n).toBe(2)
  })
  it('gives up on a segment after the second failure', async () => {
    let n = 0
    routes['/seg/a.ts'] = (req, res) => { n++; res.writeHead(503).end() }
    const res = await fetch(await segmentUrl())
    expect(res.status).toBe(503)
    expect(n).toBe(2)
  })
  it('does not retry playlists', async () => {
    let n = 0
    routes['/p/bad.m3u8'] = (req, res) => { n++; res.writeHead(503).end() }
    const reg = streams.register({ url: `${upBase}/p/bad.m3u8`, referrer: null, subUrl: null })
    expect((await fetch(reg.playlistUrl)).status).toBe(503)
    expect(n).toBe(1)
  })
  it('answers 504 when upstream headers never arrive', async () => {
    const hanging = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
    const slow = createStreamServer({ fetchImpl: hanging, headerTimeoutMs: 50 })
    await slow.start()
    try {
      const reg = slow.register({ url: 'https://cdn.example/p.m3u8', referrer: null, subUrl: null })
      expect((await fetch(reg.playlistUrl)).status).toBe(504)
    } finally { await slow.stop() }
  })
  it('keeps streaming a segment body past the header deadline', async () => {
    routes['/seg/a.ts'] = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'video/mp2t' })
      res.write('he')
      setTimeout(() => res.end('llo'), 120)
    }
    const slow = createStreamServer({ headerTimeoutMs: 50 })
    await slow.start()
    try {
      const reg = slow.register({ url: `${upBase}/p/index.m3u8`, referrer: null, subUrl: null })
      routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(onePiece())
      const text = await (await fetch(reg.playlistUrl)).text()
      const res = await fetch(text.split('\n').find((l) => l.startsWith('http://127.0.0.1')))
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('hello')
    } finally { await slow.stop() }
  })
})

const M3U8 = { 'Content-Type': 'application/vnd.apple.mpegurl' }
const locals = (text) => text.split('\n').filter((l) => l.startsWith('http://127.0.0.1'))

describe('streamServer separate audio', () => {
  const video = () => '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nv0.jpg\n#EXT-X-ENDLIST\n'
  const audio = () => '#EXTM3U\n#EXTINF:10,\na0.jpeg\n#EXT-X-ENDLIST\n'
  const reg = (over = {}) => streams.register({ url: `${upBase}/v/index.m3u8`, origin: 'https://host.example', audioUrl: `${upBase}/a/index.m3u8`, ...over })

  it('serves a synthetic master that pairs the video playlist with the audio one', async () => {
    routes['/v/index.m3u8'] = (req, res) => res.writeHead(200, M3U8).end(video())
    routes['/a/index.m3u8'] = (req, res) => res.writeHead(200, M3U8).end(audio())
    routes['/a/a0.jpeg'] = (req, res) => res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(Buffer.from([0x47, 9]))
    const r = reg()
    expect(r.playlistUrl).toMatch(/\/master$/)
    const base = r.playlistUrl.replace(/\/master$/, '')
    const res = await fetch(r.playlistUrl)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/vnd.apple.mpegurl')
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    const text = await res.text()
    expect(text).toBe(`#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,AUTOSELECT=YES,URI="${base}/r/0"\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="a"\n${base}/playlist`)
    const inner = await (await fetch(`${base}/r/0`)).text()
    const seg = await fetch(locals(inner)[0])
    expect([...new Uint8Array(await seg.arrayBuffer())]).toEqual([0x47, 9])
    expect(seg.headers.get('content-type')).toBe('image/jpeg')
    expect(seen.at(-1).headers.origin).toBe('https://host.example')
  })
  it('keeps /playlist and its body as before without audio', async () => {
    routes['/v/index.m3u8'] = (req, res) => res.writeHead(200, M3U8).end(video())
    const r = reg({ audioUrl: null })
    expect(r.playlistUrl).toMatch(/\/playlist$/)
    const base = r.playlistUrl.replace(/\/playlist$/, '')
    expect(await (await fetch(r.playlistUrl)).text()).toBe(video().replace('v0.jpg', `${base}/r/0`))
  })
  it('adds the audio group to an upstream master instead of wrapping it', async () => {
    routes['/v/index.m3u8'] = (req, res) => res.writeHead(200, M3U8).end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhi.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,AUDIO="own"\nlo.m3u8\n')
    const r = reg()
    const base = r.playlistUrl.replace(/\/master$/, '')
    const lines = (await (await fetch(r.playlistUrl)).text()).split('\n')
    const media = lines.filter((l) => l.startsWith('#EXT-X-MEDIA:'))
    expect(media).toHaveLength(1)
    expect(media[0]).toMatch(/^#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,AUTOSELECT=YES,URI="http:\/\/127\.0\.0\.1:\d+\/s\/[^"]+\/r\/\d+"$/)
    expect(lines.filter((l) => l.startsWith('#EXT-X-STREAM-INF:'))).toEqual(['#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"', '#EXT-X-STREAM-INF:BANDWIDTH=2,AUDIO="own"'])
    expect(lines.filter((l) => l.startsWith(`${base}/r/`))).toHaveLength(2)
    expect(lines).not.toContain(`${base}/playlist`)
  })
  it('lets an explicit origin win over the referrer and still rejects a malformed referrer', async () => {
    routes['/v/index.m3u8'] = (req, res) => res.writeHead(200, M3U8).end(video())
    const r = reg({ audioUrl: null, referrer: 'https://ref.example/x' })
    await (await fetch(r.playlistUrl)).text()
    expect(seen[0].headers.referer).toBe('https://ref.example/x')
    expect(seen[0].headers.origin).toBe('https://host.example')
    expect(() => streams.register({ url: `${upBase}/v/index.m3u8`, referrer: 'not a url', origin: 'https://host.example' })).toThrow()
  })
  it('pipes a /playlist answer that is video instead of reading it', async () => {
    const bytes = Buffer.from([0, 0xff, 0xfe, 0x80, 1])
    routes['/v/movie'] = (req, res) => res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': bytes.length }).end(bytes)
    const r = streams.register({ url: `${upBase}/v/movie` })
    const res = await fetch(r.playlistUrl)
    expect(res.headers.get('content-length')).toBe('5')
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes)
  })
  it('still rewrites a playlist labelled video/x-mpegurl', async () => {
    routes['/v/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'video/x-mpegurl' }).end(video())
    const text = await (await fetch(reg({ audioUrl: null }).playlistUrl)).text()
    expect(locals(text)).toHaveLength(1)
  })
})

describe('streamServer rate limits and preview', () => {
  let waits, proxy
  beforeEach(async () => {
    waits = []
    proxy = createStreamServer({ sleep: async (ms) => { waits.push(ms) } })
    await proxy.start()
  })
  afterEach(() => proxy.stop())
  const playlist = () => `#EXTM3U\n#EXTINF:10,\n${upBase}/seg/a.jpg\n#EXT-X-ENDLIST\n`
  const open = async (over = {}, path = 'playlistUrl') => {
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, M3U8).end(playlist())
    const reg = proxy.register({ url: `${upBase}/p/index.m3u8`, ...over })
    return { reg, segment: locals(await (await fetch(reg[path])).text())[0] }
  }
  const limited = (times, headers = {}) => {
    const hits = { n: 0 }
    routes['/seg/a.jpg'] = (req, res) => (++hits.n <= times ? res.writeHead(429, headers).end() : res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end('ok'))
    return hits
  }

  it.each([[{}, 1000], [{ 'Retry-After': '3' }, 3000], [{ 'Retry-After': '30' }, 5000], [{ 'Retry-After': 'soon' }, 1000]])('player waits out one 429 (%o)', async (headers, ms) => {
    const hits = limited(1, headers)
    const { reg, segment } = await open()
    const res = await fetch(segment)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
    expect(hits.n).toBe(2)
    expect(waits).toEqual([ms])
    expect(proxy.stats(reg.id)).toEqual({ failed: 0 })
  })
  it('player answers 503 when the 429 persists, and counts the failure', async () => {
    const hits = limited(99)
    const { reg, segment } = await open()
    const res = await fetch(segment)
    expect(res.status).toBe(503)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(hits.n).toBe(2)
    expect(waits).toEqual([1000])
    expect(proxy.stats(reg.id)).toEqual({ failed: 1 })
  })
  it('download makes up to 6 attempts with growing waits', async () => {
    const hits = limited(99)
    const { reg, segment } = await open({ patience: 'download' })
    expect((await fetch(segment)).status).toBe(503)
    expect(hits.n).toBe(6)
    expect(waits).toEqual([1000, 2000, 4000, 8000, 15000])
    expect(proxy.stats(reg.id)).toEqual({ failed: 1 })
  })
  it('download prefers a larger Retry-After, capped at 15 s', async () => {
    limited(2, { 'Retry-After': '3' })
    const first = await open({ patience: 'download' })
    expect((await fetch(first.segment)).status).toBe(200)
    expect(waits).toEqual([3000, 3000])
    waits.length = 0
    limited(1, { 'Retry-After': '60' })
    expect((await fetch((await open({ patience: 'download' })).segment)).status).toBe(200)
    expect(waits).toEqual([15000])
  })
  it('counts other error answers on segments too', async () => {
    routes['/seg/a.jpg'] = (req, res) => res.writeHead(404).end()
    const { reg, segment } = await open()
    expect((await fetch(segment)).status).toBe(404)
    expect(proxy.stats(reg.id)).toEqual({ failed: 1 })
    expect(proxy.stats('gone')).toEqual({ failed: 0 })
  })
  it('makes no further request when the client aborts during the wait', async () => {
    let waiting, signalSeen
    const waited = new Promise((ok) => { waiting = ok })
    const slow = createStreamServer({ sleep: (ms, signal) => new Promise((ok) => { signalSeen = signal; signal.addEventListener('abort', ok, { once: true }); waiting() }) })
    await slow.start()
    try {
      const hits = limited(99)
      routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, M3U8).end(playlist())
      const reg = slow.register({ url: `${upBase}/p/index.m3u8`, patience: 'download' })
      const segment = locals(await (await fetch(reg.playlistUrl)).text())[0]
      const ac = new AbortController()
      const pending = fetch(segment, { signal: ac.signal }).catch(() => 'aborted')
      await waited
      ac.abort()
      expect(await pending).toBe('aborted')
      await new Promise((r) => setTimeout(r, 100))
      expect(signalSeen.aborted).toBe(true)
      expect(hits.n).toBe(1)
      expect(slow.stats(reg.id)).toEqual({ failed: 0 })
    } finally { await slow.stop() }
  })
  it('abortableSleep clears its timer on abort', async () => {
    vi.useFakeTimers()
    try {
      const ac = new AbortController()
      const p = abortableSleep(15000, ac.signal)
      expect(vi.getTimerCount()).toBe(1)
      ac.abort()
      await p
      expect(vi.getTimerCount()).toBe(0)
      await abortableSleep(15000, ac.signal)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
  it('preview rewrites segments to /p/ and passes 429 through after one request', async () => {
    const hits = limited(99)
    const { reg, segment } = await open({ audioUrl: `${upBase}/a/index.m3u8` }, 'previewUrl')
    expect(reg.previewUrl).toMatch(/\/preview$/)
    expect(segment).toMatch(/\/p\/\d+$/)
    expect((await fetch(segment)).status).toBe(429)
    expect(hits.n).toBe(1)
    expect(waits).toEqual([])
    expect(proxy.stats(reg.id)).toEqual({ failed: 0 })
    expect(seen.some((s) => s.url.startsWith('/a/'))).toBe(false)
  })
  it('preview of an upstream master drops audio and keeps variants under /p/', async () => {
    routes['/m.m3u8'] = (req, res) => res.writeHead(200, M3U8).end('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="x",NAME="x",URI="au.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="x",RESOLUTION=2x2\nv.m3u8\n')
    routes['/v.m3u8'] = (req, res) => res.writeHead(200, M3U8).end('#EXTM3U\n#EXTINF:4,\n0.jpg\n')
    const reg = proxy.register({ url: `${upBase}/m.m3u8` })
    const text = await (await fetch(reg.previewUrl)).text()
    expect(text).not.toContain('AUDIO')
    expect(text).toContain('#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=2x2')
    const variant = locals(text)[0]
    expect(variant).toMatch(/\/p\/\d+$/)
    expect(locals(await (await fetch(variant)).text())[0]).toMatch(/\/p\/\d+$/)
  })
})

describe('streamServer entry playlists, preview and binary answers', () => {
  let waits, proxy
  beforeEach(async () => {
    waits = []
    proxy = createStreamServer({ sleep: async (ms) => { waits.push(ms) } })
    await proxy.start()
  })
  afterEach(() => proxy.stop())
  const media = () => `#EXTM3U\n#EXTINF:10,\n${upBase}/seg/a.jpg\n#EXT-X-ENDLIST\n`
  const limited = (path, times, headers = {}) => {
    const hits = { n: 0 }
    routes[path] = (req, res) => (++hits.n <= times ? res.writeHead(429, headers).end() : res.writeHead(200, M3U8).end(media()))
    return hits
  }
  const register = (over = {}) => proxy.register({ url: `${upBase}/e/index.m3u8`, ...over })

  it.each([['playlist', null], ['master', 'audio']])('waits out a 429 on /%s', async (route, audio) => {
    const hits = limited('/e/index.m3u8', 1, { 'Retry-After': '2' })
    const reg = register({ audioUrl: audio && `${upBase}/a/index.m3u8` })
    expect(reg.playlistUrl.endsWith(`/${route}`)).toBe(true)
    const res = await fetch(reg.playlistUrl)
    expect(res.status).toBe(200)
    expect((await res.text()).startsWith('#EXTM3U')).toBe(true)
    expect(hits.n).toBe(2)
    expect(waits).toEqual([2000])
    expect(proxy.stats(reg.id)).toEqual({ failed: 0 })
  })
  it.each([['player', null, 2], ['player', 'audio', 2], ['download', null, 6], ['download', 'audio', 6]])('%s gives up on a limited entry playlist with 503 (audio: %s)', async (patience, audio, requests) => {
    const hits = limited('/e/index.m3u8', 99)
    const reg = register({ patience, audioUrl: audio && `${upBase}/a/index.m3u8` })
    expect((await fetch(reg.playlistUrl)).status).toBe(503)
    expect(hits.n).toBe(requests)
    expect(waits).toHaveLength(requests - 1)
    expect(proxy.stats(reg.id)).toEqual({ failed: 1 })
  })
  it('asks only once for a limited preview or subtitle, even for a download', async () => {
    const list = limited('/e/index.m3u8', 99)
    const subs = limited('/s.vtt', 99)
    const reg = register({ patience: 'download', subUrl: `${upBase}/s.vtt` })
    expect((await fetch(reg.previewUrl)).status).toBe(429)
    expect((await fetch(reg.subtitleUrl)).status).toBe(429)
    expect([list.n, subs.n, waits.length]).toEqual([1, 1, 0])
    expect(proxy.stats(reg.id)).toEqual({ failed: 0 })
  })
  it('sends the preview exactly one request on a 5xx', async () => {
    let n = 0
    routes['/e/index.m3u8'] = (req, res) => res.writeHead(200, M3U8).end(media())
    routes['/seg/a.jpg'] = (req, res) => { n++; res.writeHead(502).end() }
    const reg = register()
    const segment = locals(await (await fetch(reg.previewUrl)).text())[0]
    expect((await fetch(segment)).status).toBe(502)
    expect(n).toBe(1)
  })
  it('sends the preview exactly one request on a network error', async () => {
    const asked = []
    const flaky = createStreamServer({ fetchImpl: async (url) => { asked.push(url); if (url.endsWith('.jpg')) throw new Error('reset'); return new Response(media(), { headers: M3U8 }) } })
    await flaky.start()
    try {
      const reg = flaky.register({ url: 'https://cdn.example/index.m3u8' })
      const segment = locals(await (await fetch(reg.previewUrl)).text())[0]
      expect((await fetch(segment)).status).toBe(502)
      expect(asked.filter((u) => u.endsWith('.jpg'))).toHaveLength(1)
    } finally { await flaky.stop() }
  })
  it.each([
    ['a date ahead', () => new Date(Date.now() + 3000).toUTCString(), 1500, 3000],
    ['a date past the cap', () => new Date(Date.now() + 600000).toUTCString(), 5000, 5000],
    ['a date gone by', () => new Date(Date.now() - 60000).toUTCString(), 0, 0],
    ['an unparsable value', () => '1.5', 1000, 1000],
  ])('reads Retry-After given as %s', async (_name, header, min, max) => {
    limited('/e/index.m3u8', 1, { 'Retry-After': header() })
    expect((await fetch(register().playlistUrl)).status).toBe(200)
    expect(waits).toHaveLength(1)
    expect(waits[0]).toBeGreaterThanOrEqual(min)
    expect(waits[0]).toBeLessThanOrEqual(max)
  })
  it('counts one request once even when reading its error answer fails too', async () => {
    const broken = createStreamServer({ fetchImpl: async () => ({ status: 500, headers: new Headers(M3U8), body: null, text: async () => { throw new Error('cut') } }) })
    await broken.start()
    try {
      const reg = broken.register({ url: 'https://cdn.example/index.m3u8' })
      expect((await fetch(reg.playlistUrl)).status).toBe(502)
      expect(broken.stats(reg.id)).toEqual({ failed: 1 })
    } finally { await broken.stop() }
  })

  const binary = Buffer.from(Array.from({ length: 70000 }, (_, i) => (i * 7 + 128) % 256))
  const file = (type) => (req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    const start = m ? Number(m[1]) : 0
    const end = m && m[2] ? Number(m[2]) : binary.length - 1
    const head = { 'Content-Type': type, 'Content-Length': end - start + 1, ...(m && { 'Content-Range': `bytes ${start}-${end}/${binary.length}` }) }
    res.writeHead(m ? 206 : 200, head).end(binary.subarray(start, end + 1))
  }
  it.each([null, 'bytes=0-', 'bytes=0-3', 'bytes=100-199'])('pipes a non-video file byte for byte (Range: %s)', async (range) => {
    routes['/file'] = file('application/octet-stream')
    const reg = proxy.register({ url: `${upBase}/file` })
    const res = await fetch(reg.playlistUrl, { headers: range ? { Range: range } : {} })
    const [, from, to] = /(\d+)-(\d*)/.exec(range ?? '0-')
    const expected = binary.subarray(Number(from), to ? Number(to) + 1 : undefined)
    expect(res.status).toBe(range ? 206 : 200)
    expect(res.headers.get('content-length')).toBe(String(expected.length))
    expect(Buffer.from(await res.arrayBuffer()).equals(expected)).toBe(true)
  })
  it('pipes a short answer that only starts like a playlist', async () => {
    routes['/file'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('#EXT')
    expect(await (await fetch(proxy.register({ url: `${upBase}/file` }).playlistUrl)).text()).toBe('#EXT')
  })
  it('starts piping before the whole file has arrived', async () => {
    let finish
    routes['/file'] = (req, res) => { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.write(binary.subarray(0, 1000)); finish = () => res.end() }
    const res = await fetch(proxy.register({ url: `${upBase}/file` }).playlistUrl)
    const reader = res.body.getReader()
    expect((await reader.read()).value.length).toBeGreaterThan(0)
    finish()
    while (!(await reader.read()).done) { /* drain */ }
  })
  it.each(['', '\uFEFF', '\r\n  '])('rewrites a playlist served as octet-stream (lead %j)', async (lead) => {
    const octet = { 'Content-Type': 'application/octet-stream' }
    routes['/list'] = (req, res) => { res.writeHead(200, octet); res.write(lead + '#EX'); setTimeout(() => res.end(`TM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant\n`), 20) }
    routes['/variant'] = (req, res) => res.writeHead(200, octet).end(media())
    const reg = proxy.register({ url: `${upBase}/list` })
    const res = await fetch(reg.playlistUrl)
    expect(res.headers.get('content-type')).toBe('application/vnd.apple.mpegurl')
    const variant = locals(await res.text())[0]
    expect(variant).toMatch(/\/r\/\d+$/)
    expect(locals(await (await fetch(variant)).text())[0]).toMatch(/\/r\/\d+$/)
  })
})

describe('streamServer broken segment bodies', () => {
  const half = (cut) => (req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': '10' })
    res.write('abc', () => { if (cut) setTimeout(() => res.destroy(), 20) })
  }
  async function segment(cut) {
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXTINF:4,\n0.ts\n')
    routes['/p/0.ts'] = half(cut)
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', patience: 'download' })
    const url = (await (await fetch(reg.playlistUrl)).text()).split('\n').find((l) => l.startsWith('http://127.0.0.1'))
    return { reg, url }
  }
  it('counts a segment whose body breaks mid-stream', async () => {
    const { reg, url } = await segment(true)
    await expect(fetch(url).then((r) => r.arrayBuffer())).rejects.toThrow()
    expect(streams.stats(reg.id).failed).toBe(1)
  })
  it('does not count a segment our own client left before its first bytes came', async () => {
    const { reg, url } = await segment(false)
    let asked
    const reached = new Promise((r) => { asked = r })
    routes['/p/0.ts'] = (req, res) => { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.flushHeaders(); asked() }
    const ac = new AbortController()
    const res = fetch(url, { signal: ac.signal })
    await reached
    await new Promise((r) => setTimeout(r, 50))
    ac.abort()
    await expect(res).rejects.toThrow()
    await new Promise((r) => setTimeout(r, 50))
    expect(streams.stats(reg.id).failed).toBe(0)
  })
  it('does not count a segment our own client gave up on', async () => {
    const { reg, url } = await segment(false)
    const ac = new AbortController()
    const res = await fetch(url, { signal: ac.signal })
    ac.abort()
    await expect(res.arrayBuffer()).rejects.toThrow()
    await new Promise((r) => setTimeout(r, 50))
    expect(streams.stats(reg.id).failed).toBe(0)
  })
})

// ffmpeg 9 reports "Error during demuxing: I/O error" at the end of a complete episode after a chunked playlist
describe('streamServer playlist length', () => {
  it('sends Content-Length with every playlist, rewritten or built', async () => {
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(media())
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', audioUrl: `${upBase}/p/index.m3u8` })
    for (const url of [reg.playlistUrl, reg.playlistUrl.replace(/master$/, 'playlist')]) {
      const res = await fetch(url)
      const body = await res.arrayBuffer()
      expect(res.headers.get('content-length')).toBe(String(body.byteLength))
    }
  })
})

describe('streamServer open failures', () => {
  // a segment that answers as `plan` says, one entry per request: 'ok', 'gone' (404) or 'break'
  async function segment(plan) {
    routes['/p/index.m3u8'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXTINF:4,\n0.ts\n')
    routes['/p/0.ts'] = (req, res) => {
      const step = plan.shift()
      if (step === 'gone') return res.writeHead(404).end()
      res.writeHead(req.headers.range ? 206 : 200, { 'Content-Type': 'video/mp2t', 'Content-Length': '6' })
      if (step === 'ok') return res.end('abcdef')
      res.write('abc', () => setTimeout(() => res.destroy(), 20))
    }
    const reg = streams.register({ url: `${upBase}/p/index.m3u8`, referrer: 'https://ref.example/', patience: 'download' })
    const url = (await (await fetch(reg.playlistUrl)).text()).split('\n').find((l) => l.startsWith('http://127.0.0.1'))
    const get = async (from) => {
      try { await (await fetch(url, from == null ? {} : { headers: { Range: `bytes=${from}-` } })).arrayBuffer() } catch { /* broken on purpose */ }
      await new Promise((r) => setTimeout(r, 20))
      return streams.stats(reg.id).failed
    }
    return get
  }
  it('clears a failure when the same segment is served later, counting each URL once', async () => {
    const get = await segment(['gone', 'gone', 'ok'])
    expect(await get()).toBe(1)
    expect(await get()).toBe(1)
    expect(await get()).toBe(0)
  })
  it('clears a broken body only by a complete answer from the same start', async () => {
    const get = await segment(['break', 'ok', 'ok'])
    expect(await get()).toBe(1)
    expect(await get(3)).toBe(1)
    expect(await get()).toBe(0)
  })
  it('keeps a failure open while the later answers break too', async () => {
    const get = await segment(['break', 'break'])
    expect(await get()).toBe(1)
    expect(await get()).toBe(1)
  })
})
