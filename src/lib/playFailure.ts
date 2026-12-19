// When the web player tells the server a song failed to play (the Library notice shows it for a week).
// Only errors that say the song itself is bad: a decode failure (3) or a source the browser can't
// play (4). Not network errors (2), not while offline, and not in the first seconds after the page
// comes back (an unlocked phone's network is often not ready yet).
export const SETTLE_AFTER_VISIBLE_MS = 15_000;

export function shouldReportWebError(o: { code: number | undefined; online: boolean; msSinceVisible: number }): boolean {
  return (o.code === 3 || o.code === 4) && o.online && o.msSinceVisible >= SETTLE_AFTER_VISIBLE_MS;
}
