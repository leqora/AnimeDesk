import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLibrary, sanitizeEntry, sanitizeLibrary } from '../../src/main/library.js'

let file, lib, n
const opts = () => ({ now: () => `2026-10-01T00:00:0${n}Z`, uuid: () => `id-${++n}` })
beforeEach(() => {
  n = 0
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'animedesk-lib-')), 'library.json')
  lib = createLibrary(file, opts())
})

describe('library', () => {
  it('pins up to 5 series and keeps the first pin time when re-pinned', () => {
    let t = 0
    const lib = createLibrary(file, { now: () => `2026-10-03T00:00:0${t++}Z` })
    const ids = Array.from({ length: 6 }, (_, i) => lib.add({ title: `S${i}` }).id)
    expect(lib.get(ids[0]).pinnedAt).toBeNull()
    const first = lib.setPinned(ids[0], true).pinnedAt
    expect(first).toMatch(/^2026/)
    expect(lib.setPinned(ids[0], true).pinnedAt).toBe(first)
    for (const id of ids.slice(1, 5)) lib.setPinned(id, true)
    expect(() => lib.setPinned(ids[5], true)).toThrow('pin-limit')
    expect(lib.get(ids[5]).pinnedAt).toBeNull()
    lib.setPinned(ids[0], false)
    expect(lib.get(ids[0]).pinnedAt).toBeNull()
    expect(lib.setPinned(ids[5], true).pinnedAt).toMatch(/^2026/)
  })
  it('treats entries saved before pins existed as unpinned', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, anime: { a: { id: 'a', title: 'Old', aniCliTitle: null, aniListId: null, status: 'planned', rating: null, comment: '', totalEpisodes: null, watchedEpisodes: [], episodeNotes: {}, addedAt: 'x', updatedAt: 'x', lastWatchedAt: null } } }))
    const lib = createLibrary(file)
    expect(lib.setPinned('a', true).pinnedAt).toBeTruthy()
  })
  it('adds an entry with defaults and persists it', () => {
    const e = lib.add({ title: 'Frieren' })
    expect(e).toMatchObject({ id: 'id-1', title: 'Frieren', status: 'planned', rating: null, comment: '', watchedEpisodes: [], episodeNotes: {}, lastWatchedAt: null })
    expect(createLibrary(file).list()).toHaveLength(1)
  })
  it('rejects invalid rating, status and empty title', () => {
    const e = lib.add({ title: 'X' })
    expect(() => lib.update(e.id, { rating: 11 })).toThrow()
    expect(() => lib.update(e.id, { rating: 7.5 })).toThrow()
    expect(() => lib.update(e.id, { status: 'binging' })).toThrow()
    expect(() => lib.add({ title: '  ' })).toThrow()
    expect(lib.update(e.id, { rating: null }).rating).toBeNull()
  })
  it('updates editable fields, sorts and de-duplicates watched episodes', () => {
    const e = lib.add({ title: 'X' })
    const u = lib.update(e.id, { rating: 9, comment: 'odlično', watchedEpisodes: [3, 1, 3, '2'], id: 'hack' })
    expect(u).toMatchObject({ id: e.id, rating: 9, comment: 'odlično', watchedEpisodes: [1, 2, 3] })
  })
  it('stores and deletes per-episode notes', () => {
    const e = lib.add({ title: 'X' })
    expect(lib.setEpisodeNote(e.id, 5, 'plakao').episodeNotes).toEqual({ 5: 'plakao' })
    expect(lib.setEpisodeNote(e.id, '5', '   ').episodeNotes).toEqual({})
  })
  it('recordWatched creates a watching entry for an unknown title', () => {
    const e = lib.recordWatched({ aniCliTitle: 'Dandadan (12 episodes)', episode: '1' })
    expect(e).toMatchObject({ title: 'Dandadan', aniCliTitle: 'Dandadan', status: 'watching', watchedEpisodes: [1] })
    expect(e.lastWatchedAt).not.toBeNull()
  })
  it('recordWatched moves paused to watching and completes only when every episode is watched', () => {
    const e = lib.add({ title: 'Show', aniCliTitle: 'Show', totalEpisodes: 3 })
    lib.update(e.id, { status: 'paused' })
    expect(lib.recordWatched({ aniCliTitle: 'show', episode: 2 }).status).toBe('watching')
    // the last episode alone does not finish the series while episode 1 is unwatched
    expect(lib.recordWatched({ aniCliTitle: 'Show', episode: 3 }).status).toBe('watching')
    expect(lib.recordWatched({ aniCliTitle: 'Show', episode: 1 }).status).toBe('completed')
    expect(lib.recordWatched({ aniCliTitle: 'Show', episode: 2 }).status).toBe('completed')
  })
  it('recordWatched does not count specials like 1.5 as regular episodes', () => {
    lib.add({ title: 'S', aniCliTitle: 'S', totalEpisodes: 2 })
    lib.recordWatched({ aniCliTitle: 'S', episode: 1 })
    expect(lib.recordWatched({ aniCliTitle: 'S', episode: '1.5' }).status).toBe('watching')
    expect(lib.recordWatched({ aniCliTitle: 'S', episode: 2 }).status).toBe('completed')
  })
  it('recordWatched fills totalEpisodes only when unknown', () => {
    lib.recordWatched({ aniCliTitle: 'A', episode: 1, totalEpisodes: 12 })
    expect(lib.findByAniCliTitle('A').totalEpisodes).toBe(12)
    lib.recordWatched({ aniCliTitle: 'A', episode: 2, totalEpisodes: 24 })
    expect(lib.findByAniCliTitle('A').totalEpisodes).toBe(12)
  })
  it('keeps decimal episodes like 12.5', () => {
    expect(lib.recordWatched({ aniCliTitle: 'B', episode: '12.5' }).watchedEpisodes).toEqual([12.5])
  })
  it('removes entries', () => {
    const e = lib.add({ title: 'X' })
    expect(lib.remove(e.id)).toBe(true)
    expect(lib.list()).toEqual([])
    expect(lib.remove('nope')).toBe(false)
  })
  it('restore puts the entry back with its id and fields', () => {
    const e = lib.add({ title: 'Show', aniCliTitle: 'Show', totalEpisodes: 12 })
    lib.update(e.id, { watchedEpisodes: [1, 2], comment: 'note', rating: 8 })
    lib.setEpisodeNote(e.id, 1, 'ep note')
    lib.setPinned(e.id, true)
    const snapshot = lib.get(e.id)
    lib.remove(e.id)
    expect(lib.get(e.id)).toBeNull()
    expect(lib.restore(snapshot)).toEqual(snapshot)
    expect(lib.get(e.id)).toEqual(snapshot)
    expect(createLibrary(file).get(e.id)).toEqual(snapshot)
  })
  it('restore refuses an existing id or same title key', () => {
    const e = lib.add({ title: 'Show', aniCliTitle: 'Show' })
    expect(() => lib.restore(lib.get(e.id))).toThrow('conflict')
    const copy = { ...lib.get(e.id), id: 'other-id' }
    expect(() => lib.restore(copy)).toThrow('conflict')
    expect(lib.list()).toHaveLength(1)
  })
  it('restore unpins when the pin limit is full', () => {
    const gone = lib.add({ title: 'Gone' })
    lib.setPinned(gone.id, true)
    const snapshot = lib.get(gone.id)
    lib.remove(gone.id)
    for (let i = 0; i < 5; i++) lib.setPinned(lib.add({ title: `P${i}` }).id, true)
    expect(lib.restore(snapshot).pinnedAt).toBeNull()
    expect(lib.get(gone.id).pinnedAt).toBeNull()
  })
  it('reports a corrupt file', () => {
    fs.writeFileSync(file, 'nope')
    const l = createLibrary(file)
    expect(l.wasCorrupt).toBe(true)
    expect(l.list()).toEqual([])
  })
  it('returns copies so callers cannot mutate state', () => {
    const e = lib.add({ title: 'X' })
    lib.get(e.id).watchedEpisodes.push(99)
    expect(lib.get(e.id).watchedEpisodes).toEqual([])
  })

  describe('confirmed AniList match', () => {
    it('add writes aniListConfirmed false; old stored entries without it read as false', () => {
      const e = lib.add({ title: 'A' })
      expect(e.aniListConfirmed).toBe(false)
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      expect(raw.anime[e.id].aniListConfirmed).toBe(false)
      delete raw.anime[e.id].aniListConfirmed
      fs.writeFileSync(file, JSON.stringify(raw))
      const l = createLibrary(file, opts())
      expect(l.get(e.id).aniListConfirmed).toBe(false)
      expect(l.list()[0].aniListConfirmed).toBe(false)
      const found = l.findByAniCliTitle('A')
      expect(found).not.toBeNull()
      expect(found.aniListConfirmed).toBe(false)
    })
    it('confirmAniList sets aniListId and aniListConfirmed and persists', () => {
      const e = lib.add({ title: 'A' })
      const r = lib.confirmAniList(e.id, 101)
      expect(r.ok).toBe(true)
      expect(r.entry).toMatchObject({ id: e.id, aniListId: 101, aniListConfirmed: true })
      expect(createLibrary(file).get(e.id)).toMatchObject({ aniListId: 101, aniListConfirmed: true })
      expect(lib.findConfirmed(101).id).toBe(e.id)
      expect(lib.findConfirmed(999)).toBeNull()
    })
    it('refuses a media id already confirmed by another entry and leaves the second untouched', () => {
      const a = lib.add({ title: 'First' })
      const b = lib.add({ title: 'Second', aniListId: 7 })
      lib.confirmAniList(a.id, 101)
      const before = lib.get(b.id)
      expect(lib.confirmAniList(b.id, 101)).toEqual({ ok: false, error: 'taken', title: 'First' })
      expect(lib.get(b.id)).toEqual(before)
    })
    it('re-confirming the same entry is ok; an unconfirmed holder does not block', () => {
      const a = lib.add({ title: 'A', aniListId: 5 })
      const b = lib.add({ title: 'B' })
      expect(lib.confirmAniList(b.id, 5).ok).toBe(true)
      expect(lib.confirmAniList(b.id, 5).ok).toBe(true)
      expect(lib.get(a.id).aniListConfirmed).toBe(false)
    })
    it('confirmAniList throws on an unknown id', () => {
      expect(() => lib.confirmAniList('nope', 1)).toThrow('unknown anime id')
    })
    it('confirmAniList rejects an invalid media id', () => {
      const e = lib.add({ title: 'A' })
      for (const bad of [0, -1, 1.5, '5', null, undefined, NaN]) {
        expect(() => lib.confirmAniList(e.id, bad)).toThrow('invalid aniListId')
      }
      expect(lib.get(e.id).aniListConfirmed).toBe(false)
    })
    it('restore drops the confirmation when another entry confirmed the same media id meanwhile', () => {
      const a = lib.add({ title: 'A', aniCliTitle: 'A' })
      lib.confirmAniList(a.id, 101)
      const snapshot = lib.get(a.id)
      lib.remove(a.id)
      const b = lib.add({ title: 'B', aniCliTitle: 'B' })
      lib.confirmAniList(b.id, 101)
      const restored = lib.restore(snapshot)
      expect(restored).toMatchObject({ aniListId: 101, aniListConfirmed: false })
      expect(lib.findConfirmed(101).id).toBe(b.id)
      expect(lib.list().filter((x) => x.aniListConfirmed && x.aniListId === 101)).toHaveLength(1)
    })
    it('update resets confirmation only when aniListId changes', () => {
      const e = lib.add({ title: 'A' })
      lib.confirmAniList(e.id, 101)
      expect(lib.update(e.id, { aniListId: 101, comment: 'x' }).aniListConfirmed).toBe(true)
      const changed = lib.update(e.id, { aniListId: 202 })
      expect(changed).toMatchObject({ aniListId: 202, aniListConfirmed: false })
    })
    it('update cannot set aniListConfirmed', () => {
      const e = lib.add({ title: 'A', aniListId: 3 })
      expect(lib.update(e.id, { aniListConfirmed: true }).aniListConfirmed).toBe(false)
      expect(lib.update(e.id, { aniListId: 3, aniListConfirmed: true }).aniListConfirmed).toBe(false)
    })
    it('restore keeps aniListConfirmed as it was', () => {
      const e = lib.add({ title: 'Show', aniCliTitle: 'Show' })
      lib.confirmAniList(e.id, 55)
      const snapshot = lib.get(e.id)
      lib.remove(e.id)
      expect(lib.restore(snapshot).aniListConfirmed).toBe(true)
      expect(createLibrary(file).get(e.id)).toMatchObject({ aniListId: 55, aniListConfirmed: true })
      const f = lib.add({ title: 'Other', aniCliTitle: 'Other' })
      const snap2 = lib.get(f.id)
      lib.remove(f.id)
      expect(lib.restore(snap2).aniListConfirmed).toBe(false)
    })
  })
})

describe('sanitizeEntry', () => {
  const now = () => '2026-10-19T00:00:00Z'
  const base = { id: 'a', title: 'Show', status: 'watching' }
  it('keeps comment, drops unknown fields and fills defaults', () => {
    const e = sanitizeEntry({ ...base, comment: 'nice', foo: 1 }, { now })
    expect(e.comment).toBe('nice')
    expect(e).not.toHaveProperty('foo')
    expect(e).toMatchObject({ id: 'a', title: 'Show', rating: null, totalEpisodes: null, watchedEpisodes: [], episodeNotes: {}, aniCliTitle: null, aniListId: null, aniListConfirmed: false, lastWatchedAt: null, pinnedAt: null })
    expect(sanitizeEntry(base, { now }).comment).toBe('')
  })
  it('rejects invalid entries', () => {
    expect(() => sanitizeEntry({ ...base, status: 'bad' }, { now })).toThrow()
    expect(() => sanitizeEntry({ ...base, title: '  ' }, { now })).toThrow()
    expect(() => sanitizeEntry({ ...base, rating: 11 }, { now })).toThrow()
    expect(() => sanitizeEntry({ ...base, id: 5 }, { now })).toThrow()
    expect(() => sanitizeEntry(null, { now })).toThrow()
  })
  it('keeps only numeric-string episode note keys with non-empty text', () => {
    expect(sanitizeEntry({ ...base, episodeNotes: { x: 'a', 3: '' } }, { now }).episodeNotes).toEqual({})
    expect(sanitizeEntry({ ...base, episodeNotes: { 4: 'ok', x: 'a', 5: 7 } }, { now }).episodeNotes).toEqual({ 4: 'ok' })
  })
  it('uses now() for a missing addedAt/updatedAt and keeps valid dates', () => {
    expect(sanitizeEntry(base, { now })).toMatchObject({ addedAt: now(), updatedAt: now() })
    const e = sanitizeEntry({ ...base, addedAt: '2026-01-01T00:00:00Z', pinnedAt: '2026-02-01T00:00:00Z', aniListId: 5, aniListConfirmed: true, watchedEpisodes: [3, 1, 1] }, { now })
    expect(e).toMatchObject({ addedAt: '2026-01-01T00:00:00Z', updatedAt: now(), pinnedAt: '2026-02-01T00:00:00Z', aniListId: 5, aniListConfirmed: true, watchedEpisodes: [1, 3] })
  })
})

describe('sanitizeLibrary', () => {
  const now = () => '2026-10-19T00:00:00Z'
  const mk = (id, extra = {}) => [id, { id, title: `T${id}`, status: 'planned', ...extra }]
  it('skips key/id mismatch and counts accepted/skipped', () => {
    const r = sanitizeLibrary({ anime: Object.fromEntries([mk('a'), ['zzz', { id: 'b', title: 'B', status: 'planned' }], ['c', { id: 'c', title: '', status: 'planned' }]]) }, { now })
    expect(Object.keys(r.db.anime)).toEqual(['a'])
    expect(r).toMatchObject({ accepted: 1, skipped: 2 })
    expect(r.db.version).toBe(1)
  })
  it('skips a later duplicate title', () => {
    const r = sanitizeLibrary({ anime: { a: { id: 'a', title: 'Naruto', status: 'planned' }, b: { id: 'b', title: 'naruto', status: 'planned' } } }, { now })
    expect(Object.keys(r.db.anime)).toEqual(['a'])
    expect(r.skipped).toBe(1)
  })
  it('unconfirms later entries sharing a confirmed aniListId', () => {
    const r = sanitizeLibrary({ anime: Object.fromEntries([mk('a', { aniListId: 5, aniListConfirmed: true }), mk('b', { aniListId: 5, aniListConfirmed: true })]) }, { now })
    expect(r.db.anime.a.aniListConfirmed).toBe(true)
    expect(r.db.anime.b.aniListConfirmed).toBe(false)
    expect(r.accepted).toBe(2)
  })
  it('keeps only the MAX_PINNED oldest pins', () => {
    const entries = Array.from({ length: 7 }, (_, i) => mk(`p${i}`, { pinnedAt: `2026-03-0${7 - i}T00:00:00Z` }))
    const r = sanitizeLibrary({ anime: Object.fromEntries(entries) }, { now })
    const pinned = Object.values(r.db.anime).filter((e) => e.pinnedAt).map((e) => e.id).sort()
    expect(pinned).toEqual(['p2', 'p3', 'p4', 'p5', 'p6'])
  })
  it('returns an empty library for a non-object', () => {
    expect(sanitizeLibrary(null, { now })).toEqual({ db: { version: 1, anime: {} }, accepted: 0, skipped: 0 })
  })
})

describe('library snapshot / replaceAll', () => {
  it('snapshot is a deep copy', () => {
    const e = lib.add({ title: 'A' })
    const snap = lib.snapshot()
    expect(snap.version).toBe(1)
    snap.anime[e.id].title = 'changed'
    snap.anime[e.id].watchedEpisodes.push(9)
    expect(lib.get(e.id).title).toBe('A')
    expect(lib.get(e.id).watchedEpisodes).toEqual([])
  })
  it('replaceAll swaps data in memory and on disk, without aliasing the argument', () => {
    lib.add({ title: 'Old' })
    const { db } = sanitizeLibrary({ anime: { x: { id: 'x', title: 'New', status: 'planned' } } }, { now: () => '2026-10-19T00:00:00Z' })
    lib.replaceAll(db)
    expect(lib.list().map((e) => e.title)).toEqual(['New'])
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(db)
    db.anime.x.title = 'mutated'
    expect(lib.get('x').title).toBe('New')
    lib.update('x', { rating: 4 })
    expect(createLibrary(file).get('x').rating).toBe(4)
  })
  it('replaceAll throws when the write fails', () => {
    fs.mkdirSync(`${file}.tmp`)
    expect(() => lib.replaceAll({ version: 1, anime: {} })).toThrow()
  })
})

describe('sanitizeEntry titles', () => {
  const now = () => '2026-10-19T00:00:00Z'
  const base = { id: 'a', title: 'Show', status: 'planned' }
  const c = (n) => String.fromCharCode(n)
  it('strips control characters and caps length at 300', () => {
    const e = sanitizeEntry({ ...base, title: `  Sh${c(0)}o${c(10)}w${c(127)}  `, aniCliTitle: `A${c(9)}B` }, { now })
    expect(e.title).toBe('Show')
    expect(e.aniCliTitle).toBe('AB')
    const long = sanitizeEntry({ ...base, title: 'x'.repeat(400), aniCliTitle: 'y'.repeat(400) }, { now })
    expect(long.title).toHaveLength(300)
    expect(long.aniCliTitle).toHaveLength(300)
  })
  it('an aniCliTitle that becomes empty is null; an empty title is invalid', () => {
    expect(sanitizeEntry({ ...base, aniCliTitle: `${c(1)}${c(2)} ` }, { now }).aniCliTitle).toBeNull()
    expect(() => sanitizeEntry({ ...base, title: `${c(1)}${c(10)}` }, { now })).toThrow()
  })
})

describe('typographic title variants', () => {
  const straight = "Journey's End"
  const curly = 'Journey’s End'
  const two = () => sanitizeLibrary({ anime: {
    a: { id: 'a', title: straight, status: 'watching', lastWatchedAt: '2026-01-01T00:00:00Z' },
    b: { id: 'b', title: curly, status: 'watching', lastWatchedAt: '2026-02-01T00:00:00Z' },
  } }, { now: () => '2026-10-01T00:00:00Z' })
  it('recordWatched with the other variant updates the existing entry', () => {
    const e = lib.add({ title: curly, aniCliTitle: curly })
    const r = lib.recordWatched({ aniCliTitle: straight, episode: 1 })
    expect(r.id).toBe(e.id)
    expect(r.aniCliTitle).toBe(curly)
    expect(lib.list()).toHaveLength(1)
  })
  it('keeps both existing variants through sanitizing and loading', () => {
    const r = two()
    expect(r.accepted).toBe(2)
    expect(r.skipped).toBe(0)
    lib.replaceAll(r.db)
    expect(createLibrary(file).list().map((x) => x.title).sort()).toEqual([straight, curly].sort())
  })
  it('picks the exact old key first, then the later watched entry', () => {
    lib.replaceAll(two().db)
    expect(lib.recordWatched({ aniCliTitle: straight, episode: 1 }).id).toBe('a')
    lib.replaceAll(two().db)
    expect(lib.recordWatched({ aniCliTitle: curly, episode: 1 }).id).toBe('b')
    lib.replaceAll(two().db)
    expect(lib.findByAniCliTitle("Journey‘s End").id).toBe('b')
    expect(lib.list()).toHaveLength(2)
  })
  it('restores a removed entry while the other variant exists', () => {
    lib.replaceAll(two().db)
    const gone = lib.get('a')
    lib.remove('a')
    expect(lib.restore(gone).title).toBe(straight)
    expect(lib.list()).toHaveLength(2)
  })
})
