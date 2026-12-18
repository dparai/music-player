import type { SubsonicSong, SubsonicCredentials } from "@/lib/subsonic";
import { coverArtUrl } from "@/lib/subsonic";
import { CoverImg } from "./CoverImg";
import { VinylArt } from "./VinylArt";
import { hasArt } from "@/lib/coverArt";
import { useFastTap } from "@/lib/fastTap";
import { PlayIcon, PauseIcon, SpinnerIcon } from "./icons";
import styles from "./MiniPlayer.module.css";

interface Props {
  song: SubsonicSong;
  creds: SubsonicCredentials;
  playing: boolean;
  loading: boolean; // the server is preparing the song at the chosen quality
  progress: number;
  onToggle: () => void;
  onClick: () => void;
}

export function MiniPlayer({ song, creds, playing, loading, progress, onToggle, onClick }: Props) {
  const tap = useFastTap(onClick, true);
  return (
    <div
      className={styles.bar}
      role="button"
      tabIndex={0}
      aria-label={`Open player: ${song.title}`}
      {...tap}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onClick();
        }
      }}
    >
      {hasArt(song.coverArt) ? (
        <CoverImg className={styles.art} src={coverArtUrl(creds, song.coverArt, "96")} />
      ) : (
        <VinylArt seed={song.id} className={styles.art} />
      )}
      <div className={styles.info}>
        <div className={styles.title}>{song.title}</div>
        <div className={styles.artist}>{song.artist ?? "Unknown artist"}</div>
      </div>
      <button
        className={styles.playBtn}
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
        aria-label={loading ? "Loading song" : playing ? "Pause" : "Play"}
        aria-busy={loading}
      >
        {loading ? <SpinnerIcon size={22} /> : playing ? <PauseIcon size={22} /> : <PlayIcon size={22} />}
      </button>
      <div className={styles.progress} style={{ transform: `scaleX(${progress})` }} />
    </div>
  );
}
