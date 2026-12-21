// Og'zaki vazifalarni baholash (2-avlod) uchun yordamchi qismlar: ovozni tozalash, jimliklarni (pauzalarni) o'lchash
// va videodan kadr olish. AI chaqiruvlari classroom-tasks.ts da; bu fayl faqat ffmpeg bilan ishlaydi.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Shovqinni kamaytirish va ovoz balandligini tenglash. Jimlik o'lchovi normallashdan OLDIN (shovqin ko'tarilmasin). */
const FILTERS = [
  "highpass=f=80,lowpass=f=7600,afftdn=nf=-25,silencedetect=noise=-40dB:d=1.2,loudnorm=I=-18:TP=-2:LRA=11",
  // Eski ffmpeg'da afftdn bo'lmasa:
  "highpass=f=80,lowpass=f=7600,silencedetect=noise=-40dB:d=1.2,loudnorm=I=-18:TP=-2:LRA=11",
];

function ffmpeg(args: string[], timeoutMs = 120_000): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    let stderr = "";
    let child;
    try {
      child = spawn(process.env.FFMPEG_PATH || "ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    } catch {
      return resolve({ code: -1, stderr: "" });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref?.();
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-200_000)));
    child.on("error", () => (clearTimeout(timer), resolve({ code: -1, stderr })));
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, stderr })));
  });
}

export type Silence = { start: number; end: number };
export type PreparedAudio = { data: Buffer; mime: string; duration: number; silences: Silence[] };

export function extOf(mime: string | null | undefined) {
  const m = String(mime || "");
  return m.includes("mp4") || m.includes("m4a") || m.includes("aac") ? "mp4" : m.includes("ogg") ? "ogg" : m.includes("mpeg") ? "mp3" : m.includes("wav") ? "wav" : "webm";
}

/** ffmpeg chiqishidan oxirgi «time=» (MediaRecorder WebM'da «Duration» ko'pincha N/A). */
export function parseDuration(stderr: string) {
  const times = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  const last = times.at(-1);
  if (last) return Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
  const d = stderr.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  return d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
}

export function parseSilences(stderr: string, duration: number): Silence[] {
  const out: Silence[] = [];
  let open: number | null = null;
  for (const m of stderr.matchAll(/silence_(start|end): (-?\d+(?:\.\d+)?)/g)) {
    const v = Math.max(0, Number(m[2]));
    if (m[1] === "start") open = v;
    else if (open !== null) (out.push({ start: open, end: v }), (open = null));
  }
  if (open !== null && duration > open) out.push({ start: open, end: duration });
  return out;
}

/** Yozuvdan (video yoki audio) toza 16 kHz mono WAV va jimliklar ro'yxati. WAV — matnga o'girish ham, harakatlarni tinglash ham qabul qiladi. Bo'lmasa — null. */
export async function prepareAudio(input: Buffer, mime: string | null | undefined): Promise<PreparedAudio | null> {
  if (!input?.length) return null;
  const dir = await mkdtemp(join(tmpdir(), "grade-"));
  try {
    const src = join(dir, "in." + extOf(mime));
    const out = join(dir, "clean.wav");
    await writeFile(src, input);
    for (const af of FILTERS) {
      const { code, stderr } = await ffmpeg(["-hide_banner", "-y", "-i", src, "-vn", "-ac", "1", "-ar", "16000", "-af", af, "-c:a", "pcm_s16le", out]);
      if (code === -1) return null; // ffmpeg yo'q
      if (code !== 0) continue;
      const data = await readFile(out).catch(() => null);
      if (!data || data.length < 2000) return null;
      const duration = parseDuration(stderr);
      return { data, mime: "audio/wav", duration, silences: parseSilences(stderr, duration) };
    }
    return null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type PauseInfo = { speech: number; long: number; veryLong: number; longest: number; list: { at: number; sec: number }[] };

/** Gap orasidagi uzun jimliklar: boshidagi va oxiridagi jimlik hisobga olinmaydi. 2 s+ — uzun, 4 s+ — juda uzun. */
export function analyzePauses(silences: Silence[], duration: number): PauseInfo | null {
  if (!(duration > 0)) return null;
  let start = 0, end = duration;
  const lead = silences.find((s) => s.start <= 0.3);
  if (lead) start = lead.end;
  const tail = [...silences].reverse().find((s) => s.end >= duration - 0.3);
  if (tail && tail !== lead) end = tail.start;
  if (end - start < 0.5) return { speech: 0, long: 0, veryLong: 0, longest: 0, list: [] };
  const inner = silences.filter((s) => s.start > start + 0.05 && s.end < end - 0.05);
  const silent = inner.reduce((a, s) => a + (s.end - s.start), 0);
  const list = inner.filter((s) => s.end - s.start >= 2).map((s) => ({ at: Math.round(s.start * 10) / 10, sec: Math.round((s.end - s.start) * 10) / 10 }));
  return {
    speech: Math.round((end - start - silent) * 10) / 10,
    long: list.length,
    veryLong: list.filter((p) => p.sec >= 4).length,
    longest: list.reduce((a, p) => Math.max(a, p.sec), 0),
    list: list.slice(0, 20),
  };
}

/** Pauzalar bahosi (0–100): har uzun to'xtalish −15, juda uzuni yana −10, gapni qaytadan boshlash −8 (3 tagacha). */
export function fluencyScore(p: PauseInfo | null, repeats = 0) {
  if (!p) return null;
  return Math.max(0, Math.min(100, 100 - 15 * p.long - 10 * p.veryLong - 8 * Math.min(3, Math.max(0, repeats))));
}

/** Videodan berilgan soniyalardagi kadrlar (uzun tomoni 480px, JPEG). */
export async function extractFrames(video: Buffer, mime: string | null | undefined, times: number[]): Promise<{ t: number; jpg: Buffer }[]> {
  if (!video?.length || !times.length) return [];
  const dir = await mkdtemp(join(tmpdir(), "frames-"));
  try {
    const src = join(dir, "in." + extOf(mime));
    await writeFile(src, video);
    const out: { t: number; jpg: Buffer }[] = [];
    for (const [i, t] of times.entries()) {
      const file = join(dir, `f${i}.jpg`);
      const { code } = await ffmpeg(
        ["-hide_banner", "-loglevel", "error", "-y", "-ss", t.toFixed(2), "-i", src, "-frames:v", "1", "-vf", "scale='if(gte(iw,ih),480,-2)':'if(gte(iw,ih),-2,480)'", "-q:v", "5", file],
        30_000,
      );
      if (code === -1) return out;
      const jpg = code === 0 ? await readFile(file).catch(() => null) : null;
      if (jpg && jpg.length > 800) out.push({ t: Math.round(t * 10) / 10, jpg });
    }
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Qaysi soniyalardan kadr olinadi: tekis taqsimot + kamera «ko'z olib qochdi» degan paytlar. */
export function frameTimes(duration: number, events: { t: number; kind?: string }[] = []) {
  if (!(duration > 1)) return [];
  const n = Math.min(10, Math.max(4, Math.round(duration / 4)));
  const times = Array.from({ length: n }, (_, i) => ((i + 0.5) * duration) / n);
  for (const e of events.slice(0, 8)) if (e.t > 0 && e.t < duration) times.push(Math.min(duration - 0.2, e.t + 0.4));
  times.sort((a, b) => a - b);
  const out: number[] = [];
  for (const t of times) if (!out.length || t - out[out.length - 1] >= 1.5) out.push(t);
  return out.slice(0, 14);
}
