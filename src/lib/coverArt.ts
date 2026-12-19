// Navidrome gives a song with no embedded art a cover id that ends in "_0" (its update time is 0)
// and answers it with a 300 KB placeholder at every size. Brook draws a vinyl record instead.
export function hasArt(coverArt: string | undefined | null): coverArt is string {
  return !!coverArt && !/_0$/.test(coverArt);
}

// Record label colours: soft, and readable on the dark disc.
export const VINYL_TINTS = ["#7F77DD", "#1D9E75", "#D85A30", "#D4537E", "#378ADD", "#BA7517"] as const;

export function vinylTint(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return VINYL_TINTS[Math.abs(h) % VINYL_TINTS.length]!;
}
