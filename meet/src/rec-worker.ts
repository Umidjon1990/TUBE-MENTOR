// Yozuvni brauzerning ichki diskiga (OPFS) to'g'ridan-to'g'ri yozadi.
// Sahifa yopilib qolsa ham yozilgan qism saqlanib qoladi va keyin yuklab olinadi.
let handle: any = null;
let offset = 0;
let sinceFlush = 0;

self.onmessage = async (e: MessageEvent) => {
  const m = e.data;
  try {
    if (m.type === "open") {
      const dir = await (navigator as any).storage.getDirectory();
      const file = await dir.getFileHandle(m.name, { create: true });
      handle = await file.createSyncAccessHandle();
      offset = handle.getSize();
      (self as any).postMessage({ type: "opened" });
    } else if (m.type === "write" && handle) {
      const buf = new Uint8Array(m.buffer);
      offset += handle.write(buf, { at: offset });
      sinceFlush += buf.byteLength;
      if (sinceFlush > 4 * 1024 * 1024) {
        handle.flush();
        sinceFlush = 0;
      }
      (self as any).postMessage({ type: "written", bytes: offset });
    } else if (m.type === "close" && handle) {
      handle.flush();
      handle.close();
      handle = null;
      (self as any).postMessage({ type: "closed", bytes: offset });
    }
  } catch (err: any) {
    (self as any).postMessage({ type: "error", message: String(err?.message || err) });
  }
};
