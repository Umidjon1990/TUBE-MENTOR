// Yozuvlarni o'qituvchi tanlagan kompyuter papkasiga saqlash (File System Access API, Chrome/Edge).
// Papka tanlanmagan bo'lsa — odatdagidek "Yuklab olinganlar" papkasiga tushadi.

const DB = "umeet";
const STORE = "kv";
const KEY = "rec-folder";

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function kv<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const req = fn(d.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
  });
}

export const folderSupported = () => typeof (window as any).showDirectoryPicker === "function";

export async function getFolder(): Promise<any | null> {
  if (!folderSupported()) return null;
  return (await kv<any>("readonly", (s) => s.get(KEY)).catch(() => null)) || null;
}

/** Papka tanlash oynasini ochadi (tugma bosilganda chaqiriladi). */
export async function pickFolder(): Promise<any | null> {
  try {
    const h = await (window as any).showDirectoryPicker({ id: "umeet-recordings", mode: "readwrite", startIn: "videos" });
    await kv("readwrite", (s) => s.put(h, KEY));
    return h;
  } catch {
    return null; // bekor qilindi
  }
}

export async function forgetFolder() {
  await kv("readwrite", (s) => s.delete(KEY)).catch(() => undefined);
}

/** Yozishga ruxsat borligini tekshiradi; kerak bo'lsa so'raydi (faqat foydalanuvchi bosganda ishlaydi). */
export async function ensurePermission(h: any, ask: boolean): Promise<boolean> {
  try {
    const opts = { mode: "readwrite" };
    if ((await h.queryPermission(opts)) === "granted") return true;
    if (!ask) return false;
    return (await h.requestPermission(opts)) === "granted";
  } catch {
    return false;
  }
}

/** Faylni papkaga ko'chiradi. Muvaffaqiyatli bo'lsa true. */
export async function copyToFolder(h: any, name: string, file: File): Promise<boolean> {
  try {
    if (!(await ensurePermission(h, false))) return false;
    const fh = await h.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await file.stream().pipeTo(w);
    return true;
  } catch {
    return false;
  }
}
