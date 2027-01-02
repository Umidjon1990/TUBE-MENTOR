// Darsni o'qituvchining kompyuterida yozish (server protsessori band bo'lmaydi).
// Video: ekran ulashish (bo'lmasa — o'qituvchi kamerasi). Ovoz: hamma ishtirokchilar aralashmasi.
// Manba almashsa ham (ekran → kamera) bitta fayl davom etadi: MediaStreamTrackGenerator orqali.

import { copyToFolder, getFolder } from "./savefolder";

export type RecState = "idle" | "recording" | "paused" | "saving";

export function recorderSupport(): string | null {
  const w = window as any;
  if (!w.MediaRecorder) return "Bu brauzer yozib olishni qo‘llamaydi";
  if (!w.MediaStreamTrackGenerator || !w.MediaStreamTrackProcessor) return "Yozib olish uchun kompyuterda Google Chrome yoki Microsoft Edge kerak";
  if (!navigator.storage?.getDirectory) return "Brauzer xotirasi (OPFS) mavjud emas";
  return null;
}

// MP4 (H.264) — hamma joyda ochiladi (Windows, telefon, Telegram), hajmi kichik, matn tiniq;
// davomiylik yoziladi, videoni oldinga-orqaga surish ishlaydi. Eski brauzerda — WebM VP9.
const MIMES = [
  "video/mp4;codecs=avc1.640028,mp4a.40.2",
  "video/mp4;codecs=avc1,mp4a.40.2",
  "video/mp4;codecs=avc1,opus",
  "video/mp4;codecs=vp9,opus",
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm",
];
function pickMime() {
  for (const m of MIMES) if (MediaRecorder.isTypeSupported(m)) return m;
  return "";
}
export type Saved = { where: "folder" | "downloads"; name: string; folder?: string };

export class LessonRecorder {
  state: RecState = "idle";
  bytes = 0;
  fileName = "";
  onChange: () => void = () => {};
  private ctx?: AudioContext;
  private dest?: MediaStreamAudioDestinationNode;
  private audio = new Map<string, MediaStreamAudioSourceNode>();
  private gen?: any;
  private pipe?: { abort: AbortController; clone: MediaStreamTrack; id: string; done: Promise<unknown> };
  private rec?: MediaRecorder;
  private worker?: Worker;
  private chain: Promise<void> = Promise.resolve();
  private pendingVideo: MediaStreamTrack | null = null;

  async start(title: string) {
    const unsupported = recorderSupport();
    if (unsupported) throw new Error(unsupported);
    const w = window as any;
    this.ctx = new AudioContext();
    await this.ctx.resume();
    this.dest = this.ctx.createMediaStreamDestination();
    // Jimjitlikda ham ovoz yo'lagi uzluksiz bo'lishi uchun nol ovozli manba.
    const silent = this.ctx.createConstantSource();
    silent.offset.value = 0;
    silent.connect(this.dest);
    silent.start();
    this.gen = new w.MediaStreamTrackGenerator({ kind: "video" });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-");
    const safe = title.replace(/[^\p{L}\p{N}\- ]+/gu, "").trim().replace(/\s+/g, "-").slice(0, 40) || "dars";
    const mime = pickMime();
    this.fileName = `dars-${safe}-${stamp}.${mime.startsWith("video/mp4") ? "mp4" : "webm"}`;
    this.worker = new Worker(new URL("./rec-worker.ts", import.meta.url), { type: "module" });
    await new Promise<void>((resolve, reject) => {
      this.worker!.onmessage = (e) => {
        if (e.data.type === "opened") resolve();
        if (e.data.type === "error") reject(new Error(e.data.message));
      };
      this.worker!.postMessage({ type: "open", name: this.fileName });
    });
    this.worker.onmessage = (e) => {
      if (e.data.type === "written") {
        this.bytes = e.data.bytes;
        this.onChange();
      }
    };
    if (this.pendingVideo) this.setVideo(this.pendingVideo);
    const stream = new MediaStream([this.gen, this.dest.stream.getAudioTracks()[0]]);
    // 1,5 Mbit/s — yuqori chegara: PDF kabi kam o'zgaradigan ekranda kodek ancha kam ishlatadi (~0,4–0,6 Mbit/s).
    this.rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1_500_000, audioBitsPerSecond: 128_000 });
    this.rec.ondataavailable = (e) => {
      if (!e.data.size) return;
      const blob = e.data;
      this.chain = this.chain.then(async () => {
        const buffer = await blob.arrayBuffer();
        this.worker?.postMessage({ type: "write", buffer }, [buffer]);
      });
    };
    this.rec.start(3000);
    this.state = "recording";
    this.onChange();
  }

  /** Video manbasi: ekran ulashish yoki kamera (null — oxirgi kadr qoladi). */
  setVideo(track: MediaStreamTrack | null) {
    this.pendingVideo = track;
    if (!this.gen) return;
    const wanted = track && track.readyState !== "ended" ? track : null;
    if ((this.pipe?.id || null) === (wanted?.id || null)) return;
    const gen = this.gen;
    // Oldingi ulanish to'liq bo'shatilgach (writable qulfi ochilgach) yangisini boshlaymiz.
    this.videoChain = this.videoChain.then(async () => {
      if (this.pipe) {
        this.pipe.abort.abort();
        await this.pipe.done;
        this.pipe.clone.stop();
        this.pipe = undefined;
      }
      if (!wanted || this.gen !== gen) return;
      const w = window as any;
      const clone = wanted.clone();
      const abort = new AbortController();
      const processor = new w.MediaStreamTrackProcessor({ track: clone });
      const done = processor.readable.pipeTo(gen.writable, { preventClose: true, preventAbort: true, signal: abort.signal }).catch(() => undefined);
      this.pipe = { abort, clone, id: wanted.id, done };
    });
  }
  private videoChain: Promise<void> = Promise.resolve();

  addAudio(id: string, track: MediaStreamTrack) {
    if (!this.ctx || !this.dest || this.audio.has(id)) return;
    const node = this.ctx.createMediaStreamSource(new MediaStream([track]));
    node.connect(this.dest);
    this.audio.set(id, node);
  }
  removeAudio(id: string) {
    this.audio.get(id)?.disconnect();
    this.audio.delete(id);
  }
  syncAudio(tracks: Map<string, MediaStreamTrack>) {
    for (const id of [...this.audio.keys()]) if (!tracks.has(id)) this.removeAudio(id);
    for (const [id, t] of tracks) this.addAudio(id, t);
  }

  pause() {
    if (this.rec?.state === "recording") {
      this.rec.requestData();
      this.rec.pause();
      this.state = "paused";
      this.onChange();
    }
  }
  resume() {
    if (this.rec?.state === "paused") {
      this.rec.resume();
      this.state = "recording";
      this.onChange();
    }
  }

  /** To'xtatadi, faylni yopadi va tanlangan papkaga (bo'lmasa "Yuklab olinganlar"ga) saqlaydi. */
  async stop(): Promise<Saved | null> {
    if (!this.rec || this.state === "idle" || this.state === "saving") return null;
    this.state = "saving";
    this.onChange();
    const done = new Promise<void>((r) => (this.rec!.onstop = () => r()));
    this.rec.stop();
    await done;
    await this.chain;
    await new Promise<void>((resolve) => {
      this.worker!.onmessage = (e) => {
        if (e.data.type === "closed" || e.data.type === "error") resolve();
      };
      this.worker!.postMessage({ type: "close" });
    });
    this.worker?.terminate();
    await this.videoChain;
    if (this.pipe) {
      this.pipe.abort.abort();
      await this.pipe.done;
      this.pipe.clone.stop();
    }
    this.pipe = undefined;
    this.gen?.stop?.();
    this.gen = undefined;
    for (const id of [...this.audio.keys()]) this.removeAudio(id);
    await this.ctx?.close().catch(() => undefined);
    const name = this.fileName;
    const saved = await deliverSaved(name);
    this.state = "idle";
    this.onChange();
    return saved;
  }
}

/* ---------- Brauzer xotirasidagi yozuvlar ---------- */
export async function listSaved(): Promise<{ name: string; size: number; modified: number }[]> {
  if (!navigator.storage?.getDirectory) return [];
  const dir: any = await navigator.storage.getDirectory();
  const out = [];
  for await (const [name, h] of dir.entries()) {
    if (h.kind !== "file" || !name.startsWith("dars-")) continue;
    const f = await h.getFile();
    out.push({ name, size: f.size, modified: f.lastModified });
  }
  return out.sort((a, b) => b.modified - a.modified);
}
export async function downloadSaved(name: string) {
  const dir: any = await navigator.storage.getDirectory();
  const file = await (await dir.getFileHandle(name)).getFile();
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
/** Brauzer ichki diskidagi yozuvni papkaga ko'chiradi (so'ng ichkaridan o'chiradi) yoki yuklab beradi. */
export async function deliverSaved(name: string): Promise<Saved> {
  const folder = await getFolder();
  if (folder) {
    const dir: any = await navigator.storage.getDirectory();
    const file = await (await dir.getFileHandle(name)).getFile();
    if (await copyToFolder(folder, name, file)) {
      await dir.removeEntry(name).catch(() => undefined);
      return { where: "folder", name, folder: folder.name };
    }
  }
  await downloadSaved(name);
  return { where: "downloads", name };
}
export async function deleteSaved(name: string) {
  const dir: any = await navigator.storage.getDirectory();
  await dir.removeEntry(name);
}
export const mb = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${Math.round(b / 1e6)} MB`);
