// Brauzerdagi xatolarni serverga yuboradi — Railway jurnalida ko'rinadi.
let sent = 0;
export function reportError(error: unknown, where = "window") {
  if (sent++ > 20) return;
  const e = error as any;
  const body = JSON.stringify({
    where,
    message: String(e?.message || e).slice(0, 500),
    stack: String(e?.stack || "").slice(0, 2000),
    url: location.pathname,
    ua: navigator.userAgent.slice(0, 200),
  });
  try {
    navigator.sendBeacon?.("/api/client-error", new Blob([body], { type: "text/plain" })) || fetch("/api/client-error", { method: "POST", body, keepalive: true });
  } catch {
    /* jim */
  }
}
export function installErrorReporting() {
  window.addEventListener("error", (ev) => reportError(ev.error || ev.message));
  window.addEventListener("unhandledrejection", (ev) => reportError(ev.reason, "promise"));
}
