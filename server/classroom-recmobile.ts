// Dars yozuvining telefonga mos nusxasi. Zoom MP4 ko'pincha 1080p, lekin sarlavhasida «H.264 level 3.1» deb yozilgan —
// iPhone (Safari) bunday faylni ochmay, cheksiz yuklanib turadi. Shu sababli har bir yozuv fonda bir marta
// 720p, H.264 Main 4.0, AAC mono, «faststart» ko'rinishiga o'tkaziladi va o'quvchiga shu nusxa beriladi.
// ffmpeg bo'lmasa yoki xato bo'lsa — asl yozuv beriladi (hech narsa buzilmaydi).
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pool } from "./db";
import { classStore } from "./class-storage";

const queue: string[] = [];
let running = false;

/** O'quvchiga beriladigan yozuv kaliti: telefon nusxasi tayyor bo'lsa — u, aks holda asl. */
export const playableKey = (s: { recording_key: string | null; recording_mobile_key?: string | null; recording_mobile_state?: string | null }) =>
  s.recording_mobile_state === "ready" && s.recording_mobile_key ? s.recording_mobile_key : s.recording_key;

export function enqueueMobile(sessionId: string) {
  if (!queue.includes(sessionId)) queue.push(sessionId);
  void pump();
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const id = queue.shift()!;
      await makeMobile(id).catch((e) => console.error("[rec-mobile]", id, e?.message || e));
    }
  } finally {
    running = false;
  }
}

function ffmpeg(args: string[]) {
  return new Promise<void>((ok, no) => {
    const child = spawn(process.env.FFMPEG_PATH || "ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    child.on("error", no);
    child.on("close", (code) => (code === 0 ? ok() : no(new Error(`ffmpeg ${code}: ${err.trim().slice(-400)}`))));
  });
}

export async function makeMobile(sessionId: string) {
  const s = (await pool.query("SELECT id,group_id,recording_key,recording_state,recording_mobile_state FROM cls_live_sessions WHERE id=$1", [sessionId])).rows[0];
  if (!s || s.recording_state !== "ready" || !s.recording_key || s.recording_mobile_state === "ready") return;
  const store = classStore();
  if (!store.url || !store.putStream) return;
  await pool.query("UPDATE cls_live_sessions SET recording_mobile_state='processing' WHERE id=$1", [sessionId]);
  const out = join(tmpdir(), `rec-${sessionId}.mp4`);
  try {
    await ffmpeg([
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", store.url(s.recording_key, 4 * 3600),
      "-map", "0:v:0", "-map", "0:a:0?",
      "-vf", "scale=-2:'min(720,ih)':flags=bicubic,fps=25",
      "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "main", "-level", "4.0", "-pix_fmt", "yuv420p",
      "-crf", "27", "-maxrate", "1000k", "-bufsize", "2000k", "-g", "50",
      "-c:a", "aac", "-b:a", "64k", "-ac", "1",
      "-movflags", "+faststart", "-threads", "2",
      out,
    ]);
    const size = (await stat(out)).size;
    if (size < 10_000) throw new Error("bo'sh natija");
    const key = `class/recordings/${s.group_id}/${sessionId}-m720.mp4`;
    await store.putStream(key, createReadStream(out), size, "video/mp4");
    await pool.query("UPDATE cls_live_sessions SET recording_mobile_key=$2, recording_mobile_state='ready' WHERE id=$1", [sessionId, key]);
    console.log(`[rec-mobile] ${sessionId}: ${Math.round(size / 1048576)} MB tayyor`);
  } catch (e: any) {
    const missing = e?.code === "ENOENT";
    await pool.query("UPDATE cls_live_sessions SET recording_mobile_state=$2 WHERE id=$1", [sessionId, missing ? "none" : "failed"]);
    if (missing) queue.length = 0; // ffmpeg yo'q — navbatni to'xtatamiz
    throw e;
  } finally {
    await unlink(out).catch(() => undefined);
  }
}

/** Ishga tushganda: tayyor, lekin telefon nusxasi yo'q yozuvlar (eng yangilari birinchi). */
export function startMobileBackfill(delayMs = 90_000) {
  if (process.env.NODE_ENV === "test") return;
  setTimeout(async () => {
    try {
      const rows = (
        await pool.query(
          "SELECT id FROM cls_live_sessions WHERE recording_state='ready' AND recording_key IS NOT NULL AND recording_mobile_state IN ('none','processing') ORDER BY starts_at DESC LIMIT 200",
        )
      ).rows;
      for (const r of rows) enqueueMobile(r.id);
    } catch (e: any) {
      console.error("[rec-mobile] backfill", e?.message || e);
    }
  }, delayMs).unref?.();
}
