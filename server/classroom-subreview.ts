// O'qituvchi baholashi uchun og'zaki vazifa videosining yengil nusxasi.
// Telefonda yozilgan asl video (WebM/MP4, ko'pincha 720–1080p) sekin ochiladi, iPhone'da WebM umuman ochilmasligi mumkin.
// Har bir yozuv fonda bir marta: uzun tomoni 640px gacha, H.264 Main, AAC mono, «faststart» MP4 va bitta muqova kadri (JPEG).
// ffmpeg bo'lmasa yoki xato bo'lsa — asl video beriladi (hech narsa buzilmaydi).
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { readFile, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pool } from "./db";
import { classStore } from "./class-storage";

const queue: string[] = [];
let running = false;
let disabled = false;

export function enqueueReview(submissionId: string) {
  if (disabled || queue.includes(submissionId)) return;
  queue.push(submissionId);
  void pump();
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const id = queue.shift()!;
      await makeReview(id).catch((e) => console.error("[sub-review]", id, e?.message || e));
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

/** Yengil nusxa va muqova kadri: uzun tomoni 640px gacha (tik video ham, yotiq ham). */
export const REVIEW_SCALE = "scale='if(gte(iw,ih),min(640,iw),-2)':'if(gte(iw,ih),-2,min(640,ih))':flags=bicubic";

export async function makeReview(id: string) {
  const s = (await pool.query("SELECT id,group_id,video_key,video_deleted_at,video_review_state FROM cls_submissions WHERE id=$1", [id])).rows[0];
  if (!s || !s.video_key || s.video_deleted_at || s.video_review_state === "ready") return;
  const store = classStore();
  if (!store.url || !store.putStream) return;
  await pool.query("UPDATE cls_submissions SET video_review_state='processing' WHERE id=$1", [id]);
  const out = join(tmpdir(), `sub-${id}.mp4`);
  const jpg = join(tmpdir(), `sub-${id}.jpg`);
  try {
    await ffmpeg([
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", store.url(s.video_key, 3600),
      "-map", "0:v:0", "-map", "0:a:0?",
      "-vf", `${REVIEW_SCALE},fps=24`,
      "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "main", "-level", "3.1", "-pix_fmt", "yuv420p",
      "-crf", "30", "-maxrate", "600k", "-bufsize", "1200k", "-g", "48",
      "-c:a", "aac", "-b:a", "48k", "-ac", "1",
      "-movflags", "+faststart", "-threads", "1",
      out,
      "-map", "0:v:0", "-ss", "0.8", "-frames:v", "1", "-vf", "scale='if(gte(iw,ih),360,-2)':'if(gte(iw,ih),-2,360)'", "-q:v", "6",
      jpg,
    ]);
    const size = (await stat(out)).size;
    if (size < 5_000) throw new Error("bo'sh natija");
    const key = `class/video/${s.group_id}/${id}-review.mp4`;
    await store.putStream(key, createReadStream(out), size, "video/mp4");
    let poster: string | null = null;
    const pic = await readFile(jpg).catch(() => null);
    if (pic && pic.length > 500) {
      poster = `class/video/${s.group_id}/${id}-poster.jpg`;
      await store.put(poster, pic, "image/jpeg");
    }
    await pool.query("UPDATE cls_submissions SET video_review_key=$2, video_poster_key=$3, video_review_state='ready' WHERE id=$1", [id, key, poster]);
  } catch (e: any) {
    const missing = e?.code === "ENOENT";
    await pool.query("UPDATE cls_submissions SET video_review_state=$2 WHERE id=$1", [id, missing ? "none" : "failed"]);
    if (missing) {
      disabled = true; // ffmpeg yo'q — navbatni to'xtatamiz
      queue.length = 0;
    }
    throw e;
  } finally {
    await unlink(out).catch(() => undefined);
    await unlink(jpg).catch(() => undefined);
  }
}

/** Ishga tushganda: tekshirilishi kutilayotgan (eng yangilari birinchi), so'ng yaqinda baholangan videolar. */
export function startReviewBackfill(delayMs = 60_000) {
  if (process.env.NODE_ENV === "test") return;
  setTimeout(async () => {
    try {
      const rows = (
        await pool.query(
          `SELECT id FROM cls_submissions WHERE video_key IS NOT NULL AND video_deleted_at IS NULL AND video_review_state IN ('none','processing')
              AND (status='submitted' OR (status='graded' AND COALESCE(graded_at,created_at) > now() - interval '14 days'))
            ORDER BY (status='submitted') DESC, created_at DESC LIMIT 800`,
        )
      ).rows;
      console.log(`[sub-review] navbat: ${rows.length} ta video`);
      for (const r of rows) enqueueReview(r.id);
    } catch (e: any) {
      console.error("[sub-review] backfill", e?.message || e);
    }
  }, delayMs).unref?.();
}
