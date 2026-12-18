// What the server says about the library: songs not ready yet (hidden), how many are being
// prepared, songs stuck for 3 days or broken, and songs that failed to play this week.
import type { SubsonicSong } from "./subsonic";

export interface StuckSong {
  id: string;
  title: string;
  artist: string;
  since: number;        // unix seconds: when the server first saw the file
  stage: string;        // waiting | analysing | play-check | covers | failed
  error: string | null; // in plain words
}

export interface PlayFailure {
  id: string;
  title: string;
  count: number;
  last: number;
}

export interface LibraryStatus {
  hidden: string[];
  preparing: number;
  stuck: StuckSong[];
  play_failures: PlayFailure[];
}

// No status (the server didn't answer): show every song, as before.
export function visibleSongs(songs: SubsonicSong[], status: LibraryStatus | null): SubsonicSong[] {
  if (!status || status.hidden.length === 0) return songs;
  const hidden = new Set(status.hidden);
  return songs.filter((s) => !hidden.has(s.id));
}

export function preparingLabel(n: number): string | null {
  if (n <= 0) return null;
  return n === 1 ? "1 new song getting ready" : `${n} new songs getting ready`;
}

// The notice (stuck songs, failed plays) shows once per app open; Dismiss hides it until the next open.
export function shouldShowNotice(o: { status: LibraryStatus | null; dismissedAt: number | null; openedAt: number }): boolean {
  const s = o.status;
  if (!s || (s.stuck.length === 0 && s.play_failures.length === 0)) return false;
  return o.dismissedAt === null || o.dismissedAt < o.openedAt;
}

// An "open" is a page load, or coming back after more than 30 minutes away.
export const REOPEN_AFTER_MS = 30 * 60_000;

export function nextOpenedAt(prev: number, hiddenForMs: number, now: number): number {
  return hiddenForMs > REOPEN_AFTER_MS ? now : prev;
}

const STAGE_WORDS: Record<string, string> = {
  waiting: "waiting its turn",
  analysing: "stuck while analysing",
  "play-check": "stuck in the play check",
  covers: "stuck fetching covers",
  failed: "it failed",
};

// "Waiting 3 days · the file is damaged". `nowS` in unix seconds.
export function stuckLine(s: StuckSong, nowS: number): string {
  const days = Math.floor((nowS - s.since) / 86400);
  const waited = days < 1 ? "Waiting less than a day" : `Waiting ${days} ${days === 1 ? "day" : "days"}`;
  return `${waited} · ${s.error ?? STAGE_WORDS[s.stage] ?? s.stage}`;
}

// Retry found the file deleted: drop it from the notice now (the server forgets it at its next scan).
export function dropStuck(status: LibraryStatus | null, id: string): LibraryStatus | null {
  return status && { ...status, stuck: status.stuck.filter((s) => s.id !== id) };
}
