// «Yangiliklar»: o'qituvchi e'lonlari — matn, video, dumaloq video, ovozli xabar, audio yoki rasm bilan.
// Saytdan (O'qituvchi xonasi) yoki Telegram botdan yuboriladi; o'quvchilar sinfxonaning «Yangiliklar» bo'limida ko'radi va reaksiya bildiradi.
// Bir yangilik bir nechta guruhga yuborilsa — fayl bir marta saqlanadi (batch), har guruhda alohida yozuv.
import type { Express, Request } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { requireAuth } from "./auth";
import { classStore } from "./class-storage";
import { ClassError, membership, needGroup, notifyGroup, notifyUsers, requireStaff, route, uuid } from "./classroom";
import { myGroups } from "./classroom-staff";

export const REACTIONS = ["👍", "❤️", "🔥", "👏", "🤲", "😮"];
export const NEWS_KINDS = ["text", "video", "round", "voice", "audio", "image"] as const;
export type NewsKind = (typeof NEWS_KINDS)[number];
const userOf = (req: Request) => String(req.session.userId);
const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
const MAX_FILE = 45 * 1024 * 1024;
const EXT: Record<string, string> = { "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/webm": "webm", "audio/wav": "wav", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

export function kindOf(mime: string, hint?: string | null): NewsKind {
  if (hint && (NEWS_KINDS as readonly string[]).includes(hint)) return hint as NewsKind;
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("image/")) return "image";
  return "text";
}

/** Yangilikni bir yoki bir nechta guruhga e'lon qilish. Fayl bir marta saqlanadi. */
export async function publishNews(
  by: string,
  groupIds: string[],
  item: { title?: string | null; body?: string | null; kind?: NewsKind; pinned?: boolean; important?: boolean; source?: "site" | "telegram"; media?: { data: Buffer; mime: string; duration?: number | null } | null },
) {
  const ids = [...new Set(groupIds)];
  if (!ids.length) fail(400, "Kamida bitta guruhni tanlang");
  for (const g of ids) await needGroup(g, by);
  const body = (item.body || "").trim();
  const title = (item.title || "").trim() || null;
  if (!body && !title && !item.media) fail(400, "Matn yoki fayl kerak");
  const batch = randomUUID();
  let key: string | null = null;
  let kind: NewsKind = item.kind || "text";
  if (item.media) {
    if (item.media.data.length > MAX_FILE) fail(413, "Fayl juda katta (45 MB gacha)");
    const mime = item.media.mime.split(";")[0].toLowerCase();
    if (!/^(video|audio|image)\//.test(mime)) fail(400, "Faqat video, audio yoki rasm yuklash mumkin");
    kind = kindOf(mime, item.kind && item.kind !== "text" ? item.kind : null);
    key = `class/news/${batch}.${EXT[mime] || mime.split("/")[1]?.replace(/[^a-z0-9]/g, "").slice(0, 5) || "bin"}`;
    await classStore().put(key, item.media.data, mime);
  }
  const rows = [];
  for (const g of ids) {
    const r = (
      await pool.query(
        `INSERT INTO cls_announcements(group_id,body,pinned,title,kind,media_key,media_mime,media_size,duration,created_by,source,batch_id,important)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [g, body, !!item.pinned, title, kind, key, item.media ? item.media.mime.split(";")[0].toLowerCase() : null, item.media ? item.media.data.length : null, item.media?.duration ?? null, by, item.source || "site", batch, !!item.important],
      )
    ).rows[0];
    rows.push(r);
    const what = { video: "🎬 Video", round: "🎥 Video xabar", voice: "🎙 Ovozli xabar", audio: "🎧 Audio", image: "🖼 Rasm", text: "" }[kind];
    const preview = [title, body].filter(Boolean).join(" — ").slice(0, 160) || what;
    // Muhim e'lon tinch soatni kutmaydi va push kelsa ham Telegram'ga ham boradi.
    await notifyGroup(g, {
      title: (item.important ? "❗️ Muhim e’lon" : "📢 Yangilik") + (what && (title || body) ? ` · ${what}` : ""),
      body: preview,
      path: "yangiliklar",
      ref: `news-${r.id}`,
      urgent: !!item.important,
      loud: !!item.important,
    });
  }
  return rows;
}

async function authorNames(ids: string[]) {
  const u = [...new Set(ids.filter(Boolean))];
  if (!u.length) return new Map<string, string>();
  return new Map<string, string>((await pool.query("SELECT id, full_name FROM users WHERE id = ANY($1::varchar[])", [u])).rows.map((r: any) => [r.id, r.full_name]));
}

function mediaUrl(a: any) {
  if (!a.media_key) return null;
  const store = classStore();
  // Bucket bo'lsa — vaqtinchalik to'g'ridan-to'g'ri havola (video sayt orqali o'tmaydi); bo'lmasa — sayt orqali.
  if (store.url && (a.kind === "video" || a.kind === "round")) return store.url(a.media_key, 6 * 3600);
  return `/api/platform/core/platform/class/news/${a.id}/media`;
}

async function shape(rows: any[], me: string) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const reacts = (await pool.query("SELECT announcement_id, emoji, count(*)::int AS n, bool_or(user_id=$2) AS mine FROM cls_announcement_reactions WHERE announcement_id = ANY($1::uuid[]) GROUP BY announcement_id, emoji", [ids, me])).rows;
  const acked = new Set((await pool.query("SELECT announcement_id FROM cls_announcement_acks WHERE announcement_id = ANY($1::uuid[]) AND user_id=$2", [ids, me])).rows.map((r: any) => r.announcement_id));
  const names = await authorNames(rows.map((r) => r.created_by));
  return rows.map((a) => ({
    id: a.id,
    groupId: a.group_id,
    title: a.title || null,
    body: a.body || "",
    kind: a.kind || "text",
    mediaUrl: mediaUrl(a),
    mime: a.media_mime || null,
    duration: a.duration || null,
    pinned: a.pinned,
    important: !!a.important,
    acked: acked.has(a.id),
    createdAt: a.created_at,
    author: names.get(a.created_by) || "Ustoz",
    reactions: REACTIONS.map((e) => {
      const r = reacts.find((x: any) => x.announcement_id === a.id && x.emoji === e);
      return { emoji: e, n: r?.n || 0, mine: !!r?.mine };
    }),
  }));
}

/** «Xabar oldim» so'raladigan e'lonlar oynasi ($1 — guruh, $2 — o'quvchi): oxirgi 30 kun, o'quvchi qo'shilishidan 3 kun oldingisidan boshlab. */
const ACK_FROM = `GREATEST(now() - interval '30 days', COALESCE((SELECT joined_at - interval '3 days' FROM cls_members m WHERE m.group_id=$1 AND m.user_id=$2), now() - interval '30 days'))`;
/** E'lonni olishi kerak bo'lgan o'quvchilar (a — cls_announcements): faol, sinov hisobi emas, e'lon vaqtida (yoki 3 kun ichida) guruhda bo'lgan. */
const ELIGIBLE = `FROM cls_members m JOIN users u ON u.id=m.user_id
  WHERE m.group_id=a.group_id AND m.status='active' AND NOT COALESCE(u.is_test,false) AND m.user_id IS DISTINCT FROM a.created_by
    AND (m.joined_at IS NULL OR m.joined_at - interval '3 days' < a.created_at)`;

async function ackStats(ids: string[]) {
  if (!ids.length) return new Map<string, { total: number; acked: number }>();
  const rows = (
    await pool.query(
      `SELECT a.id,
              (SELECT count(*)::int ${ELIGIBLE}) AS total,
              (SELECT count(*)::int ${ELIGIBLE} AND EXISTS(SELECT 1 FROM cls_announcement_acks k WHERE k.announcement_id=a.id AND k.user_id=m.user_id)) AS acked
         FROM cls_announcements a WHERE a.id = ANY($1::uuid[])`,
      [ids],
    )
  ).rows;
  return new Map<string, { total: number; acked: number }>(rows.map((r: any) => [r.id, { total: r.total, acked: r.acked }]));
}

/** E'lon (yoki bir nechta guruhga yuborilgan to'plami) — o'qituvchi tekshiruvi bilan. */
async function staffTargets(aid: string, all: boolean, me: string) {
  const a = (await pool.query("SELECT * FROM cls_announcements WHERE id=$1", [aid])).rows[0] || fail(404, "Yangilik topilmadi");
  const targets = all && a.batch_id ? (await pool.query("SELECT * FROM cls_announcements WHERE batch_id=$1 ORDER BY created_at", [a.batch_id])).rows : [a];
  for (const t of targets) await needGroup(t.group_id, me);
  return targets;
}

export function registerClassNews(app: Express) {
  const P = "/api/platform/class";

  /* ---------- O'quvchi ---------- */
  app.get(P + "/groups/:id/news", requireAuth, route(async (req, res) => {
    const id = uuid.parse(req.params.id), me = userOf(req);
    await membership(id, me);
    const before = typeof req.query.before === "string" && !isNaN(Date.parse(req.query.before)) ? new Date(req.query.before) : null;
    const rows = (
      await pool.query(
        `SELECT * FROM cls_announcements WHERE group_id=$1 AND ($2::timestamptz IS NULL OR created_at < $2)
          ORDER BY (pinned AND $2::timestamptz IS NULL) DESC, created_at DESC LIMIT 30`,
        [id, before],
      )
    ).rows;
    if (!before && !res.locals.viewAs) await pool.query("INSERT INTO cls_news_reads(group_id,user_id,seen_at) VALUES($1,$2,now()) ON CONFLICT(group_id,user_id) DO UPDATE SET seen_at=now()", [id, me]);
    return { items: await shape(rows, me), reactions: REACTIONS, more: rows.length === 30 };
  }));
  app.get(P + "/groups/:id/news/unread", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), me = userOf(req);
    await membership(id, me);
    const n = (
      await pool.query(
        `SELECT count(*)::int AS n FROM cls_announcements a
          WHERE a.group_id=$1 AND a.created_by IS DISTINCT FROM $2
            AND a.created_at > COALESCE((SELECT seen_at FROM cls_news_reads r WHERE r.group_id=$1 AND r.user_id=$2),
                                        (SELECT joined_at - interval '3 days' FROM cls_members m WHERE m.group_id=$1 AND m.user_id=$2), now() - interval '7 days')`,
        [id, me],
      )
    ).rows[0].n;
    return { unread: Math.min(99, n) };
  }));
  /** Ekranda ko'rsatiladigan e'lon: o'quvchi «Xabar oldim» demagan eng oxirgi e'lon (qolganlari soni bilan). */
  app.get(P + "/groups/:id/news/pending", requireAuth, route(async (req, res) => {
    const id = uuid.parse(req.params.id), me = userOf(req);
    const m = await membership(id, me);
    if (m.teacher) return { item: null, more: 0 };
    const rows = (
      await pool.query(
        `SELECT a.* FROM cls_announcements a
          WHERE a.group_id=$1 AND a.created_by IS DISTINCT FROM $2 AND a.created_at > ${ACK_FROM}
            AND NOT EXISTS (SELECT 1 FROM cls_announcement_acks k WHERE k.announcement_id=a.id AND k.user_id=$2)
          ORDER BY a.created_at DESC LIMIT 20`,
        [id, me],
      )
    ).rows;
    if (!rows.length) return { item: null, more: 0 };
    return { item: (await shape([rows[0]], me))[0], more: rows.length - 1, viewOnly: !!res.locals.viewAs };
  }));
  /** «Xabar oldim»: shu e'lon va undan oldingi tasdiqlanmaganlari yopiladi (ular «Yangiliklar»da turibdi). */
  app.post(P + "/groups/:id/news/:aid/ack", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), aid = uuid.parse(req.params.aid), me = userOf(req);
    const m = await membership(id, me);
    if (m.teacher) return { acked: 0 };
    const a = (await pool.query("SELECT created_at FROM cls_announcements WHERE id=$1 AND group_id=$2", [aid, id])).rows[0] || fail(404, "Yangilik topilmadi");
    const r = await pool.query(
      `INSERT INTO cls_announcement_acks(announcement_id,user_id)
       SELECT a.id, $2::varchar FROM cls_announcements a
        WHERE a.group_id=$1::uuid AND (a.id=$3::uuid OR (a.created_at <= $4::timestamptz AND a.created_at > ${ACK_FROM}))
       ON CONFLICT DO NOTHING`,
      [id, me, aid, a.created_at],
    );
    await pool.query(
      "INSERT INTO cls_news_reads(group_id,user_id,seen_at) VALUES($1,$2,$3) ON CONFLICT(group_id,user_id) DO UPDATE SET seen_at=GREATEST(cls_news_reads.seen_at, EXCLUDED.seen_at)",
      [id, me, a.created_at],
    );
    return { acked: r.rowCount || 0 };
  }));
  app.post(P + "/groups/:id/news/:aid/react", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), aid = uuid.parse(req.params.aid), me = userOf(req);
    await membership(id, me);
    const b = z.object({ emoji: z.string().nullable() }).parse(req.body);
    if (!(await pool.query("SELECT 1 FROM cls_announcements WHERE id=$1 AND group_id=$2", [aid, id])).rowCount) fail(404, "Yangilik topilmadi");
    if (!b.emoji) await pool.query("DELETE FROM cls_announcement_reactions WHERE announcement_id=$1 AND user_id=$2", [aid, me]);
    else {
      if (!REACTIONS.includes(b.emoji)) fail(400, "Bu reaksiya yo‘q");
      await pool.query(
        "INSERT INTO cls_announcement_reactions(announcement_id,user_id,emoji) VALUES($1,$2,$3) ON CONFLICT(announcement_id,user_id) DO UPDATE SET emoji=$3, created_at=now()",
        [aid, me, b.emoji],
      );
    }
    const a = (await pool.query("SELECT * FROM cls_announcements WHERE id=$1", [aid])).rows[0];
    return { item: (await shape([a], me))[0] };
  }));
  /** Fayl (rasm, audio; bucket bo'lmasa video ham). Range bilan. */
  app.get(P + "/news/:aid/media", requireAuth, async (req, res, next) => {
    try {
      const aid = uuid.parse(req.params.aid), me = userOf(req);
      const a = (await pool.query("SELECT * FROM cls_announcements WHERE id=$1", [aid])).rows[0];
      if (!a?.media_key) return res.status(404).json({ message: "Fayl topilmadi" });
      await membership(a.group_id, me);
      const file = await classStore().get(a.media_key);
      if (!file) return res.status(404).json({ message: "Fayl topilmadi" });
      const data = file.data, size = data.length;
      res.set({ "Content-Type": a.media_mime || file.mime, "Cache-Control": "private, max-age=3600", "Accept-Ranges": "bytes" });
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ""));
      if (m && (m[1] || m[2])) {
        const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
        const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (start >= size || start > end) return res.status(416).set("Content-Range", `bytes */${size}`).end();
        res.status(206).set({ "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) });
        return res.end(data.subarray(start, end + 1));
      }
      res.set("Content-Length", String(size));
      res.end(data);
    } catch (e) {
      if (e instanceof ClassError) return res.status(e.status).json({ message: e.message });
      if (e instanceof z.ZodError) return res.status(400).json({ message: "Noto‘g‘ri so‘rov" });
      next(e);
    }
  });

  /* ---------- O'qituvchi ---------- */
  app.get(P + "/staff/news", requireStaff, route(async (req) => {
    const me = userOf(req);
    const groups = await myGroups(me);
    const ids = groups.map((g) => g.id);
    if (!ids.length) return { items: [], groups: [] };
    const rows = (await pool.query("SELECT * FROM cls_announcements WHERE group_id = ANY($1::uuid[]) ORDER BY created_at DESC LIMIT 200", [ids])).rows;
    const items = await shape(rows, me);
    const seen = new Map<string, number>(
      (await pool.query(
        `SELECT a.id, count(r.*)::int AS n FROM cls_announcements a
           LEFT JOIN cls_news_reads r ON r.group_id=a.group_id AND r.seen_at >= a.created_at
           LEFT JOIN cls_members m ON m.group_id=a.group_id AND m.user_id=r.user_id AND m.status='active'
          WHERE a.id = ANY($1::uuid[]) AND (r.user_id IS NULL OR m.user_id IS NOT NULL) GROUP BY a.id`,
        [rows.map((r) => r.id)],
      )).rows.map((r: any) => [r.id, r.n]),
    );
    const names = new Map(groups.map((g) => [g.id, g.name]));
    const acks = await ackStats(rows.map((r) => r.id));
    // Bir nechta guruhga yuborilgan yangilik bitta kartochka bo'lib ko'rinadi.
    const byBatch = new Map<string, any>();
    for (const it of items) {
      const row = rows.find((r) => r.id === it.id);
      const k = row.batch_id || it.id;
      const cur = byBatch.get(k);
      const ak = acks.get(it.id) || { total: 0, acked: 0 };
      if (!cur) byBatch.set(k, { ...it, batchId: row.batch_id || null, source: row.source, groups: [{ id: it.groupId, name: names.get(it.groupId), newsId: it.id }], seen: seen.get(it.id) || 0, ackTotal: ak.total, acked: ak.acked, remindedAt: row.reminded_at || null });
      else {
        cur.groups.push({ id: it.groupId, name: names.get(it.groupId), newsId: it.id });
        cur.seen += seen.get(it.id) || 0;
        cur.ackTotal += ak.total;
        cur.acked += ak.acked;
        cur.reactions = cur.reactions.map((r: any, i: number) => ({ ...r, n: r.n + it.reactions[i].n }));
      }
    }
    return { items: [...byBatch.values()], groups: groups.map((g) => ({ id: g.id, name: g.name })), reactions: REACTIONS };
  }));
  app.post(P + "/staff/news", requireStaff, route(async (req) => {
    const me = userOf(req);
    const b = z
      .object({
        groupIds: z.array(uuid).min(1).max(50),
        title: z.string().trim().max(200).optional(),
        body: z.string().trim().max(4000).optional(),
        pinned: z.boolean().optional(),
        important: z.boolean().optional(),
        kind: z.enum(NEWS_KINDS).optional(),
        duration: z.number().int().min(0).max(36000).optional(),
        file: z.object({ data: z.string().min(10), mime: z.string().min(3).max(100) }).optional(),
      })
      .parse(req.body);
    const media = b.file ? { data: Buffer.from(b.file.data, "base64"), mime: b.file.mime, duration: b.duration ?? null } : null;
    const rows = await publishNews(me, b.groupIds, { title: b.title, body: b.body, pinned: b.pinned, important: b.important, kind: b.kind, media, source: "site" });
    return { created: rows.length };
  }));
  /** Kim «Xabar oldim» degan, kim yo'q — guruhlar bo'yicha. */
  app.get(P + "/staff/news/:aid/acks", requireStaff, route(async (req) => {
    const aid = uuid.parse(req.params.aid), me = userOf(req);
    const targets = await staffTargets(aid, req.query.all === "1", me);
    const out = [];
    for (const a of targets) {
      const g = (await pool.query("SELECT name FROM cls_groups WHERE id=$1", [a.group_id])).rows[0];
      const members = (
        await pool.query(
          `SELECT m.user_id AS id, COALESCE(NULLIF(u.full_name,''), u.username) AS name, k.acked_at
             FROM cls_announcements a JOIN cls_members m ON m.group_id=a.group_id JOIN users u ON u.id=m.user_id
             LEFT JOIN cls_announcement_acks k ON k.announcement_id=a.id AND k.user_id=m.user_id
            WHERE a.id=$1 AND m.status='active' AND NOT COALESCE(u.is_test,false) AND m.user_id IS DISTINCT FROM a.created_by
              AND (m.joined_at IS NULL OR m.joined_at - interval '3 days' < a.created_at)
            ORDER BY (k.acked_at IS NULL) DESC, name`,
          [a.id],
        )
      ).rows;
      out.push({ id: a.group_id, name: g?.name || "Guruh", newsId: a.id, remindedAt: a.reminded_at || null, members: members.map((r: any) => ({ id: r.id, name: r.name, ackedAt: r.acked_at })) });
    }
    return { groups: out };
  }));
  /** «Eslatish»: hali «Xabar oldim» demaganlarga qayta push + Telegram. 10 daqiqada bir martadan ko'p emas. */
  app.post(P + "/staff/news/:aid/remind", requireStaff, route(async (req) => {
    const aid = uuid.parse(req.params.aid), me = userOf(req);
    const b = z.object({ all: z.boolean().optional() }).parse(req.body || {});
    const targets = await staffTargets(aid, !!b.all, me);
    if (targets.some((t: any) => t.reminded_at && Date.now() - new Date(t.reminded_at).getTime() < 10 * 60e3)) fail(429, "Eslatma hozirgina yuborilgan — 10 daqiqadan keyin qayta yuborish mumkin");
    let n = 0;
    for (const a of targets) {
      const ids = (
        await pool.query(
          `SELECT m.user_id FROM cls_announcements a JOIN cls_members m ON m.group_id=a.group_id JOIN users u ON u.id=m.user_id
            WHERE a.id=$1 AND m.status='active' AND NOT COALESCE(u.is_test,false) AND m.user_id IS DISTINCT FROM a.created_by
              AND (m.joined_at IS NULL OR m.joined_at - interval '3 days' < a.created_at)
              AND NOT EXISTS(SELECT 1 FROM cls_announcement_acks k WHERE k.announcement_id=a.id AND k.user_id=m.user_id)`,
          [a.id],
        )
      ).rows.map((r: any) => r.user_id);
      await pool.query("UPDATE cls_announcements SET reminded_at=now() WHERE id=$1", [a.id]);
      if (!ids.length) continue;
      const preview = [a.title, a.body].filter(Boolean).join(" — ").slice(0, 160) || "Ustozdan e’lon";
      await notifyUsers(ids, a.group_id, { title: "🔔 Eslatma: ustoz e’lonini o‘qing", body: preview, path: "yangiliklar", ref: `news-remind-${a.id}-${Date.now()}`, urgent: !!a.important, loud: true });
      n += ids.length;
    }
    return { reminded: n };
  }));
  app.patch(P + "/staff/news/:aid", requireStaff, route(async (req) => {
    const aid = uuid.parse(req.params.aid), me = userOf(req);
    const b = z.object({ pinned: z.boolean().optional(), title: z.string().trim().max(200).nullable().optional(), body: z.string().trim().max(4000).optional(), all: z.boolean().optional() }).parse(req.body);
    const a = (await pool.query("SELECT * FROM cls_announcements WHERE id=$1", [aid])).rows[0] || fail(404, "Yangilik topilmadi");
    const targets = b.all && a.batch_id ? (await pool.query("SELECT id, group_id FROM cls_announcements WHERE batch_id=$1", [a.batch_id])).rows : [a];
    for (const t of targets) {
      await needGroup(t.group_id, me);
      await pool.query("UPDATE cls_announcements SET pinned=COALESCE($2,pinned), title=CASE WHEN $3::boolean THEN $4 ELSE title END, body=COALESCE($5,body) WHERE id=$1", [
        t.id, b.pinned ?? null, b.title !== undefined, b.title ?? null, b.body ?? null,
      ]);
    }
    return { ok: true };
  }));
  app.delete(P + "/staff/news/:aid", requireStaff, route(async (req) => {
    const aid = uuid.parse(req.params.aid), me = userOf(req);
    const all = req.query.all === "1";
    const a = (await pool.query("SELECT * FROM cls_announcements WHERE id=$1", [aid])).rows[0] || fail(404, "Yangilik topilmadi");
    const targets = all && a.batch_id ? (await pool.query("SELECT id, group_id FROM cls_announcements WHERE batch_id=$1", [a.batch_id])).rows : [a];
    for (const t of targets) await needGroup(t.group_id, me);
    await pool.query("DELETE FROM cls_announcements WHERE id = ANY($1::uuid[])", [targets.map((t: any) => t.id)]);
    if (a.media_key && !(await pool.query("SELECT 1 FROM cls_announcements WHERE media_key=$1", [a.media_key])).rowCount) await classStore().remove(a.media_key).catch(() => undefined);
    return { deleted: targets.length };
  }));
}
