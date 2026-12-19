import { vinylTint } from "@/lib/coverArt";
import styles from "./VinylArt.module.css";

const GROOVES = [44, 41, 38, 35, 32, 29, 26, 23];

// A vinyl record in place of a cover: for songs with no art, so nothing is downloaded.
// `seed` (the song id) picks the label colour, so songs without art don't all look alike.
export function VinylArt({ seed, className }: { seed: string; className?: string }) {
  const tint = vinylTint(seed);
  return (
    <svg
      className={`${styles.vinyl} ${className ?? ""}`}
      viewBox="0 0 100 100"
      preserveAspectRatio="xMidYMid slice"
      role="img"
      aria-label="No cover art"
    >
      <rect width="100" height="100" fill="#16161c" />
      <circle cx="50" cy="50" r="47" fill="#0b0b0f" />
      {GROOVES.map((r) => (
        <circle key={r} cx="50" cy="50" r={r} fill="none" stroke="#24242c" strokeWidth="0.6" />
      ))}
      <path d="M22 30 A34 34 0 0 1 46 16.5" fill="none" stroke="rgba(255,255,255,0.14)" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="50" cy="50" r="15" fill={tint} />
      <circle cx="50" cy="50" r="11" fill="none" stroke="rgba(0,0,0,0.18)" strokeWidth="0.6" />
      <circle cx="50" cy="50" r="2" fill="#0b0b0f" />
    </svg>
  );
}
