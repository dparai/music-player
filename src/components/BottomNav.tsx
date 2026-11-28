import { useFastTap } from "@/lib/fastTap";
import { DiscIcon, LibraryIcon } from "./icons";
import styles from "./BottomNav.module.css";

export type View = "nowplaying" | "library";

interface Props {
  active: View;
  onChange: (view: View) => void;
}

export function BottomNav({ active, onChange }: Props) {
  const toNow = useFastTap(() => onChange("nowplaying"));
  const toLib = useFastTap(() => onChange("library"));
  return (
    <nav className={styles.nav} aria-label="Main">
      <button
        className={`${styles.item} ${active === "nowplaying" ? styles.active : ""}`}
        {...toNow}
        aria-current={active === "nowplaying" ? "page" : undefined}
      >
        <DiscIcon size={24} />
        Now Playing
      </button>
      <button
        className={`${styles.item} ${active === "library" ? styles.active : ""}`}
        {...toLib}
        aria-current={active === "library" ? "page" : undefined}
      >
        <LibraryIcon size={24} />
        Library
      </button>
    </nav>
  );
}
