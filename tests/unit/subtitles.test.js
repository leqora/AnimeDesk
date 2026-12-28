// tests/unit/subtitles.test.js
import { describe, it, expect } from 'vitest'
import { detectFormat, srtToVtt, assToVtt, toVtt, parseCueText, activeCues, isTopCue, clampOffset, formatOffset, subtitleStyleVars, DEFAULT_SUBTITLES, SUBTITLE_FONT_STACKS } from '../../src/shared/subtitles.js'

const SRT = '1\n00:00:01,000 --> 00:00:03,500\nHello, world\n\n2\n00:00:04,000 --> 00:00:06,000\n<i>Second</i>\nline two\n'

describe('detectFormat', () => {
  it('recognises formats by content', () => {
    expect(detectFormat('WEBVTT\n\n00:01.000 --> 00:02.000\nx')).toBe('vtt')
    expect(detectFormat('\uFEFFWEBVTT')).toBe('vtt')
    expect(detectFormat(SRT)).toBe('srt')
    expect(detectFormat('1\r\n0:00:01.000 --> 0:00:02.000\r\nx')).toBe('srt')
    expect(detectFormat('[Script Info]\nTitle: x\n')).toBe('ass')
    expect(detectFormat('  \n[V4+ Styles]\n')).toBe('ass')
    expect(detectFormat('')).toBe('unknown')
    expect(detectFormat('<html>nope</html>')).toBe('unknown')
    expect(detectFormat(null)).toBe('unknown')
  })
})

describe('srtToVtt', () => {
  it('adds the header and fixes the decimal comma only in time lines', () => {
    expect(srtToVtt(SRT)).toBe('WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.500\nHello, world\n\n2\n00:00:04.000 --> 00:00:06.000\n<i>Second</i>\nline two\n')
  })
  it('handles CRLF, BOM, trailing spaces and no final newline', () => {
    const out = srtToVtt('\uFEFF1\r\n0:00:01,000 --> 0:00:02,000   \r\nA\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nB')
    expect(out).toBe('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nA\n\n2\n00:00:03.000 --> 00:00:04.000\nB\n')
  })
  it('moves {\\an8} cues to the top and strips other override tags', () => {
    const out = srtToVtt('1\n00:00:01,000 --> 00:00:02,000\n{\\an8}Sign text\n\n2\n00:00:03,000 --> 00:00:04,000\n{\\i1}Hi{\\i0}\n')
    expect(out).toContain('00:00:01.000 --> 00:00:02.000 line:0\nSign text\n')
    expect(out).toContain('00:00:03.000 --> 00:00:04.000\nHi\n')
  })
  it('skips broken and empty blocks and keeps "-->" out of cue text', () => {
    const out = srtToVtt('1\nnot a time\ntext\n\n2\n00:00:01,000 --> 00:00:02,000\n\n3\n00:00:03,000 --> 00:00:04,000\nA --> B\n')
    expect(out).toBe('WEBVTT\n\n3\n00:00:03.000 --> 00:00:04.000\nA -> B\n')
  })
})

const ASS_HEAD = `[Script Info]
; a comment
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Arial,20

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`
const line = (start, end, text, kind = 'Dialogue') => `${kind}: 0,${start},${end},Default,,0,0,0,,${text}`
const ass = (...lines) => ASS_HEAD + lines.join('\n') + '\n'
const plain = (text) => ass(line('0:00:01.00', '0:00:02.00', text))
const cue = (body, settings = '') => `WEBVTT\n\n00:00:01.000 --> 00:00:02.000${settings}\n${body}\n`

describe('assToVtt', () => {
  it('converts times and keeps commas in the text', () => {
    expect(assToVtt(ass(line('0:00:01.50', '1:02:03.04', 'Well, well, well')))).toBe('WEBVTT\n\n00:00:01.500 --> 01:02:03.040\nWell, well, well\n')
  })
  it('takes the field order from the Format line of [Events]', () => {
    const src = '[Script Info]\n\n[Events]\nFormat: Style, End, Start, Text\nDialogue: Default,0:00:02.00,0:00:01.00,Hi, you\n'
    expect(assToVtt(src)).toBe(cue('Hi, you'))
  })
  it('handles line breaks, hard spaces and override tags', () => {
    expect(assToVtt(plain('{\\i1}one{\\i0}\\Ntwo\\nthree\\hfour'))).toBe(cue('one\ntwo\nthree four'))
  })
  it('never leaves an empty line inside a cue', () => {
    expect(assToVtt(plain('one\\N\\N{\\i1}\\Ntwo\\N'))).toBe(cue('one\ntwo'))
  })
  it('escapes markup and keeps "-->" out of cue text', () => {
    expect(assToVtt(plain('<b> & -->'))).toBe(cue('&lt;b&gt; &amp; -&gt;'))
  })
  it('moves {\\an7}-{\\an9} lines to the top', () => {
    expect(assToVtt(plain('{\\an8}Sign'))).toBe(cue('Sign', ' line:0'))
    expect(assToVtt(plain('{\\an2}Low'))).toBe(cue('Low'))
  })
  it('drops comments, drawings and karaoke lines', () => {
    const src = ass(
      line('0:00:01.00', '0:00:02.00', 'Kept'),
      line('0:00:01.00', '0:00:02.00', 'Note', 'Comment'),
      line('0:00:01.00', '0:00:02.00', '{\\p1}m 0 0 l 10 0 10 10{\\p0}'),
      line('0:00:01.00', '0:00:02.00', '{\\k20}ka'),
      line('0:00:01.00', '0:00:02.00', '{\\K20}ra'),
      line('0:00:01.00', '0:00:02.00', '{\\kf20}o'),
      line('0:00:01.00', '0:00:02.00', '{\\fad(1,1)\\ko20}ke'),
    )
    expect(assToVtt(src)).toBe(cue('Kept'))
  })
  it('drops a positioned line only when a plain line overlaps it', () => {
    const out = assToVtt(ass(
      line('0:00:01.00', '0:00:10.00', 'Long talk'),
      line('0:00:02.00', '0:00:03.00', 'Talk'),
      line('0:00:05.00', '0:00:06.00', '{\\pos(10,20)}Covered sign'),
      line('0:00:09.50', '0:00:11.00', '{\\move(0,0,5,5)}Covered mover'),
      line('0:00:10.00', '0:00:11.00', '{\\pos(10,20)}Touching sign'),
      line('0:00:20.00', '0:00:21.00', '{\\an8\\pos(10,20)}Lone sign'),
      line('0:00:20.00', '0:00:21.00', '{\\move(0,0,5,5)}Lone mover'),
    ))
    expect(out).not.toContain('Covered')
    expect(out).toContain('00:00:10.000 --> 00:00:11.000\nTouching sign\n')
    expect(out).toContain('00:00:20.000 --> 00:00:21.000 line:0\nLone sign\n')
    expect(out).toContain('Lone mover')
  })
  it('shows the same text at the same time once and sorts by start', () => {
    const out = assToVtt(ass(
      line('0:00:03.00', '0:00:04.00', 'Second'),
      line('0:00:01.00', '0:00:02.00', 'First'),
      line('0:00:01.00', '0:00:02.00', '{\\b1}First'),
    ))
    expect(out).toBe('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nFirst\n\n00:00:03.000 --> 00:00:04.000\nSecond\n')
  })
  it('accepts CRLF and a BOM', () => {
    expect(assToVtt('\uFEFF' + plain('Hi').replace(/\n/g, '\r\n'))).toBe(cue('Hi'))
  })
  it('returns null when no line is usable', () => {
    expect(assToVtt(ASS_HEAD)).toBeNull()
    expect(assToVtt(ass(line('0:00:02.00', '0:00:02.00', 'Zero'), line('0:00:03.00', '0:00:01.00', 'Back'), line('bad', '0:00:01.00', 'Bad'), line('0:00:01.00', '0:00:02.00', '{\\i1}')))).toBeNull()
    expect(assToVtt('[Script Info]\n')).toBeNull()
  })
  it('converts a long file full of positioned lines quickly', () => {
    const at = (s) => `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.00`
    const lines = Array.from({ length: 30000 }, (_, i) => line(at(i), at(i + 1), i % 2 ? `{\\pos(1,1)}s${i}` : `t${i}`))
    const t0 = performance.now()
    expect(assToVtt(ass(...lines))).toContain('s29999')
    expect(performance.now() - t0).toBeLessThan(2000)
  })
})

describe('toVtt', () => {
  it('passes VTT through, converts SRT, rejects the rest', () => {
    expect(toVtt('\uFEFFWEBVTT\n')).toEqual({ vtt: 'WEBVTT\n', format: 'vtt' })
    expect(toVtt(SRT).format).toBe('srt')
    expect(toVtt(SRT).vtt.startsWith('WEBVTT\n\n1\n00:00:01.000')).toBe(true)
    expect(toVtt('[Script Info]\n')).toEqual({ vtt: null, format: 'ass' })
    expect(toVtt(plain('Hi'))).toEqual({ vtt: cue('Hi'), format: 'ass' })
    expect(toVtt('garbage')).toEqual({ vtt: null, format: 'unknown' })
  })
})

describe('parseCueText', () => {
  it('keeps i/b/u and line breaks as nodes', () => {
    expect(parseCueText('<i>Hi</i> there\n<b>now <u>u</u></b>')).toEqual([
      { type: 'i', children: [{ type: 'text', value: 'Hi' }] }, { type: 'text', value: ' there' }, { type: 'br' },
      { type: 'b', children: [{ type: 'text', value: 'now ' }, { type: 'u', children: [{ type: 'text', value: 'u' }] }] },
    ])
  })
  it('drops other tags but keeps their text, closes unclosed tags, decodes entities', () => {
    expect(parseCueText('<v Frieren>Hi</v> <c.yellow>&amp; you</c><00:00:01.000> &lt;3 &bogus;')).toEqual([{ type: 'text', value: 'Hi' }, { type: 'text', value: ' ' }, { type: 'text', value: '& you' }, { type: 'text', value: ' <3 &bogus;' }])
    expect(parseCueText('<i.loud>open')).toEqual([{ type: 'i', children: [{ type: 'text', value: 'open' }] }])
  })
  it('never produces elements other than i/b/u/br', () => {
    const flat = (nodes) => nodes.flatMap((n) => [n.type, ...flat(n.children ?? [])])
    const nodes = parseCueText('<script>alert(1)</script><img src=x onerror=y>a < b')
    expect(new Set(flat(nodes))).toEqual(new Set(['text']))
    expect(nodes.map((n) => n.value).join('')).toBe('alert(1)a < b')
  })
})

describe('activeCues / isTopCue', () => {
  const c = (startTime, endTime, extra = {}) => ({ startTime, endTime, text: `${startTime}`, ...extra })
  it('selects cues active at t, ordered by start', () => {
    const a = c(2, 5); const b = c(1, 3); const d = c(5, 6)
    expect(activeCues([a, b, d], 2.5)).toEqual([b, a])
    expect(activeCues([a, b, d], 5)).toEqual([d])
    expect(activeCues([a], 10)).toEqual([])
  })
  it('puts line:0 style cues on top', () => {
    expect(isTopCue(c(0, 1, { line: 0, snapToLines: true }))).toBe(true)
    expect(isTopCue(c(0, 1, { line: 10, snapToLines: false }))).toBe(true)
    expect(isTopCue(c(0, 1, { line: 'auto', snapToLines: true }))).toBe(false)
    expect(isTopCue(c(0, 1, { line: -1, snapToLines: true }))).toBe(false)
    expect(isTopCue(c(0, 1, { line: 90, snapToLines: false }))).toBe(false)
    expect(isTopCue(c(0, 1))).toBe(false)
  })
})

describe('offset helpers', () => {
  it('clamps to ±60 s and rounds to 0.1 s', () => {
    expect(clampOffset(0.15000001)).toBe(0.2)
    expect(clampOffset(0.1 + 0.2)).toBe(0.3)
    expect(clampOffset(-75)).toBe(-60)
    expect(clampOffset(61)).toBe(60)
    expect(clampOffset('x')).toBe(0)
    expect(clampOffset(NaN)).toBe(0)
  })
  it('formats with a sign and the language decimal separator', () => {
    expect(formatOffset(0.5, 'sr')).toBe('+0,5')
    expect(formatOffset(-1, 'sr')).toBe('-1,0')
    expect(formatOffset(0, 'sr')).toBe('0,0')
    expect(formatOffset(1.5, 'en')).toBe('+1.5')
  })
})

describe('subtitleStyleVars', () => {
  it('maps the settings to CSS variables', () => {
    expect(subtitleStyleVars(DEFAULT_SUBTITLES)).toEqual({
      '--sub-size': '3.88cqh', '--sub-line': '1.40', '--sub-gap': '0.00em',
      '--sub-font': SUBTITLE_FONT_STACKS.default, '--sub-color': 'var(--sub-text)', '--sub-box-alpha': '0.6',
    })
    const v = subtitleStyleVars({ ...DEFAULT_SUBTITLES, size: 100, lineSpacing: 100, font: 'exo2', color: 'yellow', boxOpacity: 0 })
    expect(v['--sub-size']).toBe('8.00cqh')
    expect(v['--sub-line']).toBe('1.60')
    expect(v['--sub-gap']).toBe('0.20em')
    expect(v['--sub-font']).toBe('var(--font-body)')
    expect(v['--sub-color']).toBe('var(--sub-text-alt)')
    expect(v['--sub-box-alpha']).toBe('0')
    expect(subtitleStyleVars({ ...DEFAULT_SUBTITLES, size: 0 })['--sub-size']).toBe('2.50cqh')
  })
  it('never lets the boxes of wrapped lines overlap, even at the tightest spacing', () => {
    for (const lineSpacing of [0, 1, 50, 100]) {
      expect(Number(subtitleStyleVars({ ...DEFAULT_SUBTITLES, lineSpacing })['--sub-line']), String(lineSpacing)).toBeGreaterThanOrEqual(1.4)
    }
  })
  it('has the agreed defaults, frozen', () => {
    expect(DEFAULT_SUBTITLES).toEqual({ enabled: { sub: true, dub: false }, size: 25, lineSpacing: 0, font: 'default', color: 'white', box: true, boxOpacity: 60 })
    expect(Object.isFrozen(DEFAULT_SUBTITLES) && Object.isFrozen(DEFAULT_SUBTITLES.enabled)).toBe(true)
  })
})
