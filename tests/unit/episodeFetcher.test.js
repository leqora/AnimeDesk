import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEpisodeFetcher } from '../../src/main/episodeFetcher.js'

const LOCAL = 'http://127.0.0.1:1/s/t/id'
const MEDIA = '#EXTM3U\n#EXT-X-TARGETDURATION:60\n#EXTINF:60,\na\n#EXTINF:40.5,\nb\n#EXT-X-ENDLIST\n'
const HLS = { 'content-type': 'application/vnd.apple.mpegurl' }
const info = { title: 'Show', episode: '1', url: 'https://cdn.example/v.m3u8', referrer: 'https://ref.example/', origin: 'https://ref.example', subUrl: 'https://cdn.example/s.vtt', audioUrl: null }

let dir, streams, pages, fetchImpl, runs, plan, failed
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-fetch-'))
  failed = 0
  streams = {
    register: vi.fn((o) => ({ id: 'r1', playlistUrl: `${LOCAL}/${o.audioUrl ? 'master' : 'playlist'}`, subtitleUrl: o.subUrl ? `${LOCAL}/sub` : null })),
    stats: vi.fn(() => ({ failed })),
    unregister: vi.fn(),
  }
  pages = { [`${LOCAL}/playlist`]: () => new Response(MEDIA, { headers: HLS }), [`${LOCAL}/sub`]: () => new Response('WEBVTT\n') }
  fetchImpl = vi.fn(async (url) => pages[url]?.() ?? new Response('', { status: 404 }))
  runs = []
  // what the fake ffmpeg does: progress lines, stderr, exit code; hang keeps it running until killed
  plan = { lines: ['size=1kB time=00:00:50.00 bitrate=1', 'size=2kB time=00:01:40.00 bitrate=1'], stderr: '', code: 0, hang: false }
})

const runImpl = (cmd, args, { onLine }) => {
  let resolve
  const done = new Promise((r) => { resolve = r })
  const call = { cmd, args, killed: false }
  runs.push(call)
  fs.writeFileSync(args.at(-1), 'video')
  queueMicrotask(() => {
    for (const l of plan.lines) onLine(l)
    if (!plan.hang) resolve({ code: plan.code, stderr: plan.stderr, stdout: '' })
  })
  return { done, kill: () => { call.killed = true; resolve({ code: 1, stderr: '', stdout: '', killed: true }) } }
}
const make = (extra = {}) => createEpisodeFetcher({ streams, ffmpegPath: () => 'C:/tools/ffmpeg.exe', runImpl, fetchImpl, ...extra })
const go = (over = {}, extra = {}) => make().fetch({ info: { ...info, ...over }, dir, ...extra })
const files = () => fs.readdirSync(dir).sort()

describe('episodeFetcher', () => {
  it('downloads through the proxy into a .part file and renames it', async () => {
    const percents = []
    const r = await go({}, { onPercent: (p) => percents.push(p) }).done
    expect(r).toEqual({ ok: true, error: null, path: path.join(dir, 'Show Episode 1.mp4') })
    expect(streams.register).toHaveBeenCalledWith({ url: info.url, referrer: info.referrer, origin: info.origin, subUrl: info.subUrl, audioUrl: null, patience: 'download' })
    expect(runs[0].cmd).toBe('C:/tools/ffmpeg.exe')
    expect(runs[0].args).toEqual(['-y', '-nostdin', '-allowed_extensions', 'ALL', '-extension_picky', '0', '-i', `${LOCAL}/playlist`, '-c', 'copy', path.join(dir, 'Show Episode 1.part.mp4')])
    expect(percents).toEqual([49, 99])
    expect(files()).toEqual(['Show Episode 1.mp4', 'Show Episode 1.vtt'])
    expect(streams.unregister).toHaveBeenCalledWith('r1')
  })
  it('replaces characters Windows cannot have in a name', async () => {
    const r = await go({ title: 'A<b>c:d"e/f\\g|h?i*' }).done
    expect(path.basename(r.path)).toBe('A_b_c_d_e_f_g_h_i_ Episode 1.mp4')
  })
  it('maps both streams of a master and measures the video playlist', async () => {
    const r = await go({ audioUrl: 'https://cdn.example/a.m3u8' }).done
    expect(r.ok).toBe(true)
    expect(runs[0].args.slice(6, -1)).toEqual(['-i', `${LOCAL}/master`, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy'])
    expect(fetchImpl.mock.calls[0][0]).toBe(`${LOCAL}/playlist`)
  })
  it('measures a variant when the source is itself a master', async () => {
    pages[`${LOCAL}/playlist`] = () => new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n${LOCAL}/r/0\n`, { headers: HLS })
    pages[`${LOCAL}/r/0`] = () => new Response('#EXTM3U\n#EXTINF:600,\nx\n', { headers: HLS })
    expect((await go().done).error).toBe('incomplete')
    expect(fetchImpl.mock.calls.map((c) => c[0])).toContain(`${LOCAL}/r/0`)
  })
  it('downloads a direct file link without the HLS options', async () => {
    pages[`${LOCAL}/playlist`] = () => new Response('bytes', { headers: { 'content-type': 'video/mp4' } })
    plan.lines = ['  Duration: 00:01:40.00, start: 0', 'time=00:01:39.00']
    expect((await go().done).ok).toBe(true)
    expect(runs[0].args.slice(0, 4)).toEqual(['-y', '-nostdin', '-i', `${LOCAL}/playlist`])
  })
  it('keeps the episode when the subtitle fails', async () => {
    pages[`${LOCAL}/sub`] = () => new Response('', { status: 404 })
    expect((await go().done).ok).toBe(true)
    expect(files()).toEqual(['Show Episode 1.mp4'])
  })
  it.each([
    ['a non-zero exit', () => { plan.code = 1 }],
    ['a failed proxy request', () => { failed = 1 }],
    ['a demuxing error', () => { plan.stderr = '[in#0] Error during demuxing: I/O error' }],
    ['a segment that did not open', () => { plan.stderr = '[hls] Failed to open segment 3 of playlist 0' }],
    ['a short result', () => { plan.lines = ['time=00:01:35.00'] }],
    ['no progress at all', () => { plan.lines = [] }],
    ['an unreadable playlist', () => { delete pages[`${LOCAL}/playlist`] }],
  ])('rejects %s as incomplete and leaves no file', async (_, arrange) => {
    arrange()
    expect(await go().done).toEqual({ ok: false, error: 'incomplete', path: null })
    expect(files()).toEqual([])
    expect(streams.unregister).toHaveBeenCalledWith('r1')
  })
  it('accepts a result within five seconds of the playlist duration', async () => {
    plan.lines = ['time=00:01:35.50']
    expect((await go().done).ok).toBe(true)
  })
  it('kill() ends ffmpeg, removes the .part file and gives cancelled', async () => {
    plan.hang = true
    const job = go()
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    job.kill()
    expect(await job.done).toEqual({ ok: false, error: 'cancelled', path: null })
    expect(runs[0].killed).toBe(true)
    expect(files()).toEqual([])
    expect(streams.unregister).toHaveBeenCalledWith('r1')
  })
  it('kill() before ffmpeg starts never starts it', async () => {
    const job = go()
    job.kill()
    expect((await job.done).error).toBe('cancelled')
    expect(runs).toHaveLength(0)
    expect(streams.unregister).toHaveBeenCalledWith('r1')
  })
  it('removes a stale .part file before starting', async () => {
    fs.writeFileSync(path.join(dir, 'Show Episode 1.part.mp4'), 'stale')
    delete pages[`${LOCAL}/playlist`]
    await go().done
    expect(files()).toEqual([])
  })
  it('overwrites an unregistered file but never a registered one', async () => {
    const target = path.join(dir, 'Show Episode 1.mp4')
    fs.writeFileSync(target, 'old')
    expect(await go({}, { isProtected: () => true }).done).toEqual({ ok: true, error: null, path: target })
    expect(fs.readFileSync(target, 'utf8')).toBe('old')
    expect(runs).toHaveLength(0)
    await go({}, { isProtected: () => false }).done
    expect(fs.readFileSync(target, 'utf8')).toBe('video')
  })
  it('reports missing ffmpeg', async () => {
    expect(await make({ ffmpegPath: () => null }).fetch({ info, dir }).done).toEqual({ ok: false, error: 'tools-missing', path: null })
  })
})
