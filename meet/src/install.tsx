// U-Meet'ni kompyuterga ilova sifatida o'rnatish (Chrome/Edge: ish stoli va Start menyusida belgi, alohida oyna).
import { useEffect, useState } from "react";
import { Icon } from "./icons";

let deferred: any = null;
const subs = new Set<() => void>();
const notify = () => subs.forEach((f) => f());
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferred = e;
  notify();
});
window.addEventListener("appinstalled", () => {
  deferred = null;
  notify();
});

export const isInstalledApp = () => window.matchMedia("(display-mode: standalone)").matches || window.matchMedia("(display-mode: window-controls-overlay)").matches;

export function registerServiceWorker() {
  if ("serviceWorker" in navigator) window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => undefined));
}

export function InstallButton({ compact }: { compact?: boolean }) {
  const [, force] = useState(0);
  useEffect(() => {
    const f = () => force((x) => x + 1);
    subs.add(f);
    return () => void subs.delete(f);
  }, []);
  if (isInstalledApp() || !deferred) return null;
  const install = async () => {
    const e = deferred;
    deferred = null;
    notify();
    e.prompt();
    await e.userChoice.catch(() => undefined);
  };
  return (
    <button className={"install-btn" + (compact ? " compact" : "")} onClick={install}>
      <Icon name="download" tone="cyan" size={compact ? 20 : 28} />
      <span>
        <b>Kompyuterga o‘rnatish</b>
        {!compact && <small>U-Meet ish stolida alohida ilova bo‘lib ochiladi</small>}
      </span>
    </button>
  );
}
