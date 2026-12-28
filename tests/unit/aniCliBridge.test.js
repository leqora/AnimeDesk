import { describe, it, expect } from 'vitest'
import { createAniCliBridge, mapError, menuKind, autoAnswer, parsePlayerArgs, buildEnv, stripAnsi, parseQualityFallback } from '../../src/main/aniCliBridge.js'
import { DEFAULT_SETTINGS } from '../../src/main/settings.js'

describe('aniCliBridge helpers', () => {
  it('lets a session override quality and mode', () => {
    const base = { baseEnv: {}, tools: {}, bridges: { menu: 'm', player: 'p' }, server: { port: 1, token: 't' }, sessionId: 's', player: 'play', settings: { ...DEFAULT_SETTINGS, quality: '720', mode: 'sub' }, historyDir: 'h' }
    expect(buildEnv(base)).toMatchObject({ ANI_CLI_QUALITY: '720', ANI_CLI_MODE: 'sub' })
    expect(buildEnv({ ...base, quality: '1080', mode: 'dub' })).toMatchObject({ ANI_CLI_QUALITY: '1080', ANI_CLI_MODE: 'dub' })
    expect(buildEnv({ ...base, quality: null, mode: undefined })).toMatchObject({ ANI_CLI_QUALITY: '720', ANI_CLI_MODE: 'sub' })
  })
  it('maps ani-cli errors (with ANSI colors) to codes', () => {
    expect(mapError('\x1b[2K\r\x1b[1;31mNo results found!\x1b[0m\n')).toBe('no-results')
    expect(mapError('[1;31mNo sources found for dub![0m')).toBe('no-dub')
    expect(mapError('Episode not released!')).toBe('episode-not-released')
    expect(mapError('Blocked by cloudflare.')).toBe('blocked')
    expect(mapError('weird')).toBe('unknown')
    expect(stripAnsi('\x1b[1;36mhi\x1b[0m')).toBe('hi')
  })
  it('classifies menus by prompt', () => {
    expect(menuKind('Select anime: ')).toBe('anime')
    expect(menuKind('Select episode: ')).toBe('episode')
    expect(menuKind('Select Quality: ')).toBe('other')
  })
  it('auto-answers known anime and episodes', () => {
    expect(autoAnswer('Select anime: ', ['1 Other', '2 Fake Anime'], { anime: 'fake anime' })).toBe('2 Fake Anime')
    expect(autoAnswer('Select anime: ', ['1 Other'], { anime: 'Fake Anime' })).toBeNull()
    expect(autoAnswer('Select episode: ', ['1', '2', '12.5'], { episode: '12.5' })).toBe('12.5')
    expect(autoAnswer('Select episode: ', ['1', '2'], {})).toBeNull()
  })
  it('parses player args from ani-cli', () => {
    const p = parsePlayerArgs(['--referrer=https://r', '--force-media-title=Re:Zero Episode 12.5', 'https://v.m3u8'])
    expect(p).toEqual({ mpvArgs: ['--referrer=https://r', '--force-media-title=Re:Zero Episode 12.5', 'https://v.m3u8'], title: 'Re:Zero', episode: '12.5', url: 'https://v.m3u8', referrer: 'https://r', subUrl: null, audioUrl: null, origin: null })
  })
  it('extracts referrer and subtitle url from the player args', () => {
    const args = ['--referrer=https://ref.example/', '--sub-file=https://cdn.example/subs/a.vtt', '--force-media-title=Show Episode 3', 'https://cdn.example/1080/index.m3u8']
    expect(parsePlayerArgs(args)).toEqual({ mpvArgs: args, title: 'Show', episode: '3', url: 'https://cdn.example/1080/index.m3u8', referrer: 'https://ref.example/', subUrl: 'https://cdn.example/subs/a.vtt', audioUrl: null, origin: null })
    expect(parsePlayerArgs(['--force-media-title=X Episode 1', 'https://v'])).toMatchObject({ referrer: null, subUrl: null })
  })
  it('extracts the separate audio url and the Origin header from the player args', () => {
    const args = ['--http-header-fields=Origin: https://host.example', '--audio-file=https://cdn.example/audio/index.m3u8', '--force-media-title=Show Episode 3', 'https://cdn.example/video/index.m3u8']
    expect(parsePlayerArgs(args)).toMatchObject({ origin: 'https://host.example', audioUrl: 'https://cdn.example/audio/index.m3u8', url: 'https://cdn.example/video/index.m3u8', mpvArgs: args })
    expect(parsePlayerArgs(['--http-header-fields=X-A: 1,origin:https://o.example', 'https://v']).origin).toBe('https://o.example')
    expect(parsePlayerArgs(['--http-header-fields=X-A: 1', 'https://v']).origin).toBeNull()
  })
  it('builds env with a single PATH key and MSYS paths', () => {
    const env = buildEnv({
      baseEnv: { Path: 'C:\\Windows', OTHER: '1' },
      tools: { gitRoot: 'C:\\Git', ytDlp: 'C:\\T\\yt-dlp\\yt-dlp.exe', ffmpeg: 'C:\\T\\ff\\bin\\ffmpeg.exe' },
      bridges: { menu: 'C:\\App\\bridges\\menu-bridge.sh', player: 'C:\\App\\bridges\\animedesk-mpv-bridge.sh' },
      server: { port: 5555, token: 'tok' },
      sessionId: 'sid',
      player: 'play',
      downloadDir: 'D:\\Moji anime\\Šou',
      settings: { ...DEFAULT_SETTINGS, quality: '720', mode: 'dub' },
      historyDir: 'C:\\Data\\hist',
    })
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['PATH'])
    expect(env.PATH.split(';')).toEqual(['C:\\App\\bridges', 'C:\\Git\\usr\\bin', 'C:\\Git\\mingw64\\bin', 'C:\\T\\yt-dlp', 'C:\\T\\ff\\bin', 'C:\\Windows'])
    expect(env).toMatchObject({
      OTHER: '1',
      ANI_CLI_MENU: '/c/App/bridges/menu-bridge.sh',
      ANI_CLI_PLAYER: 'animedesk-mpv-bridge.sh',
      ANI_CLI_NO_DETACH: '1', ANI_CLI_EXIT_AFTER_PLAY: '1', ANI_CLI_LOG: '0',
      ANI_CLI_QUALITY: '720', ANI_CLI_MODE: 'dub',
      ANI_CLI_HIST_DIR: '/c/Data/hist',
      // Windows path with forward slashes: MSYS passes it to yt-dlp.exe unchanged even when the
      // file name ani-cli appends contains ":" "?" or "*" (an /d/... path would not be converted then).
      ANI_CLI_DOWNLOAD_DIR: 'D:/Moji anime/Šou',
      ANIMEDESK_PORT: '5555', ANIMEDESK_TOKEN: 'tok', ANIMEDESK_SESSION: 'sid',
    })
    const dl = buildEnv({ baseEnv: {}, tools: { gitRoot: 'C:\\Git' }, bridges: { menu: 'm', player: 'p' }, server: { port: 1, token: 't' }, sessionId: 's', player: 'download', settings: DEFAULT_SETTINGS, historyDir: 'h' })
    expect(dl.ANI_CLI_PLAYER).toBe('download')
    expect(dl).not.toHaveProperty('ANI_CLI_DOWNLOAD_DIR')
  })
})

describe('no sources and quality fallback', () => {
  it('maps "no valid sources" to no-sources', () => {
    expect(mapError('Episode is released, but no valid sources!')).toBe('no-sources')
    // ani-cli dies with "Invalid episode!" when the episode list lacks the number (not released yet)
    expect(mapError('\x1b[1;31mInvalid episode!\x1b[0m\n')).toBe('episode-not-released')
    expect(mapError('Invalid episode selection')).toBe('unknown')
    expect(mapError('Invalid anime selection')).toBe('unknown')
  })
  it('reads the requested quality from ani-cli fallback lines, with or without colors', () => {
    expect(parseQualityFallback('720 not found, defaulting to best')).toBe('720')
    expect(parseQualityFallback('\x1b[1;33m1080 not found, defaulting to best\x1b[0m')).toBe('1080')
    expect(parseQualityFallback('\x1b[2K')).toBeNull()
    expect(parseQualityFallback('Checking dependencies...')).toBeNull()
  })
})

describe('startSession query tokens', () => {
  const run = async (query) => {
    let captured
    const bridge = createAniCliBridge({
      toolManager: { toolPaths: () => ({ bash: 'bash', aniCli: 'ani-cli' }) },
      server: { registerSession() {}, unregisterSession() {}, port: 1, token: 't' },
      bridges: { menu: 'm', player: 'p' }, getSettings: () => DEFAULT_SETTINGS, historyDir: 'h',
      runImpl: (bash, args) => { captured = args; return { done: Promise.resolve({ code: 0, stdout: '', stderr: '' }), kill() {} } },
    })
    await bridge.startSession({ query }).done
    return captured
  }
  it('drops query tokens that look like options', async () => {
    expect((await run('-d --dub Naruto -x Shippuden')).slice(1)).toEqual(['Naruto', 'Shippuden'])
  })
  it('keeps the empty-query behaviour when nothing remains', async () => {
    expect((await run('')).slice(1)).toEqual([''])
    expect((await run('-d --dub')).slice(1)).toEqual([''])
  })
})

describe('activeSessions', () => {
  const ok = { code: 0, stdout: '', stderr: '' }
  const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
  const make = (runImpl, tools = { bash: 'bash', aniCli: 'ani-cli' }) => createAniCliBridge({
    toolManager: { toolPaths: () => tools },
    server: { registerSession() {}, unregisterSession() {}, port: 1, token: 't' },
    bridges: { menu: 'm', player: 'p' }, getSettings: () => DEFAULT_SETTINGS, historyDir: 'h', runImpl,
  })
  it('counts running sessions and releases on fulfil and on reject', async () => {
    const ds = []
    const bridge = make(() => { const d = deferred(); ds.push(d); return { done: d.promise, kill() {} } })
    expect(bridge.activeSessions()).toBe(0)
    const a = bridge.startSession({ query: 'a' })
    expect(bridge.activeSessions()).toBe(1)
    const b = bridge.startSession({ query: 'b' })
    expect(bridge.activeSessions()).toBe(2)
    ds[0].resolve(ok)
    await a.done
    expect(bridge.activeSessions()).toBe(1)
    ds[1].reject(new Error('boom'))
    await expect(b.done).rejects.toThrow('boom')
    expect(bridge.activeSessions()).toBe(0)
  })
  it('does not count when tools are missing or runImpl throws synchronously', () => {
    expect(() => { const b = make(() => ({ done: Promise.resolve(ok), kill() {} }), {}); b.startSession({ query: 'a' }) }).toThrow('tools-missing')
    const bridge = make(() => { throw new Error('spawn') })
    expect(() => bridge.startSession({ query: 'a' })).toThrow('spawn')
    expect(bridge.activeSessions()).toBe(0)
  })
  it('counts probeTitle and selfTest sessions while running', async () => {
    const ds = []
    const bridge = make(() => { const d = deferred(); ds.push(d); return { done: d.promise, kill() {} } })
    const p = bridge.probeTitle({ query: 'a', episode: 1 })
    expect(bridge.activeSessions()).toBe(1)
    ds[0].resolve(ok)
    await p.done
    expect(bridge.activeSessions()).toBe(0)
    const t = bridge.selfTest()
    expect(bridge.activeSessions()).toBe(1)
    ds[1].resolve(ok)
    await t
    expect(bridge.activeSessions()).toBe(0)
  })
})

describe('autoAnswer with typographic titles', () => {
  const ask = (lines, anime) => autoAnswer('Select anime: ', lines, { anime })
  it('ignores the episode-count suffix of a menu line', () => {
    expect(ask(['1 Other', '2 Fake Anime (12 episodes)'], 'Fake Anime')).toBe('2 Fake Anime (12 episodes)')
  })
  it('finds the typographic line for a straight title', () => {
    expect(ask(['1 Other', '2 Journey’s End'], "Journey's End")).toBe('2 Journey’s End')
  })
  it('lets an exact match win over a folded one', () => {
    expect(ask(['1 Journey’s End', "2 JOURNEY'S END"], "Journey's End")).toBe("2 JOURNEY'S END")
  })
  it('does not guess between two folded matches', () => {
    expect(ask(['1 A – B', '2 A — B'], 'A - B')).toBeNull()
  })
})

describe('selfTest', () => {
  const link = 'All links:\nSelected link:\nhttps://cdn.example/a.m3u8\n'
  const make = (runImpl) => createAniCliBridge({
    toolManager: { toolPaths: () => ({ bash: 'bash', aniCli: 'ani-cli' }) },
    server: { registerSession() {}, unregisterSession() {}, port: 1, token: 't' },
    bridges: { menu: 'm', player: 'p' }, getSettings: () => DEFAULT_SETTINGS, historyDir: 'h', runImpl,
  })
  const result = (r) => make(() => ({ done: Promise.resolve({ code: 0, stdout: '', stderr: '', killed: false, ...r }), kill() {} })).selfTest()
  it('is ok when ani-cli prints a link', async () => {
    expect(await result({ stdout: link })).toBe('ok')
  })
  it('is timeout when the run was killed by its time limit', async () => {
    expect(await result({ code: 1, killed: true })).toBe('timeout')
  })
  it('is failed on a non-zero exit or output without a link', async () => {
    expect(await result({ code: 1 })).toBe('failed')
    expect(await result({ stdout: 'nothing' })).toBe('failed')
  })
  it('is failed when the session cannot start', async () => {
    expect(await make(() => { throw new Error('spawn') }).selfTest()).toBe('failed')
  })
  it('gives selfTest and probeTitle 90 seconds by default', async () => {
    const limits = []
    const bridge = make((bash, args, { timeoutMs }) => { limits.push(timeoutMs); return { done: Promise.resolve({ code: 0, stdout: '', stderr: '' }), kill() {} } })
    await bridge.selfTest()
    await bridge.probeTitle({ query: 'a', episode: 1 }).done
    expect(limits).toEqual([90000, 90000])
  })
})
