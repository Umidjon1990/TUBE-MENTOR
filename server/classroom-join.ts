// Sinov havolasidan guruhga qo'shilish arizasi.
//
// Mehmon sinov sinfxonasida «Guruhga qo'shilish»ni bosadi: ism, telefon, chek rasmi va «shartlarga roziman».
// Ariza o'qituvchiga (kabinet + Telegram bot) boradi. Tasdiqlansa — o'quvchi haqiqiy guruhga to'g'ridan-to'g'ri
// faol a'zo bo'ladi, sinov muddati berilmaydi: to'lovi ariza paytidagi guruh oyining oxirigacha yoziladi
// (faqat qolgan darslar uchun to'lagan), keyingi oydan hamma bilan birga to'laydi. Summa ariza paytida qotadi.
import type { Express, Request } from "express";
import { z } from "zod";
import { pool } from "./db";
import { requireAuth } from "./auth";
import { ClassError, assertNoDuplicatePhone, demoOf, groupStaff, isGuest, needGroup, notifyUsers, requireStaff, route, uuid } from "./classroom";
import { checkAttachment } from "./classroom-chat";
import { classStore } from "./class-storage";
import { cyclePricing } from "./classroom-billing";
import { myGroups } from "./classroom-staff";
import { memberGroups } from "./classroom-demo";

const P = "/api/platform/class";
const userOf = (req: Request) => String(req.session.userId);
const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
const sum = (n: number) => n.toLocaleString("ru-RU").replace(/,/g, " ") + " so‘m";
const day = (d: Date | string) => {
  const t = new Date(new Date(d).getTime() + 5 * 3600e3);
  const M = ["yanvar", "fevral", "mart", "aprel", "may", "iyun", "iyul", "avgust", "sentabr", "oktabr", "noyabr", "dekabr"];
  return `${t.getUTCDate()}-${M[t.getUTCMonth()]}`;
};
export const JOIN_TERMS =
  "Darslar menga ma’qul. Guruh jadvali bo‘yicha jonli darslarga qatnashaman va vazifalarni muddatida bajaraman. To‘lov har oy guruh oyi boshida qilinadi; bu oy uchun faqat qolgan darslar uchun to‘layman. To‘langan summa qaytarilmaydi.";

/** O'quvchining shu guruhga oxirgi arizasi (sinov sahifasi uchun). */
export async function myJoinRequest(groupId: string, userId: string) {
  const r = (
    await pool.query(
      "SELECT id,status,amount,remaining,cycle_end,reason,created_at,decided_at FROM cls_join_requests WHERE group_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 1",
      [groupId, userId],
    )
  ).rows[0];
  const member = (await pool.query("SELECT status FROM cls_members WHERE group_id=$1 AND user_id=$2", [groupId, userId])).rows[0];
  return {
    request: r ? { id: Number(r.id), status: r.status, amount: r.amount, remaining: r.remaining, cycleEnd: r.cycle_end, reason: r.reason, createdAt: r.created_at, decidedAt: r.decided_at } : null,
    joined: member?.status === "active",
  };
}

/** Arizani tasdiqlash yoki rad etish (kabinet va Telegram bot shu funksiyani chaqiradi). */
export async function decideJoinRequest(id: number, actorId: string, action: "approve" | "reject", reason?: string) {
  const head = (await pool.query("SELECT group_id FROM cls_join_requests WHERE id=$1", [id])).rows[0];
  if (!head) fail(404, "Ariza topilmadi");
  const { group } = await needGroup(head.group_id, actorId);
  if (action === "reject" && !(reason || "").trim()) fail(400, "Rad etish sababini yozing");
  // Takroriy hisob: tranzaksiyadan oldin tekshiriladi (bitta ulanishni band qilmaslik uchun).
  if (action === "approve") {
    const pre = (await pool.query("SELECT group_id, user_id, phone, status FROM cls_join_requests WHERE id=$1", [id])).rows[0];
    if (pre?.status === "pending") await assertNoDuplicatePhone(pre.group_id, pre.user_id, pre.phone);
  }
  const c = await pool.connect();
  let r: any;
  try {
    await c.query("BEGIN");
    r = (await c.query("SELECT * FROM cls_join_requests WHERE id=$1 FOR UPDATE", [id])).rows[0];
    if (r.status !== "pending") fail(409, r.status === "approved" ? "Bu ariza allaqachon tasdiqlangan" : "Bu ariza allaqachon rad etilgan");
    if (action === "reject") {
      await c.query("UPDATE cls_join_requests SET status='rejected', reason=$2, decided_by=$3, decided_at=now() WHERE id=$1", [id, reason!.trim().slice(0, 300), actorId]);
    } else {
      // To'lov guruh oyi oxirigacha (ariza paytidagi). Sinov muddati yo'q — to'lagan.
      const until = new Date(r.cycle_end);
      await c.query(
        `INSERT INTO cls_members(group_id,user_id,status,phone,display_name,joined_at,paid_until,trial_until)
         VALUES($1,$2,'active',$3,$4,now(),$5,NULL)
         ON CONFLICT(group_id,user_id) DO UPDATE SET status='active', phone=EXCLUDED.phone, display_name=EXCLUDED.display_name,
           joined_at=CASE WHEN cls_members.status='active' THEN cls_members.joined_at ELSE now() END,
           paid_until=GREATEST(COALESCE(cls_members.paid_until, EXCLUDED.paid_until), EXCLUDED.paid_until),
           trial_until=NULL, promise_until=NULL, removal_due_at=NULL`,
        [r.group_id, r.user_id, r.phone, r.full_name, until],
      );
      const pay = (
        await c.query(
          `INSERT INTO cls_payments(group_id,user_id,amount,paid_on,note,file_key,file_mime,file_name,file_size,status,period_from,period_to,decided_by,decided_at)
           VALUES($1,$2,$3,($4::timestamptz + interval '5 hours')::date,$5,$6,$7,$8,$9,'approved',now(),$10,$11,now()) RETURNING id`,
          [r.group_id, r.user_id, r.amount, r.created_at, `Sinov havolasidan qo‘shilish: ${r.remaining} ta dars`, r.file_key, r.file_mime, r.file_name, r.file_size, until, actorId],
        )
      ).rows[0];
      await c.query("UPDATE cls_join_requests SET status='approved', payment_id=$2, decided_by=$3, decided_at=now() WHERE id=$1", [id, pay.id, actorId]);
    }
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  {
    const who = (await pool.query("SELECT full_name FROM users WHERE id=$1", [actorId])).rows[0]?.full_name || "";
    const { markBotCards } = await import("./class-bot");
    await markBotCards("jr", String(id), action === "approve" ? `✅ Qabul qilindi — ${who}` : `❌ Rad etildi — ${who}: ${(reason || "").trim()}`).catch(() => undefined);
  }
  if (action === "approve")
    await notifyUsers([r.user_id], r.group_id, {
      title: "Guruhga qabul qilindingiz",
      body: `${group.name}: to‘lovingiz tasdiqlandi, darslar ochildi. Kurs ${day(r.cycle_end)}gacha to‘langan.`,
      path: "darslar",
      ref: `join-request-${id}`,
      tag: "billing",
    });
  return { id, status: action === "approve" ? "approved" : "rejected", name: r.full_name as string, groupName: group.name as string };
}

export function registerClassJoin(app: Express) {
  /* ---------- O'quvchi (sinov sinfxonasidan): ariza holati va yuborish ---------- */
  app.get(P + "/groups/:id/join-request", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const demo = await demoOf(id);
    if (!demo) return fail(404, "Sinov sinfxonasi topilmadi");
    const m = (await pool.query("SELECT 1 FROM cls_members WHERE group_id=$1 AND user_id=$2 AND status='active'", [id, uid])).rowCount;
    if (!m) fail(403, "Avval sinov havolasi orqali kiring");
    const u = (await pool.query("SELECT full_name,phone,is_guest FROM users WHERE id=$1", [uid])).rows[0];
    const price = await cyclePricing(demo.source);
    return {
      ...(await myJoinRequest(demo.source, uid)),
      groupId: demo.source,
      terms: JOIN_TERMS,
      price: price && price.price ? { amount: price.amount, remaining: price.remaining, perLesson: price.perLesson, monthly: price.price, cycleEnd: price.cycleEnd } : null,
      me: { fullName: u?.is_guest ? "" : u?.full_name || "", phone: u?.phone || "", guest: !!u?.is_guest },
    };
  }));

  app.post(P + "/groups/:id/join-request", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const demo = await demoOf(id);
    if (!demo) return fail(404, "Sinov sinfxonasi topilmadi");
    if (!(await pool.query("SELECT 1 FROM cls_members WHERE group_id=$1 AND user_id=$2 AND status='active'", [id, uid])).rowCount) fail(403, "Avval sinov havolasi orqali kiring");
    if (await isGuest(uid)) fail(409, "Avval telefon raqamingiz va kirish kodingiz bilan ro‘yxatdan o‘ting");
    if ((await memberGroups(uid, demo.source)).length) fail(409, "Siz allaqachon guruhimiz o‘quvchisisiz — to‘lov qilmasdan «Shu guruhga o‘tish» tugmasi orqali guruhingizni almashtiring");
    const b = z.object({
      fullName: z.string().trim().min(3, "Ism-familiyani to‘liq yozing").max(80),
      phone: z.string().trim().transform((v) => v.replace(/[\s()-]/g, "")).pipe(z.string().regex(/^\+?\d{9,15}$/, "Telefon raqami noto‘g‘ri")),
      agree: z.literal(true, { errorMap: () => ({ message: "Shartlarga rozilikni belgilang" }) }),
      file: z.object({ data: z.string().min(10), mime: z.string().max(100), name: z.string().max(200) }, { required_error: "To‘lov chekini biriktiring" }),
    }).parse(req.body);
    const real = demo.source;
    const g = (await pool.query("SELECT name, archived FROM cls_groups WHERE id=$1", [real])).rows[0];
    if (!g || g.archived) fail(404, "Guruh topilmadi");
    if ((await pool.query("SELECT 1 FROM cls_members WHERE group_id=$1 AND user_id=$2 AND status='active'", [real, uid])).rowCount) fail(409, "Siz allaqachon guruh a’zosisiz");
    if ((await pool.query("SELECT 1 FROM cls_join_requests WHERE group_id=$1 AND user_id=$2 AND status='pending'", [real, uid])).rowCount)
      fail(409, "Arizangiz allaqachon yuborilgan — o‘qituvchi tekshirmoqda");
    await assertNoDuplicatePhone(real, uid, b.phone);
    const price = await cyclePricing(real);
    if (!price?.price || !price.amount) fail(409, "Kurs narxi hali belgilanmagan. O‘qituvchiga murojaat qiling");
    const file = checkAttachment(Buffer.from(b.file.data, "base64"), b.file.mime, b.file.name);
    if (file.kind === "voice") fail(415, "Chekni rasm yoki PDF qilib yuboring");
    const key = `class/join/${real}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${file.ext}`;
    await classStore().put(key, file.data, file.mime);
    const r = (
      await pool.query(
        `INSERT INTO cls_join_requests(group_id,user_id,full_name,phone,amount,remaining,cycle_end,file_key,file_mime,file_name,file_size)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [real, uid, b.fullName, b.phone, price!.amount, price!.remaining, price!.cycleEnd, key, file.mime, file.name, file.data.length],
      ).catch((e: any) => (e?.code === "23505" ? fail(409, "Arizangiz allaqachon yuborilgan — o‘qituvchi tekshirmoqda") : Promise.reject(e)))
    ).rows[0];
    const rid = Number(r.id);
    const teachers = (await groupStaff(real)).filter((s) => s.role === "teacher").map((s) => s.user_id);
    await notifyUsers(teachers, real, {
      title: "Guruhga qo‘shilish arizasi",
      body: `${b.fullName} — ${sum(price!.amount!)} (${price!.remaining} ta dars) · ${g.name}`,
      path: "",
      ref: `join-request-new-${rid}`,
      tag: "billing",
    });
    // Telegram: chek rasmi va «Tasdiqlash / Rad etish» tugmalari (bot ulanmagan bo'lsa jim o'tadi).
    try {
      const { sendJoinRequestToAdmins } = await import("./class-bot");
      await sendJoinRequestToAdmins(rid);
    } catch (e) {
      console.warn("[join-request] telegram", (e as Error).message);
    }
    return myJoinRequest(real, uid);
  }));

  /* ---------- O'qituvchi: arizalar ---------- */
  app.get(P + "/staff/join-requests", requireStaff, route(async (req) => {
    const groups = (await myGroups(userOf(req))).map((g: any) => g.id);
    if (!groups.length) return { requests: [], pending: 0 };
    const rows = (
      await pool.query(
        `SELECT r.id,r.group_id,r.user_id,r.full_name,r.phone,r.amount,r.remaining,r.cycle_end,r.file_mime,r.status,r.reason,r.created_at,r.decided_at,
                g.name AS group_name, d.full_name AS decided_by_name
           FROM cls_join_requests r JOIN cls_groups g ON g.id=r.group_id LEFT JOIN users d ON d.id=r.decided_by
          WHERE r.group_id = ANY($1::uuid[]) AND (r.status='pending' OR r.created_at > now() - interval '30 days')
          ORDER BY (r.status='pending') DESC, r.created_at DESC LIMIT 200`,
        [groups],
      )
    ).rows.map((r: any) => ({ ...r, id: Number(r.id) }));
    return { requests: rows, pending: rows.filter((r: any) => r.status === "pending").length };
  }));

  app.get(P + "/join-requests/:rid/file", requireAuth, async (req, res, next) => {
    try {
      const rid = z.coerce.number().int().positive().parse(req.params.rid), uid = userOf(req);
      const r = (await pool.query("SELECT * FROM cls_join_requests WHERE id=$1", [rid])).rows[0];
      let ok = !!r && r.user_id === uid;
      if (r && !ok) ok = await needGroup(r.group_id, uid, "view").then(() => true, () => false);
      if (!ok) return res.status(404).json({ message: "Chek topilmadi" });
      const f = await classStore().get(r.file_key);
      if (!f) return res.status(404).json({ message: "Chek topilmadi" });
      res.set({ "Content-Type": r.file_mime, "Cache-Control": "private, max-age=300", "Content-Disposition": `inline; filename="ariza-${rid}.${r.file_key.split(".").pop()}"`, "X-Content-Type-Options": "nosniff" });
      res.end(f.data);
    } catch (e) {
      next(e);
    }
  });

  app.post(P + "/admin/join-requests/:rid/decide", requireStaff, route(async (req) => {
    const rid = z.coerce.number().int().positive().parse(req.params.rid);
    const b = z.object({ action: z.enum(["approve", "reject"]), reason: z.string().trim().max(300).optional() }).parse(req.body);
    return decideJoinRequest(rid, userOf(req), b.action, b.reason);
  }));
}
