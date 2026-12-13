// «Juho bilan arab tili» — haftalik interaktiv multik darslari.
// Har dars oddiy lessons qatori (YouTube multik + experience paketi ai_meta_json ichida) va juho_series yozuvi (raqam, mavzu, sana).
// - Sayt: /juho (mundarija) va /juho/:n (kirishsiz dars) shu ochiq API'dan o'qiydi.
// - Ob-havo bot: /api/public/juho-feed dan rejadagi darslarni olib, yakshanba kuni kanalga post qiladi.
// - Kontent: /api/automation/juho (CONTENT_IMPORT_TOKEN bilan) — dars paketini, rasmlarni va sanani yozadi.
import type { Express } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { pool } from "./db";
import { experienceSchema } from "../shared/experience";
import { playSchema, playIssues, playView } from "../shared/juho-play";

const handle = (fn: any) => (req: any, res: any, next: any) => Promise.resolve(fn(req, res)).catch(next);
const fail = (status: number, message: string): never => {
  throw Object.assign(new Error(message), { status });
};
const SITE = process.env.PUBLIC_SITE_URL || "https://www.zamonaviytalim.uz";
const assetName = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,119}$/).refine((v) => !v.includes(".."), "Nom noto‘g‘ri");

function automation(req: any) {
  const want = process.env.CONTENT_IMPORT_TOKEN || "";
  if (want.length < 32) fail(503, "Import o‘chirilgan");
  const got = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const a = createHash("sha256").update(got).digest(), b = createHash("sha256").update(want).digest();
  if (!timingSafeEqual(a, b)) fail(401, "Ruxsat yo‘q");
}

function card(r: any) {
  const p = r.ai_meta_json?.experience;
  const play = r.ai_meta_json?.play;
  return {
    n: r.n,
    lessonId: r.lesson_id,
    youtubeId: r.youtube_id,
    title: r.title,
    topicAr: r.topic_ar,
    level: r.level,
    summary: r.summary,
    publishAt: r.publish_at,
    url: `${SITE}/juho/${r.n}`,
    // Sodda formatda: so'z boyligi va o'yinlar soni; eski paketda — so'zlar va mashqlar.
    words: play ? play.vocab?.length || play.words?.length || 0 : p?.words?.length || 0,
    questions: play ? play.games?.length || 0 : p?.questions?.length || 0,
    duration: p?.duration || null,
    /** Sodda (yangi) format tayyormi. */
    play: !!play,
  };
}
const SELECT = "SELECT s.*, l.ai_meta_json FROM juho_series s JOIN lessons l ON l.id=s.lesson_id";

const importSchema = z.object({
  n: z.number().int().min(1).max(9999),
  youtubeId: z.string().regex(/^[\w-]{11}$/),
  title: z.string().trim().min(2).max(160),
  topicAr: z.string().trim().min(2).max(160),
  level: z.enum(["A1", "A2", "B1", "B2", "C1"]),
  summary: z.string().trim().max(1200).default(""),
  publishAt: z.string().datetime(),
  /** Mavjud darsni seriyaga ulash (paketisiz). */
  lessonId: z.number().int().positive().optional(),
  package: z.record(z.any()).optional(),
  /** Sodda dars qatlami (shared/juho-play.ts); paketsiz yuborilsa, mavjud paketga qarab tekshiriladi. */
  play: z.record(z.any()).optional(),
  assets: z.array(z.object({ name: assetName, mime: z.enum(["image/webp", "image/png", "image/jpeg"]), data: z.string().max(4_000_000) })).max(20).default([]),
  /** Sinov: Ob-havo bot shu kanalga bir marta post qiladi. */
  testChat: z.string().regex(/^(@[A-Za-z0-9_]{4,64}|-?\d{5,20})$/).optional(),
});

export function registerJuhoSeries(app: Express) {
  // Dars rasmlari (sayt /learning-assets/<name> ni shu yerga uzatadi).
  app.get("/api/learn/assets/:name", handle(async (req: any, res: any) => {
    const name = assetName.parse(req.params.name);
    const r = (await pool.query("SELECT mime, data FROM learning_assets WHERE name=$1", [name])).rows[0];
    if (!r) {
      // Avvalgi darslar rasmlari ilova bilan birga yig'ilgan (client/public/learning-assets).
      for (const dir of ["dist/public/learning-assets", "client/public/learning-assets"]) {
        const file = resolve(dir, name);
        if (existsSync(file)) {
          res.set("Cache-Control", "public, max-age=86400");
          return res.sendFile(file);
        }
      }
      fail(404, "Rasm topilmadi");
    }
    res.set({ "Content-Type": r.mime, "Cache-Control": "public, max-age=31536000, immutable" });
    res.send(r.data);
  }));

  /** Mundarija: chiqqan darslar (eng yangisi oxirida) va keyingisi qachon. */
  app.get("/api/public/juho", handle(async (_req: any, res: any) => {
    const rows = (await pool.query(`${SELECT} WHERE s.publish_at <= now() AND l.status='published' ORDER BY s.n`)).rows;
    const next = (await pool.query("SELECT n, publish_at FROM juho_series WHERE publish_at > now() ORDER BY publish_at LIMIT 1")).rows[0];
    res.set("Cache-Control", "public, max-age=60");
    res.json({ items: rows.map(card), next: next ? { n: next.n, publishAt: next.publish_at } : null });
  }));
  /** Bitta dars (to'g'ridan havola bilan sanadan oldin ham ochiladi — sinov va oldindan ko'rish uchun). */
  app.get("/api/public/juho/:n", handle(async (req: any, res: any) => {
    const n = z.coerce.number().int().min(1).parse(req.params.n);
    const r = (await pool.query(`${SELECT} WHERE s.n=$1 AND l.status='published'`, [n])).rows[0];
    if (!r) fail(404, "Bu dars hali yo‘q");
    const around = (await pool.query("SELECT n FROM juho_series WHERE publish_at <= now() AND n IN ($1, $2)", [n - 1, n + 1])).rows.map((x: any) => x.n);
    res.json({ ...card(r), prev: around.includes(n - 1) ? n - 1 : null, next: around.includes(n + 1) ? n + 1 : null });
  }));
  /** Sodda pleer uchun to'liq dars: subtitr qatorlari, so'zlar, qoida, multik ichidagi savollar va o'yinlar. */
  app.get("/api/public/juho/:n/play", handle(async (req: any, res: any) => {
    const n = z.coerce.number().int().min(1).parse(req.params.n);
    const r = (await pool.query(`${SELECT} WHERE s.n=$1 AND l.status='published'`, [n])).rows[0];
    if (!r) fail(404, "Bu dars hali yo‘q");
    const x = r.ai_meta_json?.experience, p = r.ai_meta_json?.play;
    if (!x || !p) fail(404, "Bu dars yangi formatda hali tayyor emas");
    const around = (await pool.query("SELECT n FROM juho_series WHERE publish_at <= now() AND n IN ($1, $2)", [n - 1, n + 1])).rows.map((v: any) => v.n);
    res.set("Cache-Control", "public, max-age=60");
    res.json({ ...card(r), prev: around.includes(n - 1) ? n - 1 : null, next: around.includes(n + 1) ? n + 1 : null, ...playView(p, x) });
  }));
  /** Ob-havo bot uchun: so'nggi 7 kun va keyingi 30 kundagi darslar + sinov so'rovlari. */
  app.get("/api/public/juho-feed", handle(async (_req: any, res: any) => {
    const rows = (await pool.query(`${SELECT} WHERE (s.publish_at BETWEEN now() - interval '7 days' AND now() + interval '30 days') OR s.test_request IS NOT NULL ORDER BY s.n`)).rows;
    const all = (await pool.query("SELECT n, title, topic_ar FROM juho_series WHERE publish_at <= now() ORDER BY n")).rows;
    res.set("Cache-Control", "no-store");
    res.json({
      now: new Date().toISOString(),
      items: rows.map((r: any) => ({ ...card(r), test: r.test_request ? { chat: r.test_chat, request: r.test_request } : null })),
      published: all.map((r: any) => ({ n: r.n, title: r.title, topicAr: r.topic_ar, url: `${SITE}/juho/${r.n}` })),
    });
  }));

  /** Kontent importi: dars yaratadi/yangilaydi, rasmlarni yozadi, sanani qo'yadi. */
  app.post("/api/automation/juho", handle(async (req: any, res: any) => {
    automation(req);
    const b = importSchema.parse(req.body);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      for (const a of b.assets)
        await c.query("INSERT INTO learning_assets(name,mime,data) VALUES($1,$2,$3) ON CONFLICT(name) DO UPDATE SET mime=EXCLUDED.mime, data=EXCLUDED.data", [a.name, a.mime, Buffer.from(a.data, "base64")]);
      const existing = (await c.query("SELECT lesson_id FROM juho_series WHERE n=$1", [b.n])).rows[0];
      let lessonId: number = b.lessonId || existing?.lesson_id;
      const url = `https://www.youtube.com/watch?v=${b.youtubeId}`;
      const thumb = `https://i.ytimg.com/vi/${b.youtubeId}/hqdefault.jpg`;
      const title = `Juho ${b.n} — ${b.title}`;
      if (!lessonId) {
        if (!b.package) fail(400, "Yangi dars uchun paket kerak");
        lessonId = (
          await c.query(
            `INSERT INTO lessons(title,description,youtube_url,thumbnail_url,status,level,language,target_language,transcript_source,ai_meta_json,published_at)
             VALUES($1,$2,$3,$4,'published','beginner','uz','ar','manual',$5,now()) RETURNING id`,
            [title, b.summary, url, thumb, JSON.stringify({ series: "juho", n: b.n })],
          )
        ).rows[0].id;
      }
      const lesson = (await c.query("SELECT ai_meta_json, youtube_url FROM lessons WHERE id=$1 FOR UPDATE", [lessonId])).rows[0] || fail(404, "Dars topilmadi");
      const meta = { ...(lesson.ai_meta_json || {}), series: "juho", n: b.n };
      if (b.play) {
        const x = b.package ? experienceSchema.safeParse({ ...b.package, lessonId, youtubeId: b.youtubeId }).data : meta.experience;
        if (!x) fail(400, "Sodda format uchun dars paketi kerak");
        const pp = playSchema.safeParse(b.play);
        if (!pp.success) fail(400, "Sodda format xato: " + pp.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
        const issues = playIssues(pp.data!, x);
        if (issues.length) fail(400, "Sodda format xato: " + issues.slice(0, 5).join("; "));
        meta.play = pp.data;
      }
      if (b.package) {
        const parsed = experienceSchema.safeParse({ ...b.package, lessonId, youtubeId: b.youtubeId });
        if (!parsed.success) fail(400, "Paket xato: " + parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
        meta.experience = parsed.data;
        await c.query("UPDATE lessons SET title=$2, description=$3, youtube_url=$4, thumbnail_url=$5, status='published', published_snapshot=NULL, published_at=COALESCE(published_at, now()), ai_meta_json=$6, updated_at=now() WHERE id=$1",
          [lessonId, title, b.summary, url, thumb, JSON.stringify(meta)]);
      } else {
        await c.query("UPDATE lessons SET ai_meta_json=$2, updated_at=now() WHERE id=$1", [lessonId, JSON.stringify(meta)]);
      }
      await c.query(
        `INSERT INTO juho_series(n,lesson_id,youtube_id,title,topic_ar,level,summary,publish_at,test_chat,test_request)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT(n) DO UPDATE SET lesson_id=EXCLUDED.lesson_id, youtube_id=EXCLUDED.youtube_id, title=EXCLUDED.title, topic_ar=EXCLUDED.topic_ar,
           level=EXCLUDED.level, summary=EXCLUDED.summary, publish_at=EXCLUDED.publish_at,
           test_chat=COALESCE(EXCLUDED.test_chat, juho_series.test_chat), test_request=COALESCE(EXCLUDED.test_request, juho_series.test_request), updated_at=now()`,
        [b.n, lessonId, b.youtubeId, b.title, b.topicAr, b.level, b.summary, b.publishAt, b.testChat || null, b.testChat ? createHash("sha256").update(String(Date.now()) + Math.random()).digest("hex").slice(0, 16) : null],
      );
      await c.query("COMMIT");
      res.json({ ok: true, n: b.n, lessonId, url: `${SITE}/juho/${b.n}` });
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }));
}
