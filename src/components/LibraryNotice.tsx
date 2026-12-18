import { useState } from "react";
import { AlertIcon } from "./icons";
import { stuckLine, type LibraryStatus } from "@/lib/libraryStatus";
import styles from "./LibraryNotice.module.css";

// Shown at the top of the Library once per app open: new songs stuck for 3 days (or broken), and
// songs that failed to play this week.
export function LibraryNotice({ status, onDismiss, onRetry }: {
  status: LibraryStatus;
  onDismiss: () => void;
  onRetry: (id: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const now = Date.now() / 1000;
  const { stuck, play_failures: fails } = status;
  const retry = async (id: string) => {
    setBusy(id);
    try { await onRetry(id); } finally { setBusy(null); }
  };
  return (
    <section className={styles.card} role="alert" aria-label="Library notice">
      <AlertIcon size={18} />
      <div className={styles.body}>
        {stuck.length > 0 && (
          <>
            <p className={styles.head}>{stuck.length === 1 ? "A new song is stuck" : `${stuck.length} new songs are stuck`}</p>
            <ul className={styles.list}>
              {stuck.map((s) => (
                <li key={s.id} className={styles.item}>
                  <div className={styles.text}>
                    <span className={styles.song}>{s.title}{s.artist ? ` · ${s.artist}` : ""}</span>
                    <span className={styles.why}>{stuckLine(s, now)}</span>
                  </div>
                  <button className={styles.retry} onClick={() => void retry(s.id)} disabled={busy === s.id}>
                    {busy === s.id ? "Retrying…" : "Retry now"}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        {fails.length > 0 && (
          <>
            <p className={styles.head}>
              {fails.length === 1 ? "1 song failed to play this week" : `${fails.length} songs failed to play this week`}
            </p>
            <p className={styles.why}>{fails.map((f) => f.title || "Unknown song").join(", ")}</p>
          </>
        )}
        <div className={styles.actions}>
          <button className={styles.dismiss} onClick={onDismiss}>Dismiss</button>
        </div>
      </div>
    </section>
  );
}
