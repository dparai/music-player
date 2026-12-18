import { useState, useEffect, useCallback, useRef, useMemo, useSyncExternalStore } from "react";
import type { SubsonicCredentials, SubsonicSong, SongAnalysis } from "@/lib/subsonic";
import { hasArt } from "@/lib/coverArt";
import { getAllSongs, fetchAnalysis, lookupAnalysis, coverArtUrl } from "@/lib/subsonic";
import { useAlbumAccent } from "@/lib/albumAccent";
import { pickNextDJ } from "@/lib/dj";
import type { AutoMixTrack } from "@/lib/automix";
import { getAutoMixTracks, findAutoMixTrack, getLibraryStatus, retrySong, reportPlayFailure } from "@/lib/automix";
import { visibleSongs, shouldShowNotice, nextOpenedAt, dropStuck, type LibraryStatus } from "@/lib/libraryStatus";
import {
  saveCredentials, loadCredentials, clearCredentials,
  saveLastPlayed, loadLastPlayed,
  saveView, loadView,
  saveSongsCache, loadSongsCache, saveLibraryStatus, loadLibraryStatus,
  saveSetting, loadSetting,
} from "@/lib/storage";
import { Login } from "@/components/Login";
import { Library } from "@/components/Library";
import { memo } from "react";
import { flushSync } from "react-dom";
import { NowPlaying } from "@/components/NowPlaying";
import { AHEAD_COUNT } from "@/lib/ahead";
import { upcomingSongs } from "@/lib/queue";
import { NATIVE_QUEUE_AFTER } from "@/lib/nativeQueue";
import { isNativeApp, BrookPlayer } from "@/lib/native";
import { DiagGate } from "@/components/DiagPanel";
import { loadDownloads, isDownloaded, subscribeDownloads, downloadsVersion, downloadSongs, downloadsSupported, pruneDownloads } from "@/lib/downloads";
import { MiniPlayer } from "@/components/MiniPlayer";
import { BottomNav, type View } from "@/components/BottomNav";
import styles from "./App.module.css";

const RECENT_HISTORY = 20;

function shuffleArray<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

// Playback progress updates App about 4 times a second; the list must not redraw each time.
const MemoLibrary = memo(Library);

export function App() {
  const [creds, setCreds] = useState<SubsonicCredentials | null>(loadCredentials);
  const [allSongs, setSongs] = useState<SubsonicSong[]>([]);
  const [libStatus, setLibStatus] = useState<LibraryStatus | null>(null);
  // The Library notice shows once per open: a page load, or a return after 30 min away.
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  // Saved songs play with no internet; everything else needs it. Offline, the
  // library, the play order and shuffle only know the saved ones.
  const saved = useSyncExternalStore(subscribeDownloads, downloadsVersion);
  const online = useSyncExternalStore(
    (cb) => {
      window.addEventListener("online", cb);
      window.addEventListener("offline", cb);
      return () => { window.removeEventListener("online", cb); window.removeEventListener("offline", cb); };
    },
    () => navigator.onLine,
  );
  const songs = useMemo(
    () => (online ? allSongs : allSongs.filter((s) => isDownloaded(s.id))),
    [allSongs, online, saved],
  );
  useEffect(() => { void loadDownloads(); }, []);
  const [loading, setLoading] = useState(false);
  const [view, setView] = useState<View>(() => (loadView() as View) ?? "nowplaying");
  const [miniPlaying, setMiniPlaying] = useState(false);
  const [miniProgress, setMiniProgress] = useState(0);
  const [preparing, setPreparing] = useState(false); // a song is waiting on the server before it plays
  const togglePlayRef = useRef<(() => void) | null>(null);
  const [analysisData, setAnalysisData] = useState<Record<string, SongAnalysis>>({});
  const [autoMixTracks, setAutoMixTracks] = useState<AutoMixTrack[]>([]);
  // The Crossfade switch. In the web player it also turns on DJ song picking; in the Android app the
  // native player mixes between the songs in the normal order, so the picking stays off there.
  // Remembered in the app (a phone user does not want to switch it on after every restart).
  const [crossfadeOn, setCrossfadeOn] = useState(() => {
    try { return isNativeApp() && localStorage.getItem("deepakmusic_crossfade") === "1"; } catch { return false; }
  });
  useEffect(() => {
    if (!isNativeApp()) return;
    try { localStorage.setItem("deepakmusic_crossfade", crossfadeOn ? "1" : "0"); } catch { /* storage blocked */ }
  }, [crossfadeOn]);
  const djMode = crossfadeOn && !isNativeApp();
  const [shuffled, setShuffled] = useState(false);
  const [currentSongId, setCurrentSongId] = useState<string | null>(null);
  const [playNextQueue, setPlayNextQueue] = useState<SubsonicSong[]>([]);
  const recentIdsRef = useRef<Set<string>>(new Set());
  const lastShuffleRef = useRef<string[] | null>(null);

  const sortedSongs = useMemo(() =>
    [...songs].sort((a, b) => a.title.localeCompare(b.title)),
  [songs]);

  const [shuffledSongs, setShuffledSongs] = useState<SubsonicSong[]>([]);

  // Shuffle was on when the app was last used: switch it on again once the songs are there.
  const shuffleRestored = useRef(false);
  useEffect(() => {
    if (shuffleRestored.current || sortedSongs.length === 0) return;
    shuffleRestored.current = true;
    if (loadSetting("shuffle") === "1") {
      lastShuffleRef.current = null;
      setShuffledSongs(shuffleArray(sortedSongs));
      setShuffled(true);
    }
  }, [sortedSongs]);

  const playOrder = shuffled ? shuffledSongs : sortedSongs;

  const currentIndex = useMemo(() => {
    if (!currentSongId) return -1;
    return playOrder.findIndex((s) => s.id === currentSongId);
  }, [currentSongId, playOrder]);

  const currentSong = currentIndex >= 0 ? playOrder[currentIndex] ?? null : null;
  // Key/BPM for DJ picks: the AutoMix server's (whole-track key) when it has
  // them, else analysis.json (key from the first 2 minutes only).
  const lookupSong = useCallback(
    (map: Record<string, SongAnalysis>, song: SubsonicSong): SongAnalysis | null => {
      const t = findAutoMixTrack(autoMixTracks, song);
      if (t?.key && t.bpm > 0) return { bpm: t.bpm, key: t.key };
      return lookupAnalysis(map, song);
    },
    [autoMixTracks],
  );

  const currentAnalysis = currentSong ? lookupSong(analysisData, currentSong) : null;

  const djNextSong = useRef<SubsonicSong | null>(null);

  // DJ pick for the song after `currentSongId`. Excludes the current song
  // explicitly: recentIds only learns about it in an effect after render.
  const pickDJ = useCallback((): SubsonicSong | null => {
    if (songs.length === 0) return null;
    const exclude = new Set(recentIdsRef.current);
    if (currentSongId) exclude.add(currentSongId);
    if (currentAnalysis) {
      return pickNextDJ(currentAnalysis, songs, analysisData, exclude, lookupSong);
    }
    // No key/BPM for this song: keep the mix going with a random track
    // instead of returning null, which used to stop DJ mode dead.
    const available = songs.filter((s) => !exclude.has(s.id));
    return available.length > 0 ? available[Math.floor(Math.random() * available.length)]! : null;
  }, [songs, currentSongId, currentAnalysis, analysisData, lookupSong]);

  const getNextSong = useCallback((): SubsonicSong | null => {
    if (playNextQueue.length > 0) return playNextQueue[0]!;
    if (djMode) {
      if (!djNextSong.current || djNextSong.current.id === currentSongId) {
        djNextSong.current = pickDJ();
      }
      return djNextSong.current;
    }
    if (currentIndex >= 0 && currentIndex < playOrder.length - 1) {
      return playOrder[currentIndex + 1]!;
    }
    if (playOrder.length > 0) return playOrder[0]!;
    return null;
  }, [playNextQueue, djMode, pickDJ, currentSongId, currentIndex, playOrder]);

  const nextSong = getNextSong();
  const nextAnalysis = nextSong ? lookupSong(analysisData, nextSong) : null;
  // For the Android player, which has to know the queue itself: the song before this one and the
  // songs after it (Play Next first). Always the plain order; the DJ pick is web-only.
  const queueBefore = useMemo(() => {
    if (currentIndex > 0) return [playOrder[currentIndex - 1]!];
    return playOrder.length > 1 && currentIndex === 0 ? [playOrder[playOrder.length - 1]!] : [];
  }, [playOrder, currentIndex]);
  const queueAfter = useMemo(
    () => upcomingSongs(playNextQueue, playOrder, currentSongId, NATIVE_QUEUE_AFTER),
    [playNextQueue, playOrder, currentSongId],
  );
  const songsById = useMemo(() => new Map(songs.map((s) => [s.id, s])), [songs]);
  const findSong = useCallback((id: string) => songsById.get(id), [songsById]);
  // The songs after this one, for fetching ahead. A DJ pick is only known one song out.
  const upcoming = useMemo(
    () => (djMode ? (nextSong ? [nextSong] : []) : upcomingSongs(playNextQueue, playOrder, currentSongId, AHEAD_COUNT)),
    [djMode, nextSong, playNextQueue, playOrder, currentSongId],
  );

  useEffect(() => {
    djNextSong.current = null;
  }, [currentSongId]);

  useEffect(() => {
    if (currentSong) {
      recentIdsRef.current.add(currentSong.id);
      if (recentIdsRef.current.size > RECENT_HISTORY) {
        const first = recentIdsRef.current.values().next().value;
        if (first) recentIdsRef.current.delete(first);
      }
    }
  }, [currentSong]);

  useEffect(() => {
    if (!creds) return;
    setLoading(true);
    fetchAnalysis().then(setAnalysisData).catch(() => {});
    getAutoMixTracks().then(setAutoMixTracks).catch(() => {});
    // Show the last list straight away; the network answer replaces it.
    let picked = false;
    const show = (s: SubsonicSong[]) => {
      setSongs(s);
      if (picked) return; // the current song was chosen from the first list
      picked = true;
      const lastId = loadLastPlayed();
      if (lastId && s.find((song) => song.id === lastId)) {
        setCurrentSongId(lastId);
      } else if (s.length > 0) {
        setCurrentSongId(s[0]!.id);
      }
    };
    // Songs the server hasn't finished preparing stay hidden (lib/libraryStatus.ts). The saved status
    // filters the saved list; with no answer from the server, every song shows.
    const savedStatus = loadLibraryStatus(creds);
    setLibStatus(savedStatus);
    const cached = loadSongsCache(creds);
    if (cached?.length) { show(visibleSongs(cached, savedStatus)); setLoading(false); }
    const status = getLibraryStatus().then((st) => { saveLibraryStatus(creds, st); return st; },
      () => (navigator.onLine ? null : savedStatus));
    Promise.all([getAllSongs(creds), status])
      .then(([s, st]) => {
        setLibStatus(st);
        saveSongsCache(creds, s);
        show(visibleSongs(s, st));
        void pruneDownloads(new Set(s.map((x) => x.id)));
      })
      .catch(console.error)
      .finally(() => setLoading(false));
  }, [creds]);

  useEffect(() => {
    if (currentSong) saveLastPlayed(currentSong.id);
  }, [currentSong]);

  // Coming back after 30 minutes away is a new open: fetch the status again and show the notice anew.
  // The phone app keeps songs it had to skip (even while locked); pass them on at each open.
  const reportNativeFailures = useCallback(() => {
    if (!isNativeApp()) return;
    BrookPlayer.takeFailures()
      .then(({ items }) => items.forEach((f) => reportPlayFailure(f.id, f.why)))
      .catch(() => {});
  }, []);
  useEffect(() => { if (creds) reportNativeFailures(); }, [creds, reportNativeFailures]);
  const refreshStatus = useCallback(() => {
    if (!creds) return Promise.resolve();
    reportNativeFailures();
    // Songs that became ready while the app stayed open appear now, not only after a restart.
    return Promise.all([getLibraryStatus(), getAllSongs(creds)]).then(([st, s]) => {
      saveLibraryStatus(creds, st);
      saveSongsCache(creds, s);
      setLibStatus(st);
      setSongs(visibleSongs(s, st));
    }, () => {});
  }, [creds, reportNativeFailures]);
  useEffect(() => {
    let hiddenAt = 0;
    const onVis = () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (!hiddenAt) return;
      const now = Date.now();
      setOpenedAt((prev) => {
        const next = nextOpenedAt(prev, now - hiddenAt, now);
        if (next !== prev) void refreshStatus();
        return next;
      });
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [refreshStatus]);
  const handleRetrySong = useCallback(async (id: string) => {
    const r = await retrySong(id).catch(() => null);
    if (r?.status === "gone") setLibStatus((st) => dropStuck(st, id));
    else await refreshStatus();
  }, [refreshStatus]);
  const handleDismissNotice = useCallback(() => setDismissedAt(Date.now()), []);
  const showNotice = shouldShowNotice({ status: libStatus, dismissedAt, openedAt });

  useEffect(() => {
    saveView(view);
  }, [view]);

  useEffect(() => {
    function onLogout() { handleLogout(); }
    window.addEventListener("brook-logout", onLogout);
    return () => window.removeEventListener("brook-logout", onLogout);
  }, []);

  const accentStyle = useAlbumAccent(
    creds && currentSong && hasArt(currentSong.coverArt) ? coverArtUrl(creds, currentSong.coverArt, "64") : null,
  );

  // "Original" in the quality menu: save every song on the device. False if the user says no.
  function handleChooseOriginal(): boolean {
    if (!creds || !downloadsSupported) return true;
    const todo = allSongs.filter((s) => !isDownloaded(s.id));
    if (todo.length === 0) return true;
    if (!online) { window.alert("Connect to the internet to download your songs."); return false; }
    const bytes = todo.reduce((n, s) => n + (s.size || 0), 0);
    const size = bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
    if (!window.confirm(`Download ${todo.length} ${todo.length === 1 ? "song" : "songs"} (${size}) to this device as original files? Use Wi-Fi.`)) return false;
    downloadSongs(creds, todo);
    return true;
  }

  function handleLogin(c: SubsonicCredentials) {
    saveCredentials(c);
    setCreds(c);
  }

  function handleLogout() {
    clearCredentials();
    setCreds(null);
    setSongs([]);
    setCurrentSongId(null);
    setPlayNextQueue([]);
    setCrossfadeOn(false);
    setShuffled(false);
  }

  function handlePlay(song: SubsonicSong) {
    changeView("nowplaying", () => setCurrentSongId(song.id));
  }

  const handleNext = useCallback(() => {
    if (playNextQueue.length > 0) {
      const next = playNextQueue[0]!;
      setPlayNextQueue((q) => q.slice(1));
      setCurrentSongId(next.id);
      return;
    }

    if (djMode) {
      const next = djNextSong.current ?? pickDJ();
      djNextSong.current = null;
      if (next) {
        setCurrentSongId(next.id);
        return;
      }
    }

    if (currentIndex >= 0 && currentIndex < playOrder.length - 1) {
      setCurrentSongId(playOrder[currentIndex + 1]!.id);
    } else if (playOrder.length > 0) {
      setCurrentSongId(playOrder[0]!.id);
    }
  }, [playNextQueue, djMode, currentIndex, playOrder, pickDJ]);

  // A DJ crossfade finished on `song`; it is already playing, so just follow it.
  const handleAdvance = useCallback((song: SubsonicSong) => {
    setPlayNextQueue((q) => (q[0]?.id === song.id ? q.slice(1) : q));
    djNextSong.current = null;
    setCurrentSongId(song.id);
  }, []);

  const handlePrev = useCallback(() => {
    if (currentIndex > 0) {
      setCurrentSongId(playOrder[currentIndex - 1]!.id);
    } else if (playOrder.length > 0) {
      setCurrentSongId(playOrder[playOrder.length - 1]!.id);
    }
  }, [currentIndex, playOrder]);

  function handlePlayNext(song: SubsonicSong) {
    setPlayNextQueue((q) => {
      const filtered = q.filter((s) => s.id !== song.id);
      return [song, ...filtered];
    });
  }

  function handleShuffle() {
    saveSetting("shuffle", shuffled ? "0" : "1");
    if (shuffled) {
      setShuffled(false);
      setShuffledSongs([]);
      lastShuffleRef.current = null;
    } else {
      let newOrder = shuffleArray(sortedSongs);
      if (lastShuffleRef.current && newOrder.length > 1) {
        const lastOrder = lastShuffleRef.current;
        const isSame = newOrder.every((s, i) => s.id === lastOrder[i]);
        if (isSame) newOrder = shuffleArray(sortedSongs);
      }
      lastShuffleRef.current = newOrder.map((s) => s.id);
      setShuffledSongs(newOrder);
      setShuffled(true);
    }
  }

  const handlePlayingChange = useCallback((isPlaying: boolean, prog: number) => {
    setMiniPlaying(isPlaying);
    setMiniProgress(prog);
  }, []);

  // Callbacks whose identity never changes, so MemoLibrary can skip those redraws.
  const handlePlayRef = useRef(handlePlay);
  handlePlayRef.current = handlePlay;
  const stablePlay = useCallback((song: SubsonicSong) => handlePlayRef.current(song), []);
  const handlePlayNextRef = useRef(handlePlayNext);
  handlePlayNextRef.current = handlePlayNext;
  const stablePlayNext = useCallback((song: SubsonicSong) => handlePlayNextRef.current(song), []);

  // Switch between Now Playing and Library with a view transition, so the
  // cover and play button travel between the mini player and the full player
  // (the shared names are in the CSS; timing is in styles/global.css). Desktop
  // shows both views at once, and a browser without the API just swaps.
  // `also`: another state change to make in the same step (a song pick).
  const changeView = useCallback((next: View, also?: () => void) => {
    const apply = () => { also?.(); setView(next); };
    const canMorph = typeof document.startViewTransition === "function"
      && !window.matchMedia("(min-width: 900px)").matches;
    if (!canMorph) { apply(); return; }
    // NowPlaying reads this to skip its cover slide while the view morphs.
    const root = document.documentElement;
    root.dataset.morph = "1";
    const t = document.startViewTransition(() => flushSync(apply));
    const clear = () => { delete root.dataset.morph; };
    t.finished.then(clear, clear);
  }, []);

  const openLibrary = useCallback((also?: () => void) => changeView("library", also), [changeView]);

  function handleTogglePlay() {
    togglePlayRef.current?.();
  }

  if (!creds) return <Login onLogin={handleLogin} />;

  return (
    <div className={styles.layout} style={accentStyle}>
      <DiagGate />
      <main className={styles.main}>
        {loading ? (
          <div className={styles.loading} role="status" aria-label="Loading your library">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className={styles.skeletonRow}>
                <span className={styles.skeletonArt} />
                <span className={styles.skeletonLines}><span /><span /></span>
              </div>
            ))}
          </div>
        ) : (
          <>
            <div className={`${styles.view} ${styles.viewNow}`} style={{ display: view === "nowplaying" ? "flex" : "none" }}>
              <NowPlaying
                song={currentSong}
                creds={creds}
                analysis={currentAnalysis}
                djMode={crossfadeOn}
                onDjModeToggle={() => setCrossfadeOn((d) => !d)}
                online={online}
                shuffled={shuffled}
                onShuffleToggle={handleShuffle}
                onNext={handleNext}
                onOpenLibrary={openLibrary}
                onPrev={handlePrev}
                onAdvance={handleAdvance}
                nextAnalysis={nextAnalysis}
                nextSong={nextSong}
                upcoming={upcoming}
                queueBefore={queueBefore}
                queueAfter={queueAfter}
                findSong={findSong}
                onPlayingChange={handlePlayingChange}
                onPreparingChange={setPreparing}
                togglePlayRef={togglePlayRef}
                autoMixTracks={autoMixTracks}
                onChooseOriginal={handleChooseOriginal}
              />
            </div>
            <div className={`${styles.view} ${styles.viewLib}`} style={{ display: view === "library" ? "flex" : "none" }}>
              <MemoLibrary
                songs={songs}
                online={online}
                creds={creds}
                currentSongId={currentSong?.id ?? null}
                onPlay={stablePlay}
                onPlayNext={stablePlayNext}
                status={libStatus}
                showNotice={showNotice}
                onDismissNotice={handleDismissNotice}
                onRetrySong={handleRetrySong}
              />
            </div>
          </>
        )}
      </main>

      {view === "library" && currentSong && creds && (
        <MiniPlayer
          song={currentSong}
          creds={creds}
          playing={miniPlaying}
          loading={preparing}
          progress={miniProgress}
          onToggle={handleTogglePlay}
          onClick={() => changeView("nowplaying")}
        />
      )}

      <BottomNav active={view} onChange={changeView} />
    </div>
  );
}
