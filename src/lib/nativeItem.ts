import type { SubsonicCredentials, SubsonicSong } from "./subsonic";
import { coverArtUrl, streamUrl } from "./subsonic";
import { transcodeFor, type Quality, type StreamFormat } from "./quality";
import type { NativeItem } from "./native";
import { loudnessTrimDb } from "./dj";
import { hasArt } from "./coverArt";

// The native player has no page to resolve against: a relative URL (the dev server) needs the origin.
function absolute(url: string): string {
  try { return new URL(url, window.location.href).href; } catch { return url; }
}

export function toNativeItem(
  song: SubsonicSong,
  creds: SubsonicCredentials,
  quality: Quality,
  format: StreamFormat,
  // Saved on the phone: play the saved original (same cache key as the download), never a transcode.
  downloaded = false,
  lufs?: number | null,
): NativeItem {
  const transcode = downloaded ? null : transcodeFor(song, quality, format);
  return {
    id: song.id,
    title: song.title,
    artist: song.artist ?? "",
    album: song.album ?? "",
    url: absolute(streamUrl(creds, song.id, transcode)),
    // tc2: copies cached under "tc:" may hold a guessed length; the new prefix ignores them.
    cacheKey: transcode ? `tc2:${song.id}|${transcode.format}|${transcode.maxBitRate}` : `orig:${song.id}`,
    prefetch: transcode !== null && !downloaded,
    gainDb: loudnessTrimDb(lufs, song.replayGain),
    artUrl: hasArt(song.coverArt) ? absolute(coverArtUrl(creds, song.coverArt, "512")) : null,
    durationMs: Math.round((song.duration || 0) * 1000),
  };
}
