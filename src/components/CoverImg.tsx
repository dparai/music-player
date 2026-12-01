import { useEffect, useRef, useState } from "react";

// An <img> that recovers from failed loads. After the phone is unlocked the
// network is often not back yet, so cover requests fail once; the browser never
// retries a failed <img>, which left blank covers until a restart. Retry with
// backoff, and again whenever the app becomes visible or the network returns.
const MAX_RETRIES = 4;

export function CoverImg({ src, className, loadedClass, onSettled }: {
  src: string;
  className?: string;
  loadedClass?: string;
  onSettled?: (el: HTMLImageElement) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const tries = useRef(0);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    tries.current = 0;
    setFailed(false);
    setAttempt(0);
  }, [src]);

  useEffect(() => {
    if (!failed) return;
    const retryNow = () => {
      if (document.hidden) return;
      window.clearTimeout(timer.current);
      setFailed(false);
      setAttempt((n) => n + 1);
    };
    document.addEventListener("visibilitychange", retryNow);
    window.addEventListener("online", retryNow);
    window.addEventListener("focus", retryNow);
    return () => {
      document.removeEventListener("visibilitychange", retryNow);
      window.removeEventListener("online", retryNow);
      window.removeEventListener("focus", retryNow);
    };
  }, [failed]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  function onError() {
    if (tries.current < MAX_RETRIES) {
      tries.current += 1;
      timer.current = window.setTimeout(() => setAttempt((n) => n + 1), 600 * 2 ** tries.current);
    } else {
      setFailed(true); // wait for visibility / network to come back
    }
  }

  // A cache-busting param only on retries, so the first load still hits the HTTP cache.
  const url = attempt === 0 ? src : `${src}${src.includes("?") ? "&" : "?"}r=${attempt}`;

  return (
    <img
      key={attempt}
      className={className}
      src={url}
      alt=""
      decoding="async"
      ref={(img) => { if (img?.complete && img.naturalWidth > 0 && loadedClass) img.classList.add(loadedClass); }}
      onLoad={(e) => { if (loadedClass) e.currentTarget.classList.add(loadedClass); onSettled?.(e.currentTarget); }}
      onError={onError}
    />
  );
}
