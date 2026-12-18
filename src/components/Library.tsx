import { memo, useState, useMemo, useCallback, useRef, useEffect, useSyncExternalStore } from "react";
import type { SubsonicSong, SubsonicCredentials } from "@/lib/subsonic";
import { coverArtUrl } from "@/lib/subsonic";
import { CoverImg } from "./CoverImg";
import { VinylArt } from "./VinylArt";
import { hasArt } from "@/lib/coverArt";
import { preparingLabel, type LibraryStatus } from "@/lib/libraryStatus";
import { LibraryNotice } from "./LibraryNotice";
import { SearchIcon, MoreIcon, LogoutIcon, NoteIcon, NextIcon, TrashIcon, CheckIcon } from "./icons";
import {
  subscribeDownloads, downloadsVersion, isDownloaded, downloadState, cancelQueued,
  removeDownload, removeAllDownloads, downloadsSupported, downloadedCount,
} from "@/lib/downloads";
import { saveSetting, loadSetting } from "@/lib/storage";
import { DEBUG_EVENT } from "./DiagPanel";
import styles from "./Library.module.css";

interface Props {
  songs: SubsonicSong[];
  creds: SubsonicCredentials;
  online: boolean;
  currentSongId: string | null;
  onPlay: (song: SubsonicSong) => void;
  onPlayNext: (song: SubsonicSong) => void;
  status?: LibraryStatus | null; // new songs still being prepared on the server
  showNotice?: boolean;
  onDismissNotice?: () => void;
  onRetrySong?: (id: string) => Promise<void>;
}

type SortKey = "title" | "artist" | "album" | "created";

const ITEM_HEIGHT = 64;
const OVERSCAN = 5;

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// Five taps within three seconds on the title open the debug log.
const titleTaps: number[] = [];
function onTitleTap() {
  const now = Date.now();
  titleTaps.push(now);
  while (titleTaps.length && now - titleTaps[0]! > 3000) titleTaps.shift();
  if (titleTaps.length >= 5) { titleTaps.length = 0; window.dispatchEvent(new Event(DEBUG_EVENT)); }
}

const SWIPE_TRIGGER = 76; // px of leftward drag that counts as "Play next"

interface RowProps {
  song: SubsonicSong;
  top: number;
  badge: string | null;
  active: boolean;
  saved: boolean;
  dl: { text: string; failed: boolean } | null;
  coverSrc: string | null;
  introDelay: number | null; // ms, only while the list first appears
  onPlay: (song: SubsonicSong) => void;
  onMore: (e: React.MouseEvent, song: SubsonicSong) => void;
  onSwipeNext: (song: SubsonicSong) => void;
}

// One list row. Memoised: scrolling redraws only rows that came into view, not the ones already shown.
// The swipe moves the row with direct style writes, so a drag never re-renders anything.
const Row = memo(function Row({ song, top, badge, active, saved, dl, coverSrc, introDelay, onPlay, onMore, onSwipeNext }: RowProps) {
  const slide = useRef<HTMLDivElement>(null);
  const drag = useRef({ x: 0, y: 0, dx: 0, on: false, swiped: false });

  function down(e: React.PointerEvent) {
    drag.current = { x: e.clientX, y: e.clientY, dx: 0, on: true, swiped: false };
  }
  function move(e: React.PointerEvent) {
    const d = drag.current;
    if (!d.on) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.swiped && (Math.abs(dy) > Math.abs(dx) || dx > 0)) return; // a scroll, or the wrong way
    if (Math.abs(dx) < 8 && !d.swiped) return;
    if (!d.swiped) { d.swiped = true; try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* ignore */ } }
    d.dx = Math.max(-140, Math.min(0, dx));
    const el = slide.current;
    if (el) { el.style.transition = "none"; el.style.transform = `translateX(${d.dx}px)`; el.parentElement!.dataset.drag = "1"; }
  }
  function end() {
    const d = drag.current;
    if (!d.on) return;
    d.on = false;
    const el = slide.current;
    if (el) { el.style.transition = ""; el.style.transform = ""; delete el.parentElement!.dataset.drag; }
    if (d.swiped && d.dx <= -SWIPE_TRIGGER) onSwipeNext(song);
    if (d.swiped) window.setTimeout(() => { d.swiped = false; }, 0); // swallow the click that follows a drag
  }

  return (
    <div
      className={`${styles.rowWrap} ${introDelay !== null ? styles.rowIntro : ""}`}
      style={{ position: "absolute", top, height: ITEM_HEIGHT, ...(introDelay !== null ? { animationDelay: `${introDelay}ms` } : null) }}
    >
      <div className={styles.swipeBg} aria-hidden="true"><NextIcon size={18} /> Play next</div>
      <div ref={slide} className={styles.slide} onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
        {badge && <div className={styles.letterBadge}>{badge}</div>}
        <button
          className={`${styles.row} ${active ? styles.active : ""}`}
          onClick={() => { if (!drag.current.swiped) onPlay(song); }}
          aria-current={active ? "true" : undefined}
        >
          {coverSrc ? (
            <span className={styles.coverBox}>
              <CoverImg className={styles.cover} src={coverSrc} loadedClass={styles.coverIn} />
            </span>
          ) : (
            <span className={styles.coverBox}><VinylArt seed={song.id} className={`${styles.cover} ${styles.coverIn}`} /></span>
          )}
          <div className={styles.info}>
            <span className={styles.songTitle}>{song.title}</span>
            <span className={styles.meta}>
              {saved && <span className={styles.saved} title="Saved on this device"><CheckIcon size={12} /> </span>}
              {dl && <span className={dl.failed ? styles.dlFail : styles.dlStatus}>{dl.text} · </span>}
              {song.artist ?? "Unknown"}
            </span>
          </div>
          <span className={styles.duration}>{formatDuration(song.duration)}</span>
        </button>
        <button className={styles.moreBtn} onClick={(e) => onMore(e, song)} aria-label={`More options for ${song.title}`}>
          <MoreIcon size={20} />
        </button>
      </div>
    </div>
  );
});

export function Library({ songs, creds, online, currentSongId, onPlay, onPlayNext, status, showNotice, onDismissNotice, onRetrySong }: Props) {
  const preparingText = preparingLabel(status?.preparing ?? 0);
  useSyncExternalStore(subscribeDownloads, downloadsVersion); // redraw when a download starts, ends or is removed
  const [onlySaved, setOnlySaved] = useState(false);
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<SortKey>(() => {
    const v = loadSetting("sort");
    return v === "artist" || v === "album" || v === "created" ? v : "title";
  });
  const [scrollTop, setScrollTop] = useState(0);
  const [contextMenu, setContextMenu] = useState<{ song: SubsonicSong; x: number; y: number } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [intro, setIntro] = useState(true); // rows glide in once, when the list first appears
  const [viewH, setViewH] = useState(600); // height of the list; it is 0 while the tab is hidden, so it is watched
  const [scrubLetter, setScrubLetter] = useState<string | null>(null);
  const handlers = useRef({ onPlay, onPlayNext });
  handlers.current = { onPlay, onPlayNext };
  useEffect(() => { const t = setTimeout(() => setIntro(false), 900); return () => clearTimeout(t); }, []);

  const filtered = useMemo(() => {
    let list = songs;
    if (onlySaved) list = list.filter((s) => isDownloaded(s.id));
    if (query) {
      const q = query.toLowerCase();
      list = list.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          s.artist?.toLowerCase().includes(q) ||
          s.album?.toLowerCase().includes(q),
      );
    }
    return [...list].sort((a, b) => {
      const av = a[sortBy] ?? "";
      const bv = b[sortBy] ?? "";
      if (typeof av === "string" && typeof bv === "string") return av.localeCompare(bv);
      return av < bv ? -1 : av > bv ? 1 : 0;
    });
  }, [songs, query, sortBy, onlySaved, downloadsVersion()]);

  // Group by first letter when sorted by title
  const letterGroups = useMemo(() => {
    if (sortBy !== "title") return null;
    const groups: { letter: string; startIndex: number }[] = [];
    let last = "";
    filtered.forEach((s, i) => {
      const first = (s.title[0] ?? "#").toUpperCase();
      const letter = /[A-Z]/.test(first) ? first : "#";
      if (letter !== last) {
        groups.push({ letter, startIndex: i });
        last = letter;
      }
    });
    return groups;
  }, [filtered, sortBy]);

  const containerHeight = viewH;
  const startIndex = Math.max(0, Math.floor(scrollTop / ITEM_HEIGHT) - OVERSCAN);
  const endIndex = Math.min(filtered.length, Math.ceil((scrollTop + containerHeight) / ITEM_HEIGHT) + OVERSCAN);
  const visibleSongs = filtered.slice(startIndex, endIndex);

  const handleScroll = useCallback(() => {
    if (containerRef.current) setScrollTop(containerRef.current.scrollTop);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.addEventListener("scroll", handleScroll, { passive: true });
    return () => el.removeEventListener("scroll", handleScroll);
  }, [handleScroll]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => { if (el.clientHeight > 0) setViewH(el.clientHeight); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!contextMenu) return;
    function close() { setContextMenu(null); }
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [contextMenu]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2200);
  }, []);

  const handleMore = useCallback((e: React.MouseEvent, song: SubsonicSong) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const menuW = 170;
    const menuH = 130;
    const x = Math.min(rect.right, window.innerWidth - menuW - 8);
    const y = rect.bottom + menuH > window.innerHeight ? rect.top - menuH - 4 : rect.bottom + 4;
    setContextMenu({ song, x, y });
  }, []);

  const playSong = useCallback((song: SubsonicSong) => handlers.current.onPlay(song), []);
  const swipeNext = useCallback((song: SubsonicSong) => {
    handlers.current.onPlayNext(song);
    showToast(`Play Next: ${song.title}`);
  }, [showToast]);

  // A-Z strip: press or drag on it to jump to a letter.
  const scrubTo = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!letterGroups || !containerRef.current) return;
    const r = e.currentTarget.getBoundingClientRect();
    const f = Math.min(0.999, Math.max(0, (e.clientY - r.top) / r.height));
    const g = letterGroups[Math.floor(f * letterGroups.length)];
    if (!g) return;
    setScrubLetter(g.letter);
    containerRef.current.scrollTop = g.startIndex * ITEM_HEIGHT;
  }, [letterGroups]);

  function handlePlayNext(song: SubsonicSong) {
    onPlayNext(song);
    showToast(`Play Next: ${song.title}`);
    setContextMenu(null);
  }

  function handleRemoveDownload(song: SubsonicSong) {
    setContextMenu(null);
    void removeDownload(song.id);
    showToast(`Removed from device: ${song.title}`);
  }

  function handleRemoveAll() {
    if (!window.confirm(`Remove all ${downloadedCount()} downloaded songs from this device?`)) return;
    cancelQueued();
    void removeAllDownloads();
  }

  // Find which letter badge should appear before a visible item
  function getLetterBadge(globalIndex: number): string | null {
    if (!letterGroups) return null;
    const group = letterGroups.find((g) => g.startIndex === globalIndex);
    return group?.letter ?? null;
  }

  return (
    <div className={styles.wrapper}>
      <div className={styles.header}>
        <h2 className={styles.title} onClick={onTitleTap}>Library</h2>
        <button className={styles.logoutBtn} aria-label="Log out" onClick={() => {
          // Logout handled by parent, but we expose via a custom event
          window.dispatchEvent(new CustomEvent("brook-logout"));
        }}>
          <LogoutIcon size={20} />
        </button>
      </div>

      <div className={styles.searchRow}>
        <label className={styles.searchBox}>
          <SearchIcon size={18} />
          <input
            className={styles.search}
            type="search"
            aria-label="Search songs, artists, albums"
            placeholder="Search songs, artists, albums"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select
          className={styles.sort}
          aria-label="Sort by"
          value={sortBy}
          onChange={(e) => { setSortBy(e.target.value as SortKey); saveSetting("sort", e.target.value); }}
        >
          <option value="title">A-Z</option>
          <option value="artist">Artist</option>
          <option value="album">Album</option>
          <option value="created">Date Added</option>
        </select>
      </div>

      {!online && <p className={styles.offlineNote}>Offline. Showing songs saved on this device.</p>}

      {showNotice && status && onDismissNotice && onRetrySong && (
        <LibraryNotice status={status} onDismiss={onDismissNotice} onRetry={onRetrySong} />
      )}
      {preparingText && (
        <p className={styles.preparing} role="status">
          <span className={styles.preparingDot} aria-hidden="true" />
          {preparingText}
        </p>
      )}
      <div className={styles.countRow}>
        <p className={styles.count}>{filtered.length} {filtered.length === 1 ? "song" : "songs"}</p>
        {downloadsSupported && (
          <div className={styles.dlActions}>
            {online && (
              <button
                className={`${styles.dlChip} ${onlySaved ? styles.dlChipOn : ""}`}
                aria-pressed={onlySaved}
                onClick={() => setOnlySaved((v) => !v)}
              >
                Downloaded{downloadedCount() ? ` ${downloadedCount()}` : ""}
              </button>
            )}
            {downloadedCount() > 0 && <button className={styles.dlChip} onClick={handleRemoveAll}>Remove all</button>}
          </div>
        )}
      </div>

      {filtered.length === 0 && (
        <div className={styles.empty}>
          <NoteIcon size={36} />
          <p>{query ? `No songs match "${query}"` : "Your library is empty"}</p>
        </div>
      )}

      <div className={styles.listWrap}>
        <div className={styles.list} ref={containerRef}>
          <div style={{ height: filtered.length * ITEM_HEIGHT, position: "relative" }}>
            {visibleSongs.map((song, i) => {
              const globalIndex = startIndex + i;
              const st = downloadState(song.id);
              const dl = !st ? null
                : st.status === "queued" ? { text: "Waiting", failed: false }
                : st.status === "downloading" ? { text: `${st.pct}%`, failed: false }
                : { text: st.reason, failed: true };
              return (
                <Row
                  key={song.id}
                  song={song}
                  top={globalIndex * ITEM_HEIGHT}
                  badge={getLetterBadge(globalIndex)}
                  active={song.id === currentSongId}
                  saved={isDownloaded(song.id)}
                  dl={dl}
                  coverSrc={hasArt(song.coverArt) ? coverArtUrl(creds, song.coverArt, "80") : null}
                  introDelay={intro && globalIndex < 14 ? globalIndex * 30 : null}
                  onPlay={playSong}
                  onMore={handleMore}
                  onSwipeNext={swipeNext}
                />
              );
            })}
          </div>
        </div>
        {letterGroups && letterGroups.length > 3 && (
          <div
            className={styles.scrub}
            onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); scrubTo(e); }}
            onPointerMove={(e) => { if (e.buttons) scrubTo(e); }}
            onPointerUp={() => setScrubLetter(null)}
            onPointerCancel={() => setScrubLetter(null)}
            aria-hidden="true"
          >
            {letterGroups.map((g) => <span key={g.letter}>{g.letter}</span>)}
          </div>
        )}
        {scrubLetter && <div className={styles.scrubBubble} aria-hidden="true">{scrubLetter}</div>}
      </div>

      {contextMenu && (
        <div
          className={styles.ctxMenu}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button className={styles.ctxOption} onClick={() => handlePlayNext(contextMenu.song)}>
            <NextIcon size={16} /> Play next
          </button>
          {downloadsSupported && isDownloaded(contextMenu.song.id) && (
            <button className={styles.ctxOption} onClick={() => handleRemoveDownload(contextMenu.song)}>
              <TrashIcon size={16} /> Remove download
            </button>
          )}
        </div>
      )}

      {toast && <div className={styles.toast}>{toast}</div>}
    </div>
  );
}
