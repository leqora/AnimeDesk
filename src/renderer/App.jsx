import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ApiContext } from './api.js'
import { I18nProvider, useT } from './i18n/I18nContext.jsx'
import { createT } from './i18n/index.js'
import { TopBar } from './components/TopBar.jsx'
import { ProfilePage } from './pages/ProfilePage.jsx'
import { EMPTY_STATS } from '../shared/stats.js'
import { ACHIEVEMENTS } from '../shared/achievements.js'
import { AskDialog } from './components/AskDialog.jsx'
import { SetupWizard } from './pages/SetupWizard.jsx'
import { HomePage } from './pages/HomePage.jsx'
import { WatchlistPage } from './pages/WatchlistPage.jsx'
import { DiscoverPage } from './pages/DiscoverPage.jsx'
import { SchedulePage } from './pages/SchedulePage.jsx'
import { DownloadsPage } from './pages/DownloadsPage.jsx'
import { SettingsPage } from './pages/SettingsPage.jsx'
import { LevelUpOverlay } from './components/LevelUpOverlay.jsx'
import { ToastProvider, useToast } from './toast/ToastProvider.jsx'
import { ExternalPlayerBar } from './components/ExternalPlayerBar.jsx'
import { UpdateBanner } from './components/UpdateBanner.jsx'
import { WhatsNewDialog } from './components/WhatsNewDialog.jsx'
import { loadPlayer } from './player/loadPlayer.js'
import { PlayerReconnecting } from './components/PlayerReconnecting.jsx'
import { ErrorBoundary } from './components/ErrorBoundary.jsx'
import { nextEpisodeNumber } from '../shared/player.js'
import { findByTitle } from '../shared/domain.js'
import { canPlay } from '../shared/health.js'
import { returnTarget } from './nav/returnTarget.js'
import { createSound } from './sound.js'
import { useNavigation, RouteStateContext } from './nav/useNavigation.js'
import { CommandPalette } from './components/CommandPalette.jsx'
import { restoreScroll } from './nav/restoreScroll.js'

function CorruptBanner() {
  const t = useT()
  return <div className="notice notice--warn" role="status">{t('library.corrupt')}</div>
}

const PRELOAD_FALLBACK_MS = 3000

function PlayerFallback() {
  const t = useT()
  return (
    <div className="player" tabIndex={-1}>
      <div className="player__loading" role="status" aria-label={t('player.loading')}>
        <span className="player__spinner" aria-hidden="true" />
      </div>
    </div>
  )
}

// Rendered next to PlayerView inside Suspense: its effects only run once the player really mounted.
function MountSignal({ mounted }) {
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [mounted])
  return null
}

// Ctrl/Cmd+Z runs the newest "Undo" toast. Not while typing, over a dialog, or under the player.
function UndoShortcut({ disabled }) {
  const { runLatestAction } = useToast()
  const off = useRef(disabled)
  off.current = disabled
  useEffect(() => {
    const onKey = (e) => {
      if (e.repeat || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || (e.key.toLowerCase() !== 'z' && e.code !== 'KeyZ')) return
      if (off.current || e.target?.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]')) return
      if (document.querySelector('[aria-modal="true"]')) return
      if (runLatestAction()) e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [runLatestAction])
  return null
}

// Ctrl/Cmd+K toggles the command palette. Works while typing; not over the player or another dialog.
function PaletteShortcut({ open, disabled, onToggle }) {
  const latest = useRef({})
  latest.current = { open, disabled, onToggle }
  useEffect(() => {
    const onKey = (e) => {
      if (e.repeat || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || (e.code !== 'KeyK' && e.key !== 'k' && e.key !== 'K')) return
      const { open, disabled, onToggle } = latest.current
      if (open) { e.preventDefault(); onToggle(false); return }
      if (disabled || document.querySelector('[aria-modal="true"]')) return
      e.preventDefault()
      onToggle(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return null
}

function BootText({ k }) {
  const t = useT()
  return t(k)
}

// Settings (and so the language) are unknown here, so the message is shown in both languages.
function BootError({ onRetry }) {
  const both = (k) => <><I18nProvider lang="sr"><BootText k={k} /></I18nProvider> / <I18nProvider lang="en"><BootText k={k} /></I18nProvider></>
  return (
    <div className="boot-error glass" role="alert">
      <p>{both('boot.failed')}</p>
      <button type="button" className="primary" onClick={onRetry}>{both('boot.retry')}</button>
    </div>
  )
}

const SILENT = { soundKey: false, soundUi: false, soundVolume: 0 }

function Celebrations({ levelUp, toast, achievements, stats, motionOff, onLevelUpDone, onToastDone, onAchievementsDone, onOpenProfile }) {
  const t = useT()
  const { show } = useToast()
  // latest values for the effects below, so they re-run only when the celebration state changes
  const latest = useRef({})
  latest.current = { t, onLevelUpDone, onToastDone, onAchievementsDone, onOpenProfile }
  // With animations off the level-up becomes a queued toast; hand it over once and clear the state.
  useEffect(() => {
    if (!levelUp || !motionOff) return
    const { t, onLevelUpDone } = latest.current
    show({ message: t('toast.levelUp', { level: levelUp.level, title: t(`title.${levelUp.title}`) }), icon: 'flame' })
    onLevelUpDone()
  }, [levelUp, motionOff, show])
  useEffect(() => {
    if (!toast) return
    const { t, onToastDone } = latest.current
    show({ message: t('toast.completed', { title: toast.title, xp: toast.xp }) })
    onToastDone()
  }, [toast, show])
  // Declared after the series-completed effect: the completed toast is queued first.
  useEffect(() => {
    if (achievements.length === 0) return
    const { t, onAchievementsDone } = latest.current
    const action = { label: t('toast.openProfile'), onAction: () => latest.current.onOpenProfile() }
    for (const item of achievements) {
      if (item.retro) {
        show({ message: t.n('toast.achievementsRetro', item.retro), icon: 'trophy', action })
        continue
      }
      const known = (item.ids ?? []).map((id) => ACHIEVEMENTS.find((a) => a.id === id)).filter(Boolean)
      if (known.length === 1) show({ message: t('toast.achievement', { name: t(`achievement.${known[0].id}.name`) }), icon: known[0].icon, action })
      else if (known.length > 1) show({ message: t.n('toast.achievements', known.length), icon: 'trophy', action })
    }
    onAchievementsDone(achievements.length)
  }, [achievements, show])
  return levelUp && !motionOff
    ? <LevelUpOverlay level={levelUp.level} title={levelUp.title} xpIntoLevel={stats.xpIntoLevel} xpForNext={stats.xpForNext} onDone={onLevelUpDone} />
    : null
}

// AniList asked us to slow down: say so, so the empty posters make sense. Only while the user can see it.
function RateLimitNotice({ api, overlay }) {
  const t = useT()
  const { show } = useToast()
  const latest = useRef({})
  latest.current = { t, show, overlay }
  useEffect(() => api.anilist.onRateLimited(({ seconds, until }) => {
    if (document.visibilityState === 'hidden' || Date.now() > until || latest.current.overlay) return
    const { t, show } = latest.current
    show({ message: t('toast.anilistRateLimited', { seconds }), icon: 'alert' })
  }), [api])
  return null
}

export default function App({ api, sound: injectedSound }) {
  const settingsRef = useRef(null)
  const sound = useMemo(() => injectedSound ?? createSound({ getSettings: () => settingsRef.current ?? SILENT }), [injectedSound])
  const doneIds = useRef(new Set())
  const [levelUp, setLevelUp] = useState(null)
  const [toast, setToast] = useState(null)
  const [achievements, setAchievements] = useState([])
  const retroTaken = useRef(false)
  const retroCount = useRef(0) // retro count held back while the "updated to" dialog is open
  const [settings, setSettings] = useState(null)
  const [health, setHealth] = useState({ light: 'yellow', reason: 'checking' })
  const mainRef = useRef(null)
  const shellRef = useRef(null)
  // the top bar turns see-through only while the page is scrolled to its very top
  const [atTop, setAtTop] = useState(true)
  const cancelScroll = useRef(() => {})
  // target of a restore still waiting for content; until it ends, scrollTop is not the real position
  const pendingY = useRef(null)
  useEffect(() => () => cancelScroll.current(), [])
  const nav = useNavigation({
    getScroll: () => pendingY.current ?? mainRef.current?.scrollTop ?? 0,
    onArrive: (entry, kind) => {
      cancelScroll.current()
      const main = mainRef.current
      if (!main) return
      if (kind === 'back' || kind === 'forward') {
        pendingY.current = entry.scroll
        cancelScroll.current = restoreScroll(main, entry.scroll, { onDone: () => { pendingY.current = null } })
      }
      else main.scrollTop = 0
    },
  })
  const { page, animeId } = nav.route
  const [stats, setStats] = useState(EMPTY_STATS)
  // bumped after an import so SettingsPage (which keeps local copies of some settings) remounts with the new values
  const [settingsKey, setSettingsKey] = useState(0)
  const [wizardOpen, setWizardOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  // one-shot: after the palette has unmounted (so Modal's opener restore is done) focus goes to the page
  const [focusMain, setFocusMain] = useState(false)
  const [homeResetSeq, setHomeResetSeq] = useState(0) // bumped when Home is pressed on Home
  useEffect(() => {
    if (!focusMain || paletteOpen) return
    // a toast that took focus on purpose (the "Poništi" button after a removal) keeps it
    if (!document.activeElement?.closest?.('.toast-stack')) mainRef.current?.focus()
    setFocusMain(false)
  }, [focusMain, paletteOpen])
  // FIFO: an ask for episode N must survive the ask for N+1 (askOnClose + autoNext)
  const [asks, setAsks] = useState([])
  const [pendingWatch, setPendingWatch] = useState(null)
  const [pendingSearch, setPendingSearch] = useState(null)
  const [corrupt, setCorrupt] = useState(false)
  // one-shot: after an import remounts Settings, focus goes to its import button; dropped when leaving Settings
  const [focusImport, setFocusImport] = useState(false)
  useEffect(() => { if (page !== 'settings') setFocusImport(false) }, [page])
  const [updateState, setUpdateState] = useState({ status: 'idle', currentVersion: '' })
  const [whatsNew, setWhatsNew] = useState(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [player, setPlayer] = useState(null)
  // React.lazy remembers a failed load, so a new lazy component is made after the error screen is closed.
  const [playerAttempt, setPlayerAttempt] = useState(0)
  const PlayerView = useMemo(() => lazy(() => loadPlayer().then((m) => ({ default: m.PlayerView }))), [playerAttempt])
  useEffect(() => {
    // load the player while the app is idle, so the first episode does not wait for it
    const preload = () => { loadPlayer().catch(() => {}) }
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(preload, { timeout: 5000 })
      return () => window.cancelIdleCallback?.(id)
    }
    const id = setTimeout(preload, PRELOAD_FALLBACK_MS)
    return () => clearTimeout(id)
  }, [])
  const [reconnecting, setReconnecting] = useState(null)
  // The episode (or the reconnecting screen) shrunk into the floating mini player; PlayerView stays mounted either way.
  const [mini, setMini] = useState(false)
  const [miniCorner, setMiniCorner] = useState('br')
  const miniRef = useRef(mini)
  miniRef.current = mini
  // a reopening after a recovery that happened in mini must not steal focus
  const [quietMount, setQuietMount] = useState(false)
  // everything that treats the player as a full-page overlay applies to the FULL player only
  const fullPlayer = (player != null || reconnecting != null) && !mini
  // the top bar shows over the player only together with the player controls (idle = controls hidden)
  const [playerIdle, setPlayerIdle] = useState(false)
  const [barActive, setBarActive] = useState(false)
  // true for one commit when a player opens, so top bar menus that were open close
  const [playerOpening, setPlayerOpening] = useState(false)
  useEffect(() => { if (playerOpening) setPlayerOpening(false) }, [playerOpening])
  // barActive is not reset here: TopBar owns hover/focus/menus and reports changes only, so a cursor resting on the bar
  // must keep the bar visible when the next episode opens
  useEffect(() => { if (!player) setPlayerIdle(false) }, [player])
  // true while PlayerView itself is mounted (not its loading fallback, not the crash screen)
  const playerMounted = useRef(false)
  // Where the current episode was started from (a route), so "Back" from the player returns there; null = nowhere to return.
  const originRef = useRef(null)
  const miniOriginRef = useRef(null) // the origin that belonged to the episode being minimized
  const setOrigin = (o) => { originRef.current = o; miniOriginRef.current = null }
  const playerRef = useRef(player)
  playerRef.current = player
  const [reopenSearch, setReopenSearch] = useState(null) // { series, seq }: Search restarts the episode list of that series
  const playerOpenedRef = useRef(false) // a player opened since the last fresh start
  const playedSessions = useRef(new Set()) // sessions that reached playback (their late end is not a failed start)
  const [bootFailed, setBootFailed] = useState(false)

  // Alt+Left/Right and the mouse back/forward buttons walk the history; not while the player or a modal is up.
  const navKeys = useRef({})
  navKeys.current = { back: nav.back, forward: nav.forward, blocked: fullPlayer }
  // the palette must not stay open over the player / reconnecting overlay (no focus move to main here)
  useEffect(() => { if (fullPlayer) setPaletteOpen(false) }, [fullPlayer])
  // a recovery that ended without reopening the episode (cancelled, failed) takes the mini player with it
  const hadReconnecting = useRef(false)
  useEffect(() => {
    if (hadReconnecting.current && reconnecting == null && player == null) setMini(false)
    hadReconnecting.current = reconnecting != null
  }, [reconnecting, player])
  // moving to another page while mini forgets where the MINIMIZED episode was started from; an origin set since
  // (a new episode started while mini) is not touched
  useEffect(() => {
    if (miniRef.current && originRef.current === miniOriginRef.current) originRef.current = null
  }, [nav.route])
  useEffect(() => {
    const blocked = () => navKeys.current.blocked || document.querySelector('[aria-modal="true"]') != null
    const onKey = (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
      if (blocked()) return
      e.preventDefault()
      if (e.key === 'ArrowLeft') navKeys.current.back()
      else navKeys.current.forward()
    }
    const onDown = (e) => { if (e.button === 3 || e.button === 4) e.preventDefault() }
    const onUp = (e) => {
      if (e.button !== 3 && e.button !== 4) return
      e.preventDefault()
      if (blocked()) return
      if (e.button === 3) navKeys.current.back()
      else navKeys.current.forward()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('mouseup', onUp)
    }
  }, [])

  const loadSettings = () => api.settings.get().then(
    (s) => { setBootFailed(false); setSettings(s) },
    (err) => { console.error('settings.get failed', err); setBootFailed(true) },
  )

  useEffect(() => {
    loadSettings()
    api.health.get().then(setHealth)
    api.library.wasCorrupt().then(setCorrupt)
    const offs = [api.health.onChange(setHealth), api.watch.onAsk((a) => setAsks((q) => [...q, a]))]
    return () => offs.forEach((off) => off())
  }, [api])

  useEffect(() => {
    api.update.getState().then(setUpdateState)
    // The retro count is claimed once per mount; its toast waits for the "updated to" dialog to close.
    if (!retroTaken.current) {
      retroTaken.current = true
      // independent failure: neither call may drop or delay the other's result
      const safe = (call, fallback, what) => Promise.resolve().then(call).catch((err) => { console.warn(`${what} failed`, err?.message); return fallback })
      Promise.all([safe(() => api.whatsNew.get(), null, 'whatsNew.get'), safe(() => api.stats.takeRetro(), { count: 0 }, 'stats.takeRetro')]).then(([w, r]) => {
        if (w) setWhatsNew({ mode: 'after', ...w })
        else if (r?.count > 0) setAchievements((q) => [...q, { retro: r.count }])
        retroCount.current = w ? (r?.count ?? 0) : 0
      }).catch((err) => console.warn('startup notices failed', err?.message))
    }
    return api.update.onState(setUpdateState)
  }, [api])

  // Library changes are pushed; the profile also depends on AniList info and the date, so refresh on opening it.
  const onProfile = page === 'profile'
  useEffect(() => {
    const refresh = () => api.stats.get().then(setStats)
    refresh()
    return api.onLibraryChanged(refresh)
  }, [api, onProfile])

  useEffect(() => {
    const refresh = () => api.stats.get().then(setStats)
    const offs = [
      api.stats.onLevelUp((p) => { sound.play('levelUp'); setLevelUp(p); refresh() }),
      api.stats.onSeriesCompleted((p) => { sound.play('seriesCompleted'); setToast(p); refresh() }),
      api.stats.onAchievements((p) => { if ((p?.ids ?? []).some((id) => ACHIEVEMENTS.some((a) => a.id === id))) sound.play('seriesCompleted'); setAchievements((q) => [...q, p]); refresh() }),
      api.downloads.onChange((queue) => {
        const done = queue.filter((i) => i.status === 'done').map((i) => i.id)
        if (done.some((id) => !doneIds.current.has(id))) sound.play('downloadDone')
        doneIds.current = new Set(done)
      }),
    ]
    const onClick = (e) => { if (e.target.closest?.('button')) sound.play('click') }
    document.addEventListener('click', onClick, true)
    return () => { offs.forEach((off) => off()); document.removeEventListener('click', onClick, true) }
  }, [api, sound])

  const motionOff = settings != null && (!settings.animations || window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true)
  useEffect(() => {
    document.documentElement.classList.toggle('reduce-motion', motionOff)
    return () => document.documentElement.classList.remove('reduce-motion')
  }, [motionOff])

  useEffect(() => {
    api.window.getFullscreen().then(setFullscreen)
    return api.window.onFullscreen(setFullscreen)
  }, [api])
  const fullscreenRef = useRef(fullscreen)
  fullscreenRef.current = fullscreen
  useEffect(() => {
    // Dialogs close on Esc too (and mark it with preventDefault); leave fullscreen only when no dialog handled it.
    // Registered once so its order relative to dialog listeners never changes.
    const onKey = (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented && fullscreenRef.current && !document.querySelector('[role="dialog"]')) api.window.setFullscreen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [api])

  // A stall recovery reopens the same episode as a new playback; it keeps the speed, any other open starts at 1×.
  const reconnectingRef = useRef(reconnecting)
  reconnectingRef.current = reconnecting
  const lastRate = useRef(null) // { title, episode, rate } of the current playback
  const [playerRate, setPlayerRate] = useState(1)
  useEffect(() => {
    const sameEpisode = (a, b) => a != null && b != null && a.title === b.title && String(a.episode) === String(b.episode)
    const onOpen = (p) => {
      const r = reconnectingRef.current
      const recovered = r?.state === 'reconnecting' && sameEpisode(r, p) && sameEpisode(lastRate.current, p)
      const rate = recovered ? lastRate.current.rate : 1
      lastRate.current = { title: p.title, episode: p.episode, rate }
      setPlayerRate(rate)
      setReconnecting(null)
      reconnectingRef.current = null // refs follow the IPC events at once, so dropStaleMini never sees a render-old value
      playerRef.current = p
      // a recovery of the same episode while mini reopens it quietly, still mini; anything else opens full
      const quiet = recovered && miniRef.current
      setQuietMount(quiet)
      if (!quiet) setMiniCorner('br') // the dragged corner belongs to the episode; a quiet recovery keeps it
      if (!quiet) {
        setMini(false)
        setPaletteOpen(false) // unmount the palette Modal in the same commit, before the player takes focus
        setPlayerOpening(true)
      }
      setPlayerIdle(false)
      playerOpenedRef.current = true
      setPlayer(p)
    }
    const offs = [
      api.player.onOpen(onOpen),
      api.player.onClose(() => { playerRef.current = null; setPlayer(null) }), // mini survives: a recovery (player-retry) may follow
      api.player.onRetry((r) => {
        if (r.state === 'cancelled') {
          // Main dropped a recovery without opening anything else: clear its screen (only if it is the one shown).
          if (reconnectingRef.current?.sessionId !== r.sessionId) return
          reconnectingRef.current = null
          setReconnecting(null)
          if (document.activeElement?.closest?.('.player')) setFocusMain(true)
          return
        }
        reconnectingRef.current = r
        setReconnecting(r)
      }),
    ]
    return () => offs.forEach((off) => off())
  }, [api])

  // A start that ends without ever playing (error, cancelled menu) leaves the user on Home: forget where it came from.
  // Mpv playback has no in-app player to come back from, so it forgets the origin too.
  useEffect(() => {
    // the player is gone and no recovery is pending (stopped for mpv, cancelled): mini must not linger
    const dropStaleMini = () => { if (miniRef.current && playerRef.current == null && reconnectingRef.current == null) setMini(false) }
    const offs = [
      api.watch.onPlaying((p) => {
        dropStaleMini()
        if (p?.sessionId) playedSessions.current.add(p.sessionId)
        if (settingsRef.current?.playerMode === 'external') originRef.current = null
      }),
      api.watch.onSessionEnd(({ sessionId, retry }) => {
        if (!retry) dropStaleMini()
        if (retry || playedSessions.current.delete(sessionId) || playerOpenedRef.current) return
        originRef.current = null
      }),
    ]
    return () => offs.forEach((off) => off?.())
  }, [api])

  // ids of library series, so the notification panel can disable entries whose series was removed
  const [libraryIds, setLibraryIds] = useState(() => new Set())
  useEffect(() => {
    let alive = true
    const refresh = () => api.library.list().then((l) => { if (alive) setLibraryIds(new Set((l ?? []).map((e) => e.id))) }, () => {})
    refresh()
    const off = api.onLibraryChanged(refresh)
    return () => { alive = false; off?.() }
  }, [api])

  // main asks to show a series (notification click) or a page (tray menu)
  const openRef = useRef({})
  useEffect(() => {
    const offs = [
      api.onOpenAnime(({ animeId }) => openRef.current.anime(animeId)),
      api.onOpenPage(({ page }) => openRef.current.page(page)),
    ]
    return () => offs.forEach((off) => off?.())
  }, [api])

  useEffect(() => { if (health.reason === 'missing-tools') setWizardOpen(true) }, [health.reason])

  // The top bar sits over the scrolling page, so it must stop short of the page's scrollbar.
  const booted = settings != null
  useEffect(() => {
    if (!booted) return undefined
    const measure = () => {
      const main = mainRef.current
      shellRef.current?.style.setProperty('--scrollbar-w', `${main ? Math.max(0, main.offsetWidth - main.clientWidth) : 0}px`)
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [booted])

  if (!settings) return bootFailed ? <BootError onRetry={loadSettings} /> : null
  settingsRef.current = settings
  const ready = canPlay(health)
  // why the next / previous episode cannot start now; null when it can
  const blocked = ready ? null : createT(settings.language)(`health.${health.reason}`)
  const updateSettings = async (patch) => setSettings(await api.settings.update(patch))
  const onImported = (next) => {
    setSettings(next)
    setSettingsKey((k) => k + 1)
    setCorrupt(false)
    setFocusImport(true)
    api.stats.get().then(setStats).catch((err) => console.warn('stats refresh after import failed', err?.message))
  }
  // Home pressed while already on Home: an open search list returns to its start (HomePage -> SearchPage resetSeq), top of the page.
  const navigate = (p) => {
    if (p !== page) sound.play('navigate')
    setReopenSearch(null)
    if (p === 'home' && page === 'home') {
      setHomeResetSeq((n) => n + 1)
      if (mainRef.current) mainRef.current.scrollTop = 0
      setFocusMain(true)
    }
    nav.navigate({ page: p, animeId: null })
  }
  const openAnime = (id) => { setReopenSearch(null); nav.navigate({ page: 'watchlist', animeId: id }) }
  openRef.current = { anime: openAnime, page: navigate }
  const closeDetail = () => (nav.canBack ? nav.back() : nav.navigate({ page: 'watchlist', animeId: null }))
  // a removed series has no detail to come back to: step back, or swap the entry in place when there is no history
  const onRemoved = () => { if (nav.canBack) nav.back(); else nav.replace({ page: 'watchlist', animeId: null }); setFocusMain(true) }
  // chain = the next/previous episode of a playback that is already going: it keeps the origin of the first start
  const continueWatching = (params, { chain = false } = {}) => {
    if (!chain) setOrigin(nav.route)
    playerOpenedRef.current = false
    setPendingWatch(params)
    nav.navigate({ page: 'home', animeId: null })
  }
  // Search picked an episode from its list: remember the series so "Back" from the player can reopen that list
  const onEpisodePicked = (title) => { setOrigin({ page: 'home', animeId: null, search: title }); playerOpenedRef.current = false }
  // "Back" from the player: to where the episode was started (or, by setting, to the series' episode list)
  const returnFromPlayer = async (title) => {
    const origin = originRef.current
    originRef.current = null
    const mode = settingsRef.current?.returnAfterEpisode ?? 'origin'
    let libraryEntryId = null
    if (mode === 'episodes') {
      try { libraryEntryId = findByTitle((await api.library.list()) ?? [], title)?.id ?? null } catch (err) { console.warn('return to episodes: library read failed', err?.message) }
    }
    const target = returnTarget({ origin, behind: nav.behind, mode, libraryEntryId })
    if (target.kind === 'back') { nav.back(); if (target.tab) nav.setRouteState('tab', target.tab) }
    else if (target.kind === 'navigate') {
      nav.navigate(target.route)
      if (target.tab) nav.setRouteState('tab', target.tab)
    } else if (target.kind === 'search') {
      // the episode list was the menu of a live session that ended with the playback: ask Search for a fresh one
      nav.navigate({ page: 'home', animeId: null })
      setReopenSearch((r) => ({ series: target.series, seq: (r?.seq ?? 0) + 1 }))
    }
    setFocusMain(true)
  }
  // Search from anywhere (sequel/recommendation cards, the detail's "Similar"): fills Home's search box and runs it.
  const searchAnime = (query) => { setPendingSearch({ query }); nav.navigate({ page: 'home', animeId: null }) }
  const openWhatsNew = () => setWhatsNew({ mode: 'before', version: updateState.version, notes: updateState.notes })
  const closeWhatsNew = () => {
    if (whatsNew?.mode === 'after') {
      api.whatsNew.seen()
      const retro = retroCount.current
      retroCount.current = 0
      if (retro > 0) setAchievements((q) => [...q, { retro }])
    }
    setWhatsNew(null)
  }

  // Leave window fullscreen, shrink the episode into the mini player and (unless the action sets focus itself) focus the page.
  const minimize = ({ focus = true } = {}) => {
    if (fullscreenRef.current) api.window.setFullscreen(false)
    miniOriginRef.current = originRef.current
    setMini(true)
    if (focus) setFocusMain(true)
  }
  const expand = () => { setMini(false); setPaletteOpen(false); setPlayerOpening(true) }
  // The player never got going (still loading, or crashed): main still waits for this playback, so tell it and drop the player.
  const dropPlayer = () => {
    if (player == null) return
    api.player.closed({ playbackId: player.playbackId, position: null, duration: null, maxPercent: 0, reason: 'back' })
    setPlayer(null)
    setMini(false)
    setPlayerAttempt((n) => n + 1)
  }
  // Top bar actions during a full episode minimize it (it keeps playing) and run the action right away.
  const leavePlayerThen = (action, { focus = true } = {}) => {
    if (mini) { action(); return }
    if (player != null && !playerMounted.current) { // no PlayerView to shrink: drop it and run the action
      originRef.current = null
      dropPlayer()
      action()
      return
    }
    if (player != null || reconnecting != null) minimize({ focus })
    action()
  }
  const barHidden = fullPlayer && (reconnecting != null || fullscreen || (playerIdle && !barActive))
  const runPalette = (a) => {
    setPaletteOpen(false)
    if (a.type === 'anime') openAnime(a.id)
    else if (a.type === 'page') navigate(a.page)
    else if (a.type === 'search') searchAnime(a.query)
    else if (a.type === 'fullscreen') api.window.setFullscreen(!fullscreen)
    else if (a.type === 'wizard') setWizardOpen(true)
    if (a.type === 'anime' || a.type === 'page' || a.type === 'search') setFocusMain(true)
  }

  return (
    <ApiContext.Provider value={api}>
      <I18nProvider lang={settings.language}>
        <ToastProvider hold={Boolean(levelUp) && !motionOff}>
        <UndoShortcut disabled={fullPlayer} />
        <PaletteShortcut open={paletteOpen} disabled={fullPlayer} onToggle={setPaletteOpen} />
        <div className={player && !mini ? 'app-shell app-shell--playing' : 'app-shell'} ref={shellRef} data-at-top={atTop ? 'true' : 'false'}>
          <TopBar
            page={page}
            onNavigate={(p, o) => leavePlayerThen(() => { navigate(p); if (o?.focusMain || fullPlayer) setFocusMain(true) })}
            health={health}
            onSemaphoreClick={() => leavePlayerThen(() => setWizardOpen(true), { focus: false })}
            profileName={settings.profileName || settings.systemName}
            stats={stats}
            version={updateState.currentVersion}
            onOpenAnime={(id) => leavePlayerThen(() => openAnime(id))}
            libraryIds={libraryIds}
            closeMenus={playerOpening || (reconnecting != null && !mini) || barHidden}
            hidden={barHidden}
            onActiveChange={setBarActive}
            fullscreen={fullscreen}
            onToggleFullscreen={() => api.window.setFullscreen(!fullscreen)}
            onOpenPalette={() => leavePlayerThen(() => setPaletteOpen(true), { focus: false })}
          />
          <main className="content" ref={mainRef} tabIndex={-1} inert={fullPlayer} aria-hidden={fullPlayer ? 'true' : undefined} onScroll={(e) => setAtTop(e.currentTarget.scrollTop === 0)}>
            <div className="content__notices">
              <ExternalPlayerBar onGone={() => setFocusMain(true)} />
              <UpdateBanner state={updateState} onWhatsNew={openWhatsNew} />
              {corrupt && <CorruptBanner />}
            </div>
            <div key={`${page}:${animeId ?? ''}`} className="page-enter">
              <ErrorBoundary>
                <RouteStateContext.Provider value={{ state: nav.entry.state, set: nav.setRouteState }}>
                {page === 'home' && (
                  <HomePage ready={ready} health={health} settings={settings} onSettings={updateSettings} onOpenWizard={() => setWizardOpen(true)} pendingWatch={pendingWatch} onPendingHandled={() => setPendingWatch(null)} onContinue={continueWatching} onOpenAnime={openAnime} pendingSearch={pendingSearch} onPendingSearchHandled={() => setPendingSearch(null)} onSearch={searchAnime} onEpisodePicked={onEpisodePicked} reopenSearch={reopenSearch} onReopenHandled={() => setReopenSearch(null)} resetSeq={homeResetSeq} />
                )}
                {page === 'watchlist' && <WatchlistPage ready={ready} onContinue={continueWatching} animeId={animeId} onOpen={openAnime} onBack={closeDetail} onRemoved={onRemoved} onSearch={searchAnime} playerOpen={fullPlayer} />}
                {page === 'discover' && <DiscoverPage ready={ready} onOpenAnime={openAnime} onSearch={searchAnime} />}
                {page === 'schedule' && <SchedulePage ready={ready} onOpenAnime={openAnime} onSearch={searchAnime} />}
                {page === 'downloads' && <DownloadsPage />}
                {page === 'profile' && <ProfilePage stats={stats} name={settings.profileName || settings.systemName} lang={settings.language} onOpenAnime={openAnime} />}
                {page === 'settings' && <SettingsPage key={settingsKey} focusImport={focusImport} settings={settings} onSettings={updateSettings} onImported={onImported} onTestSound={() => sound.play('levelUp')} updateState={updateState} />}
                </RouteStateContext.Provider>
              </ErrorBoundary>
            </div>
          </main>
        </div>
        {player && (
          <ErrorBoundary key={player.playbackId} className="error-fallback--overlay" actionLabelKey="error.close" onCatch={() => setMini(false)} onAction={() => {
            // main still waits for this playback to end (session, held celebrations); null keeps the last reported position
            const title = player.title
            dropPlayer()
            returnFromPlayer(title) // same as Back
          }}>
            <Suspense fallback={<PlayerFallback />}>
            <PlayerView
              key={player.playbackId} // PlayerView's per-playback refs/state rely on a remount per playback
              open={player} blocked={blocked} settings={settings} fullscreen={fullscreen} onSettings={updateSettings}
              initialRate={playerRate} onIdleChange={setPlayerIdle} holdControls={barActive} onRate={(rate) => { if (lastRate.current) lastRate.current.rate = rate }}
              mini={mini} miniCorner={miniCorner} onMiniCorner={setMiniCorner} onMinimize={() => minimize()} onExpand={expand} quietMount={quietMount}
              onClose={(reason) => {
                setPlayer(null)
                setMini(false)
                if (reason === 'nav') { originRef.current = null; setFocusMain(true) } // the mini player's x: stay on the current page
                else if (reason === 'next' || reason === 'prev') {
                  if (player.episode != null) continueWatching({ query: player.title, anime: player.title, episode: String(nextEpisodeNumber(player.episode, reason === 'next' ? 1 : -1)) }, { chain: true })
                  else originRef.current = null // nothing follows, so there is nothing to come back from either
                } else if (reason === 'external') originRef.current = null // playback continues in mpv; nothing to come back from
                else returnFromPlayer(player.title)
              }}
            />
              <MountSignal mounted={playerMounted} />
            </Suspense>
          </ErrorBoundary>
        )}
        {!player && reconnecting && (
          <PlayerReconnecting
            mini={mini} miniCorner={miniCorner} onMiniCorner={setMiniCorner} onExpand={expand}
            state={reconnecting.state} title={reconnecting.title} episode={reconnecting.episode} error={reconnecting.error}
            onRetry={() => api.player.retryAgain()}
            onBack={() => {
              // like Back from the player: cancel the recovery session first, then return to where the episode started
              const r = reconnecting
              if (r.state === 'reconnecting' && r.sessionId) api.watch.cancel(r.sessionId)
              setReconnecting(null)
              if (mini) { originRef.current = null; setMini(false); setFocusMain(true) } // mini: stay on the current page
              else returnFromPlayer(r.title)
            }}
          />
        )}
        {paletteOpen && <CommandPalette fullscreen={fullscreen} onRun={runPalette} onClose={() => setPaletteOpen(false)} />}
        {wizardOpen && <SetupWizard health={health} onClose={() => setWizardOpen(false)} />}
        {asks.length > 0 && <AskDialog ask={asks[0]} onDone={() => setAsks((q) => q.slice(1))} />}
        <Celebrations levelUp={levelUp} toast={toast} achievements={achievements} stats={stats} motionOff={motionOff} onLevelUpDone={() => setLevelUp(null)} onToastDone={() => setToast(null)} onAchievementsDone={(n) => setAchievements((q) => q.slice(n))} onOpenProfile={() => leavePlayerThen(() => { navigate('profile'); setFocusMain(true) })} />
        <RateLimitNotice api={api} overlay={fullPlayer} />
        {whatsNew && <WhatsNewDialog mode={whatsNew.mode} version={whatsNew.version} notes={whatsNew.notes} status={updateState.status} onClose={closeWhatsNew} />}
        </ToastProvider>
      </I18nProvider>
    </ApiContext.Provider>
  )
}
