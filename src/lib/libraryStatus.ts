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
