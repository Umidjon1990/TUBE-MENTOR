// Sinfxona bildirishnomalari: web push (telefon ekranida) + Telegram zaxira yo'li.
// Har bir xabar notification_outbox'ga yoziladi (qayta urinish, bir nechta server nusxasi xavfsiz).
// Tinch soatlar: 22:00–07:00 (Toshkent) oralig'idagi oddiy xabarlar ertalab 07:00 da yuboriladi.
import type { Express } from "express";
import { runClassFlow } from "./classroom-flow";
import webpush from "web-push";
import { z } from "zod";
import { pool } from "./db";
import { requireAuth } from "./auth";
import { route, setClassNotifier, type ClassNotice } from "./classroom";
import { sendBotMessage } from "./payment-bot";

const TASHKENT = 5 * 3600e3;

/** Tinch soatlarda kechiktirish (soniya). Urgent xabar (jonli dars boshlandi) kechiktirilmaydi. */
export function quietDelaySeconds(now = new Date()) {
  const local = new Date(now.getTime() + TASHKENT);
  const h = local.getUTCHours();
  if (h >= 7 && h < 22) return 0;
  const next = new Date(local);
  if (h >= 22) next.setUTCDate(next.getUTCDate() + 1);
  next.setUTCHours(7, 0, 0, 0);
  return Math.ceil((next.getTime() - local.getTime()) / 1000);
}

function vapid() {
  const publicKey = process.env.CLASS_VAPID_PUBLIC_KEY || "";
  const privateKey = process.env.CLASS_VAPID_PRIVATE_KEY || "";
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(publicKey) || !/^[A-Za-z0-9_-]{40,50}$/.test(privateKey)) return null;
  return { publicKey, privateKey, subject: process.env.CLASS_VAPID_SUBJECT || "https://www.zamonaviytalim.uz" };
}
function portal() {
  try {
    const url = new URL(process.env.PLATFORM_APP_URL || "");
    if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
  } catch {}
  return "https://www.zamonaviytalim.uz";
}

/** Xabarni har bir foydalanuvchi uchun navbatga qo'yish. */
/** O'qituvchi bildirishnomani bosganda o'z xonasiga (/ustoz) tushadi, o'quvchi — sinfxonaga. */
export function staffPath(groupId: string, rel: string) {
  const [head, query = ""] = rel.replace(/^\//, "").split("?");
  const params = new URLSearchParams(query);
  if (head === "chat") return `/ustoz/xabarlar?group=${groupId}${params.get("with") ? "&with=" + encodeURIComponent(params.get("with")!) : ""}`;
  if (head === "tekshirish" || head === "natijalar") return `/ustoz/vazifalar?group=${groupId}`;
  if (head === "jonli") return "/ustoz/darslar";
  return `/ustoz/guruh/${groupId}`;
}

/** Xabarni har bir foydalanuvchi uchun navbatga qo'yish. */
export async function enqueueClassNotice(userIds: string[], groupId: string, notice: ClassNotice) {
  if (!userIds.length) return;
  const delay = notice.urgent ? 0 : quietDelaySeconds();
  const ref = notice.ref || `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const rel = notice.path ? notice.path.replace(/^\//, "") : "";
  const studentPath = `/sinfxona/${groupId}${rel ? "/" + rel : ""}`;
  const staff = new Set(
    (
      await pool.query(
        `SELECT u.id FROM users u LEFT JOIN cls_group_staff gs ON gs.user_id=u.id AND gs.group_id=$1
          WHERE u.id = ANY($2::text[]) AND (u.role='admin' OR gs.user_id IS NOT NULL)`,
        [groupId, userIds],
      )
    ).rows.map((r: any) => r.id),
  );
  const groups: [string[], string][] = [
    [userIds.filter((u) => !staff.has(u)), studentPath],
    [userIds.filter((u) => staff.has(u)), staffPath(groupId, rel)],
  ];
  for (const [ids, path] of groups) {
    if (!ids.length) continue;
    await pool.query(
      `INSERT INTO notification_outbox(kind,reference_id,payload,next_attempt_at)
       SELECT 'class_notice', $1 || ':' || u,
              json_build_object('userId',u,'title',$2::text,'body',$3::text,'path',$4::text,'tag',$5::text,'groupId',$8::text,'dmFrom',$9::text,'staff',$10::boolean,'loud',$11::boolean),
              now()+($6*interval '1 second')
         FROM unnest($7::text[]) AS u
       ON CONFLICT(kind,reference_id) DO NOTHING`,
      [ref, notice.title.slice(0, 120), notice.body.slice(0, 1500), path, notice.tag || groupId, delay, ids, groupId, notice.dm?.from || null, path.startsWith("/ustoz"), !!notice.loud],
    );
  }
}

type Sender = (sub: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string) => Promise<void>;
let pushSender: Sender | undefined;
/** Testlar uchun: haqiqiy push serveriga chiqmaslik. */
export function setPushSender(fn: Sender | undefined) {
  pushSender = fn;
}

async function deliver(job: any) {
  const p = job.payload || {};
  const userId = String(p.userId || "");
  const payload = JSON.stringify({ title: p.title, body: p.body, url: p.path, tag: p.tag });
  const subs = (await pool.query("SELECT * FROM cls_push_subscriptions WHERE user_id=$1", [userId])).rows;
  const keys = vapid();
  let delivered = 0;
  for (const s of subs) {
    const sub = { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } };
    try {
      if (pushSender) await pushSender(sub, payload);
      else if (keys) await webpush.sendNotification(sub, payload, { vapidDetails: keys, TTL: 6 * 3600, urgency: "high" });
      else continue;
      delivered++;
    } catch (error: any) {
      if (error?.statusCode === 404 || error?.statusCode === 410) await pool.query("DELETE FROM cls_push_subscriptions WHERE endpoint=$1", [s.endpoint]);
    }
  }
  // Shaxsiy xabar o'qituvchiga doim Telegram'ga ham boradi: «Reply» bilan javob berish mumkin.
  const dm = p.dmFrom && p.groupId ? { group: String(p.groupId), from: String(p.dmFrom) } : null;
  // Muhim e'lon va eslatma: push kelgan bo'lsa ham Telegram'ga ham (o'quvchi bexabar qolmasin).
  if (!delivered || (dm && p.staff) || p.loud) {
    const text = dm ? `${p.title}\n${p.body}\n\n↩️ Javob berish uchun shu xabarga «Reply» qilib yozing.` : `${p.title}\n${p.body}`;
    // O'qituvchiga: Telegram ichki brauzerida ham hisobga o'zi kiradigan shaxsiy havola.
    const url = p.staff && String(p.path).startsWith("/ustoz") ? await (await import("./class-bot")).siteLink(userId, p.path).catch(() => portal() + p.path) : portal() + p.path;
    const oral = p.staff && String(p.path).startsWith("/ustoz/vazifalar");
    const sent = await sendBotMessage(userId, oral ? `${text}

🎤 Botning o‘zida baholash: pastdagi «🎤 Og‘zaki vazifalar» tugmasi.` : text, { text: "Saytda ochish", url }).catch(() => null);
    if (sent && dm && sent.messageId)
      await pool.query("INSERT INTO cls_bot_threads(chat_id,message_id,group_id,recipient_id,peer_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [sent.chatId, sent.messageId, dm.group, userId, dm.from]);
  }
  return delivered;
}

export async function processClassNotices(limit = 25) {
  for (let i = 0; i < limit; i++) {
    const job = (
      await pool.query(
        `UPDATE notification_outbox SET state='processing', next_attempt_at=now()+interval '2 minutes'
          WHERE id=(SELECT id FROM notification_outbox WHERE kind='class_notice' AND state IN ('pending','processing') AND next_attempt_at<=now()
                    ORDER BY next_attempt_at,id FOR UPDATE SKIP LOCKED LIMIT 1)
          RETURNING *`,
      )
    ).rows[0];
    if (!job) return;
    try {
      await deliver(job);
      await pool.query("UPDATE notification_outbox SET state='sent',last_error=NULL WHERE id=$1", [job.id]);
    } catch {
      const attempts = job.attempts + 1;
      await pool.query("UPDATE notification_outbox SET state=$2,attempts=$3,next_attempt_at=now()+($4*interval '1 second'),last_error='class notice failed' WHERE id=$1", [
        job.id, attempts >= 5 ? "failed" : "pending", attempts, 30 * 2 ** attempts,
      ]);
    }
  }
}

/** Jonli dars eslatmalari: dars kuni ertalab (08:00), 1 soat, 30 daqiqa va 15 daqiqa oldin — har biri bir marta. */
export const LIVE_REMINDERS: { stage: string; from: string; to: string; title: string; body: (title: string, time: string) => string; urgent?: boolean }[] = [
  // Ertalabki: dars kuni (Toshkent) soat 08:00 dan, darsga 1 soatdan ko'proq qolgan bo'lsa.
  { stage: "morning", from: "", to: "", title: "Bugun jonli dars bor", body: (t, h) => `${t} — bugun soat ${h} da. Kechikmang!`, urgent: true },
  { stage: "60", from: "60 minutes", to: "31 minutes", title: "Jonli darsga 1 soat qoldi", body: (t, h) => `${t} — soat ${h} da boshlanadi`, urgent: true },
  { stage: "30", from: "30 minutes", to: "16 minutes", title: "Jonli darsga 30 daqiqa qoldi", body: (t, h) => `${t} — soat ${h} da boshlanadi`, urgent: true },
  { stage: "15", from: "15 minutes", to: "-5 minutes", title: "Jonli darsga 15 daqiqa qoldi", body: (t, h) => `${t} — soat ${h} da. Darsga kirish ochildi`, urgent: true },
];
export async function remindLiveSessions() {
  for (const r of LIVE_REMINDERS) {
    const window =
      r.stage === "morning"
        ? `now() >= (date_trunc('day', s.starts_at AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent') + interval '8 hours'
           AND s.starts_at > now() + interval '61 minutes'
           AND (s.starts_at AT TIME ZONE 'Asia/Tashkent')::date = (now() AT TIME ZONE 'Asia/Tashkent')::date`
        : `s.starts_at <= now() + interval '${r.from}' AND s.starts_at > now() + interval '${r.to}'`;
    const due = (
      await pool.query(
        `INSERT INTO cls_live_reminders(session_id,stage)
           SELECT s.id, $1 FROM cls_live_sessions s JOIN cls_groups g ON g.id=s.group_id
            WHERE s.status='scheduled' AND NOT g.archived AND ${window}
         ON CONFLICT DO NOTHING
         RETURNING session_id`,
        [r.stage],
      )
    ).rows;
    for (const { session_id } of due) {
      const s = (await pool.query("SELECT id,group_id,title,starts_at FROM cls_live_sessions WHERE id=$1", [session_id])).rows[0];
      if (r.stage === "15") await pool.query("UPDATE cls_live_sessions SET reminded_at=now() WHERE id=$1", [s.id]);
      const ids = (await pool.query("SELECT user_id FROM cls_members WHERE group_id=$1 AND status='active'", [s.group_id])).rows.map((x: any) => x.user_id);
      const time = new Date(new Date(s.starts_at).getTime() + TASHKENT).toISOString().slice(11, 16);
      await enqueueClassNotice(ids, s.group_id, { title: r.title, body: r.body(s.title, time), path: "jonli", ref: `remind-${r.stage}-${s.id}`, urgent: r.urgent });
    }
  }
}

/** Jadval bo'yicha dars ochilganda guruhga xabar (bir marta). */
export async function announceOpenedLessons() {
  const opened = (
    await pool.query(
      `UPDATE cls_group_lessons gl SET notified_at=now() FROM cls_lessons l, cls_groups g
        WHERE l.id=gl.lesson_id AND g.id=gl.group_id AND NOT g.archived
          AND gl.notified_at IS NULL AND gl.opens_at <= now() AND gl.opens_at > now()-interval '1 day'
        RETURNING gl.group_id, gl.lesson_id, l.title, l.kind`,
    )
  ).rows;
  for (const o of opened) {
    const ids = (await pool.query("SELECT user_id FROM cls_members WHERE group_id=$1 AND status='active'", [o.group_id])).rows.map((r: any) => r.user_id);
    const label = o.kind === "midterm" ? "Oraliq nazorat ochildi" : o.kind === "final" ? "Yakuniy imtihon ochildi" : "Yangi dars ochildi";
    await enqueueClassNotice(ids, o.group_id, { title: label, body: o.title, path: `dars/${o.lesson_id}`, ref: `open-${o.group_id}-${o.lesson_id}-${Date.now()}` });
  }
}

let lastGuestCleanup = 0;
export function startClassNotifications() {
  setClassNotifier(enqueueClassNotice);
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await remindLiveSessions();
      await announceOpenedLessons();
      await runClassFlow();
      await (await import("./classroom-billing")).runBilling();
      await (await import("./classroom-campaign")).runCampaign();
      await (await import("./classroom-tasks")).pruneRecitationVideos();
      // Sinov havolasi mehmonlari: soatiga bir marta eskilarini tozalash.
      if (Date.now() - lastGuestCleanup > 3600e3) {
        lastGuestCleanup = Date.now();
        await (await import("./classroom-demo")).cleanupGuests();
      }
      await processClassNotices();
    } catch {
      console.error("Class notification worker failed");
    } finally {
      busy = false;
    }
  }, 15000);
  timer.unref();
  return () => clearInterval(timer);
}

export function registerClassPush(app: Express) {
  const P = "/api/platform/class/push";
  setClassNotifier(enqueueClassNotice);
  app.get(P + "/key", route(async () => ({ publicKey: vapid()?.publicKey || null })));
  app.post(P + "/subscribe", requireAuth, route(async (req) => {
    const b = z.object({
      endpoint: z.string().url().max(1000).refine((u) => u.startsWith("https://"), "https"),
      keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }),
    }).parse(req.body);
    await pool.query(
      `INSERT INTO cls_push_subscriptions(endpoint,user_id,p256dh,auth) VALUES($1,$2,$3,$4)
       ON CONFLICT(endpoint) DO UPDATE SET user_id=$2,p256dh=$3,auth=$4`,
      [b.endpoint, String(req.session.userId), b.keys.p256dh, b.keys.auth],
    );
    const count = (await pool.query("SELECT count(*)::int AS n FROM cls_push_subscriptions WHERE user_id=$1", [String(req.session.userId)])).rows[0].n;
    // Bir foydalanuvchida juda ko'p eski qurilma yig'ilmasin.
    if (count > 8)
      await pool.query("DELETE FROM cls_push_subscriptions WHERE endpoint IN (SELECT endpoint FROM cls_push_subscriptions WHERE user_id=$1 ORDER BY created_at LIMIT $2)", [String(req.session.userId), count - 8]);
    return { ok: true };
  }));
  app.post(P + "/unsubscribe", requireAuth, route(async (req) => {
    const b = z.object({ endpoint: z.string().max(1000) }).parse(req.body);
    await pool.query("DELETE FROM cls_push_subscriptions WHERE endpoint=$1 AND user_id=$2", [b.endpoint, String(req.session.userId)]);
    return { ok: true };
  }));
  app.post(P + "/test", requireAuth, route(async (req) => {
    const b = z.object({ groupId: z.string().uuid().optional() }).parse(req.body);
    const uid = String(req.session.userId);
    if (b.groupId) await enqueueClassNotice([uid], b.groupId, { title: "Bildirishnoma yoqildi", body: "Yangi dars, vazifa va xabarlar shu yerga keladi.", path: "", urgent: true });
    else
      await pool.query(
        `INSERT INTO notification_outbox(kind,reference_id,payload,next_attempt_at)
         VALUES('class_notice', $1, json_build_object('userId',$2::text,'title','Bildirishnoma yoqildi','body','Xabarlar, so‘rovlar va vazifalar haqida shu yerga xabar keladi.','path','/ustoz','tag','ustoz'), now())
         ON CONFLICT(kind,reference_id) DO NOTHING`,
        [`test-${Date.now()}:${uid}`, uid],
      );
    return { ok: true };
  }));
}
