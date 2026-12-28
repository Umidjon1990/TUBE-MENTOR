// Sinfxona moliyasi: sinov haftasi, oylik to'lov (chek orqali), nasiya, eslatmalar va ogohlantirib chiqarish.
//
// Model sodda: har bir o'quvchida bitta sana — «…gacha to'langan» (paid_until). Tasdiqlangan chek uni uzaytiradi.
// Hisob davri o'quvchi qo'shilgan kundan boshlanadi: sinov haftasi birinchi oyning ichida (real darslar hisobidan).
// Holatlar: off (guruhda to'lov o'chiq) · exempt (imtiyozli) · paid · review (chek tekshirilmoqda) · promise (nasiya)
//           · trial · grace (muddat o'tdi, imtiyoz kuni) · overdue (darslar yopiq).
// Yopilganda ham «Kurs to'lovi» sahifasi, guruh bosh sahifasi va chat ochiq qoladi — o'quvchi to'lab, qayta ochadi.
import type { Express, NextFunction, Request, Response } from "express";
import { z } from "zod";
import { sumField } from "./money";
import { pool } from "./db";
import { requireAuth } from "./auth";
import { ClassError, groupRole, groupStaff, isTestUser, membership, needGroup, notifyUsers, requireStaff, route, uuid } from "./classroom";
import { checkAttachment } from "./classroom-chat";
import { classStore } from "./class-storage";
import { myGroups } from "./classroom-staff";

const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
const userOf = (req: Request) => String(req.session.userId);
const DAY = 86400e3;
const TASHKENT = 5 * 3600e3;
/** Toshkent bo'yicha kun oxiri (23:59:59) — nasiya va qo'lda belgilangan sanalar uchun. */
const endOfDay = (ymd: string) => new Date(Date.parse(ymd + "T23:59:59Z") - TASHKENT);
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Sana noto‘g‘ri");
const addMonths = (d: Date, n: number) => {
  const t = new Date(d.getTime() + TASHKENT);
  const day = t.getUTCDate();
  t.setUTCDate(1);
  t.setUTCMonth(t.getUTCMonth() + n);
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(day, last));
  return new Date(t.getTime() - TASHKENT);
};
const fmt = (d: Date | string) => {
  const t = new Date(new Date(d).getTime() + TASHKENT);
  const M = ["yanvar", "fevral", "mart", "aprel", "may", "iyun", "iyul", "avgust", "sentabr", "oktabr", "noyabr", "dekabr"];
  return `${t.getUTCDate()}-${M[t.getUTCMonth()]}`;
};

/** Savollar uchun murojaat: Telegram kanal admini. */
export const PAY_CONTACT = "@zamonaviytalimuz Telegram kanali adminiga";
const WD = ["yakshanba", "dushanba", "seshanba", "chorshanba", "payshanba", "juma", "shanba"];
const localDay = (d: Date | number) => new Date(new Date(d).getTime() + TASHKENT).toISOString().slice(0, 10);
const hhmm = (d: Date | string) => new Date(new Date(d).getTime() + TASHKENT).toISOString().slice(11, 16);
/** «7-dekabr (dushanba), 18:00» */
const when = (d: Date | string) => `${fmt(d)} (${WD[new Date(new Date(d).getTime() + TASHKENT).getUTCDay()]}), ${hhmm(d)}`;
const hoursLeft = (ms: number) => {
  const h = Math.floor(ms / 3600e3), m = Math.max(1, Math.round((ms % 3600e3) / 60e3));
  return h ? `${h} soat${m >= 5 ? ` ${m} daqiqa` : ""}` : `${m} daqiqa`;
};

export type BillingState = "off" | "blocked" | "exempt" | "paid" | "review" | "promise" | "trial" | "grace" | "overdue";
type MemberRow = { trial_until: Date | null; paid_until: Date | null; promise_until: Date | null; billing_exempt: boolean; billing_blocked?: boolean; removal_due_at?: Date | null };
type GroupRow = { billing_enabled: boolean; grace_days: number; trial_days: number; monthly_price: number | null };

/** Yanvar to'lovi uchun umumiy imtiyoz: 5-yanvar 23:59 gacha to'lamaganlarning darslari ham ochiq turadi. */
export const payFloor = () => Number(process.env.CLASS_PAY_FLOOR ?? Date.parse("2027-01-05T23:59:59+05:00"));

export function billingState(g: GroupRow, m: MemberRow, pending: boolean, now = Date.now()) {
  const t = (d: Date | null) => (d ? new Date(d).getTime() : null);
  const paid = t(m.paid_until), trial = t(m.trial_until), promise = t(m.promise_until);
  const dueAt = paid ?? trial; // keyingi to'lov sanasi: to'langan bo'lsa — davr oxiri, bo'lmasa — sinov oxiri
  let state: BillingState;
  if (!g.billing_enabled) state = "off";
  else if (m.billing_blocked) state = "blocked"; // o'qituvchi qo'lda yopgan — faqat o'qituvchi ochadi
  else if (m.billing_exempt) state = "exempt";
  else if (paid && paid > now) state = "paid";
  else if (pending) state = "review";
  else if (promise && promise > now) state = "promise";
  else if (!paid && trial && trial > now) state = "trial";
  else if (dueAt && now < dueAt + g.grace_days * DAY) state = "grace";
  else if (!dueAt) state = "trial"; // sinov hali boshlanmagan (bir lahza) — yopmaymiz
  else if (now < payFloor()) state = "grace";
  else state = "overdue";
  const lock = dueAt ? Math.max(dueAt + g.grace_days * DAY, now < payFloor() ? payFloor() : 0) : null;
  return { state, locked: state === "overdue" || state === "blocked", dueAt: dueAt ? new Date(dueAt) : null, lockAt: lock ? new Date(lock) : null };
}

/** Sinov va oldindan to'lov qilganlar: faol a'zoga birinchi marta sana qo'yish (qaysi yo'l bilan faollashganidan qat'i nazar). */
export async function seedBilling(groupId?: string) {
  const where = groupId ? "AND g.id=$1" : "";
  const args = groupId ? [groupId] : [];
  // To'lov qilganlar ro'yxatidagi raqam — qo'shilgan kundan 1 oy to'langan.
  await pool.query(
    `UPDATE cls_members m SET paid_until = m.joined_at + interval '1 month'
       FROM cls_groups g
      WHERE g.id=m.group_id AND g.billing_enabled ${where} AND m.status='active' AND m.paid_until IS NULL AND m.trial_until IS NULL
        AND EXISTS (SELECT 1 FROM cls_preapproved p WHERE p.group_id=m.group_id AND p.phone = right(regexp_replace(COALESCE(m.phone,''),'\\D','','g'),9))`,
    args,
  );
  await pool.query(
    `UPDATE cls_members m SET trial_until = COALESCE(g.trial_until, now() + make_interval(days => g.trial_days))
       FROM cls_groups g
      WHERE g.id=m.group_id AND g.billing_enabled ${where} AND m.status='active' AND m.paid_until IS NULL AND m.trial_until IS NULL`,
    args,
  );
}

async function memberBilling(groupId: string, userId: string) {
  const r = (
    await pool.query(
      `SELECT m.*, g.billing_enabled, g.grace_days, g.trial_days, g.monthly_price,
              EXISTS (SELECT 1 FROM cls_payments p WHERE p.group_id=m.group_id AND p.user_id=m.user_id AND p.status='pending') AS pending
         FROM cls_members m JOIN cls_groups g ON g.id=m.group_id WHERE m.group_id=$1 AND m.user_id=$2`,
      [groupId, userId],
    )
  ).rows[0];
  if (!r) return null;
  if (r.billing_enabled && r.status === "active" && !r.trial_until && !r.paid_until) {
    await seedBilling(groupId);
    return memberBilling(groupId, userId);
  }
  return { row: r, ...billingState(r, r, r.pending) };
}

/** O'quvchiga ko'rsatiladigan to'lov holati (guruh bosh sahifasi va «Kurs to'lovi» uchun). */
export async function billingInfo(groupId: string, userId: string) {
  // Sinov hisobi («o'quvchi sifatida kirish»): to'lov qulfi va ogohlantirishlar ko'rsatilmaydi.
  if (await isTestUser(userId)) return null;
  const b = await memberBilling(groupId, userId);
  if (!b || b.state === "off") return null;
  const r = b.row;
  return {
    state: b.state,
    locked: b.locked,
    dueAt: b.dueAt,
    lockAt: b.lockAt,
    trialUntil: r.trial_until,
    paidUntil: r.paid_until,
    promiseUntil: r.promise_until,
    removalAt: r.removal_due_at,
    price: r.monthly_price,
    // Birinchi to'lov: kech qo'shilgan bo'lsa — faqat qolgan darslar uchun.
    firstPayment: r.paid_until ? null : await cyclePricing(groupId, new Date(r.joined_at)),
  };
}

/** Yopiladigan bo'limlar: darslar, topshiriqlar, jonli dars, natijalar. Bosh sahifa, chat va to'lov ochiq qoladi. */
const LOCKED = /^\/api\/platform\/class\/groups\/([0-9a-f-]{36})\/(lessons|parts|flow|tasks|live|results|tts|review)(\/|$)/i;
const LIVE = /^\/api\/platform\/class\/live\/([^/]+)\/(join|recording|watch)$/i;

export function registerClassBilling(app: Express) {
  const P = "/api/platform/class";

  app.use(async (req: Request, res: Response, next: NextFunction) => {
    const m = LOCKED.exec(req.path), live = m ? null : LIVE.exec(req.path);
    if ((!m && !live) || !req.session?.userId) return next();
    try {
      const uid = String(req.session.userId);
      const sess = m ? null : (await pool.query("SELECT group_id, lesson_id FROM cls_live_sessions WHERE id::text=$1", [live![1]])).rows[0];
      const groupId = m ? m[1] : sess?.group_id;
      if (!groupId || (await groupRole(groupId, uid))) return next();
      // Qarz sababli yopilgan kabinet (31-dekabrgacha topshirilmagan darslar): faqat o'qituvchi ochadi.
      if ((await pool.query("SELECT 1 FROM cls_members WHERE group_id=$1 AND user_id=$2 AND debt_locked_at IS NOT NULL", [groupId, uid])).rowCount) {
        res.status(403).json({ message: "Dars qarzlari 31-dekabrgacha topshirilmagani uchun kabinetingiz yopildi.", code: "debt_locked" });
        return;
      }
      // Dars yozuvi boshqa guruhda ham ishlatiladi (masalan, «Video darslik» guruhi jonli guruh yozuvini ko'radi).
      // Yozuv uchun: o'quvchi shu dars bor guruhlarning birortasida to'lagan bo'lsa — ochiq; hammasida qarz bo'lsa — yopiq.
      if (sess?.lesson_id && live![2] !== "join" && !(await isTestUser(uid))) {
        const gs = (await pool.query(
          `SELECT DISTINCT m.group_id FROM cls_members m JOIN cls_groups g ON g.id=m.group_id
            WHERE m.user_id=$1 AND m.status='active'
              AND (g.id=$3 OR g.video_of=$3 OR EXISTS(SELECT 1 FROM cls_group_lessons gl WHERE gl.group_id=g.id AND gl.lesson_id=$2))`,
          [uid, sess.lesson_id, groupId],
        )).rows.map((r: any) => r.group_id as string);
        if (gs.length) {
          let open = false;
          for (const g of gs) {
            const ob = await memberBilling(g, uid);
            if (!ob || !ob.locked) { open = true; break; }
          }
          if (open) return next();
          res.status(403).json({ message: `To‘lov qilinmagani uchun darslar yopildi. «Kurs to‘lovi» bo‘limida to‘lov qilib chekni yuboring — tasdiqlangach darslar ochiladi. Savollar bo‘yicha ${PAY_CONTACT} yozing.`, code: "billing_locked" });
          return;
        }
      }
      const b = await memberBilling(groupId, uid);
      if (!b || b.row.status !== "active" || (await isTestUser(uid))) return next();
      if (b.locked) {
        res.status(403).json({ message: `To‘lov qilinmagani uchun darslar yopildi. «Kurs to‘lovi» bo‘limida to‘lov qilib chekni yuboring — tasdiqlangach darslar ochiladi. Savollar bo‘yicha ${PAY_CONTACT} yozing.`, code: "billing_locked" });
        return;
      }
      // Intizom bloki (12 jarima balli): darslar yopiq, «Intizom» sahifasi (flow) ochiq qoladi.
      if (b.row.discipline_blocked && m?.[2] !== "flow") {
        res.status(403).json({ message: "Jarima ballari 12 ga yetgani uchun darslar vaqtincha bloklandi. Blokdan ochish uchun o‘qituvchingizga yozing.", code: "discipline_locked" });
        return;
      }
      next();
    } catch (e) {
      next(e);
    }
  });

  /* ---------------- O'quvchi ---------------- */
  app.get(P + "/groups/:id/billing", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const { group, teacher } = await membership(id, uid);
    if (teacher) return { enabled: group.billing_enabled, info: null, payments: [] };
    const teacherGroup = group.audience === "teachers";
    const payments = (
      await pool.query(
        "SELECT id,amount,paid_on,note,status,reason,period_from,period_to,created_at,decided_at FROM cls_payments WHERE group_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 20",
        [id, uid],
      )
    ).rows;
    if (teacherGroup) {
      // O'qituvchilar guruhi: Bepul hammaga; Standart — chek yuborib, tasdiqlangach 1 oy.
      const m = (await pool.query("SELECT paid_until FROM cls_members WHERE group_id=$1 AND user_id=$2", [id, uid])).rows[0];
      const paidUntil = m?.paid_until || null;
      return {
        enabled: true,
        info: null,
        payments,
        teacherPlan: { tier: paidUntil && new Date(paidUntil).getTime() > Date.now() ? "standart" : "free", paidUntil, price: Number(group.monthly_price) || TEACHER_STANDART },
      };
    }
    return { enabled: group.billing_enabled, info: await billingInfo(id, uid), payments };
  }));

  app.post(P + "/groups/:id/payments", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const { group, teacher } = await membership(id, uid);
    if (teacher) fail(400, "O‘qituvchi chek yubormaydi");
    // O'qituvchi tariflari: hozircha faqat Bepul; Standart tez kunda ochiladi.
    if (group.audience === "teachers") fail(403, "Standart tarif hozircha yopiq — tez kunda ochiladi");
    if (!group.billing_enabled) fail(400, "Bu guruhda to‘lov yoqilmagan");
    const b = z.object({
      amount: sumField(),
      paidOn: ymd,
      note: z.string().trim().max(300).optional(),
      file: z.object({ data: z.string().min(10), mime: z.string().max(100), name: z.string().max(200) }),
    }).parse(req.body);
    const day = Date.parse(b.paidOn + "T00:00:00Z");
    if (day > Date.now() + TASHKENT + DAY || day < Date.now() - 120 * DAY) fail(400, "To‘lov sanasini tekshiring");
    const pending = (await pool.query("SELECT 1 FROM cls_payments WHERE group_id=$1 AND user_id=$2 AND status='pending'", [id, uid])).rowCount;
    if (pending) fail(409, "Avvalgi chekingiz hali tekshirilmoqda. Natijasini kuting");
    const file = checkAttachment(Buffer.from(b.file.data, "base64"), b.file.mime, b.file.name);
    if (file.kind === "voice") fail(415, "Chekni rasm yoki PDF qilib yuboring");
    const key = `class/payments/${id}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${file.ext}`;
    await classStore().put(key, file.data, file.mime);
    const p = (
      await pool.query(
        `INSERT INTO cls_payments(group_id,user_id,amount,paid_on,note,file_key,file_mime,file_name,file_size)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,amount,paid_on,note,status,created_at`,
        [id, uid, b.amount, b.paidOn, b.note || null, key, file.mime, file.name, file.data.length],
      )
    ).rows[0];
    const name = (await pool.query("SELECT COALESCE(NULLIF(m.display_name,''),u.full_name) AS n FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.user_id=$2", [id, uid])).rows[0]?.n;
    await notifyUsers((await groupStaff(id)).filter((s) => s.role === "teacher").map((s) => s.user_id), id, {
      title: "Yangi to‘lov cheki",
      body: `${name || "O‘quvchi"} — ${b.amount.toLocaleString("ru-RU").replace(/,/g, " ")} so‘m · ${group.name}`,
      path: "",
      ref: `pay-${p.id}`,
      tag: "billing",
    });
    import("./class-bot").then((m) => m.sendPaymentToAdmins(Number(p.id))).catch((e) => console.warn("[payment] bot", (e as Error).message));
    return { payment: p };
  }));

  /** Chek fayli: o'quvchining o'zi yoki shu guruh xodimi. */
  app.get(P + "/payments/:pid/file", requireAuth, async (req, res, next) => {
    try {
      const pid = z.coerce.number().int().positive().parse(req.params.pid), uid = userOf(req);
      const p = (await pool.query("SELECT * FROM cls_payments WHERE id=$1", [pid])).rows[0];
      if (!p || (p.user_id !== uid && !(await groupRole(p.group_id, uid)))) return res.status(404).json({ message: "Chek topilmadi" });
      const f = await classStore().get(p.file_key);
      if (!f) return res.status(404).json({ message: "Chek topilmadi" });
      res.set({ "Content-Type": p.file_mime, "Cache-Control": "private, max-age=300", "Content-Disposition": `inline; filename="chek-${pid}.${p.file_key.split(".").pop()}"`, "X-Content-Type-Options": "nosniff" });
      res.end(f.data);
    } catch (e) {
      next(e);
    }
  });

  /* ---------------- O'qituvchi: Moliya ---------------- */
  /** Guruh to'lov sozlamalari: yoqish, sinov kunlari, imtiyoz kuni, oylik summa. */
  app.put(P + "/admin/groups/:id/billing", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req));
    const b = z.object({
      enabled: z.boolean(),
      trialDays: z.number().int().min(0).max(30).default(7),
      graceDays: z.number().int().min(0).max(7).default(1),
      monthlyPrice: sumField(0).nullable().default(null),
      // Hammaga bitta sinov tugash kuni (YYYY-MM-DD, Toshkent kun oxiri); null — qo'shilgan kundan trialDays.
      trialUntil: ymd.nullable().optional(),
    }).parse(req.body);
    const g = (
      await pool.query(
        `UPDATE cls_groups SET billing_enabled=$2, trial_days=$3, grace_days=$4, monthly_price=$5,
                trial_until=CASE WHEN $6::boolean THEN $7::timestamptz ELSE trial_until END
          WHERE id=$1 RETURNING id,billing_enabled,trial_days,grace_days,monthly_price,trial_until`,
        [id, b.enabled, b.trialDays, b.graceDays, b.monthlyPrice || null, b.trialUntil !== undefined, b.trialUntil ? endOfDay(b.trialUntil) : null],
      )
    ).rows[0];
    if (b.enabled) await seedBilling(id);
    return { group: g };
  }));

  app.get(P + "/staff/finance", requireStaff, route(async (req) => {
    const me = userOf(req);
    const groups = (await myGroups(me)).map((g) => g.id);
    const only = req.query.group ? uuid.parse(req.query.group) : null;
    if (only && !groups.includes(only)) fail(404, "Guruh topilmadi");
    const ids = only ? [only] : groups;
    if (!ids.length) return { groups: [], members: [], payments: [], counts: {}, monthSum: 0 };
    await seedBilling();
    const gs = (await pool.query(
      `SELECT g.id,g.name,g.billing_enabled,g.trial_days,g.grace_days,g.monthly_price FROM cls_groups g
        WHERE g.id = ANY($1::uuid[]) AND NOT g.archived AND g.audience='students' ORDER BY g.created_at DESC`,
      [groups],
    )).rows;
    const billed = gs.filter((g: any) => g.billing_enabled && ids.includes(g.id)).map((g: any) => g.id);
    const rows = billed.length
      ? (
          await pool.query(
            `SELECT m.group_id,m.user_id,m.phone,m.joined_at,m.trial_until,m.paid_until,m.promise_until,m.billing_exempt,m.billing_blocked,m.removal_due_at,
                    lp.amount AS last_amount, lp.full_amount AS last_full, lp.paid_on AS last_paid_on, lp.source AS last_source,
                    COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, g.name AS group_name, g.billing_enabled,g.grace_days,g.trial_days,g.monthly_price,
                    EXISTS (SELECT 1 FROM cls_payments p WHERE p.group_id=m.group_id AND p.user_id=m.user_id AND p.status='pending') AS pending
               FROM cls_members m JOIN users u ON u.id=m.user_id JOIN cls_groups g ON g.id=m.group_id
               LEFT JOIN LATERAL (SELECT amount, full_amount, paid_on, source FROM cls_payments p
                                   WHERE p.group_id=m.group_id AND p.user_id=m.user_id AND p.status='approved'
                                   ORDER BY p.decided_at DESC NULLS LAST, p.id DESC LIMIT 1) lp ON true
              WHERE m.group_id = ANY($1::uuid[]) AND m.status='active' AND NOT u.is_test ORDER BY name`,
            [billed],
          )
        ).rows
      : [];
    const members = rows.map((r: any) => {
      const s = billingState(r, r, r.pending);
      return {
        groupId: r.group_id, groupName: r.group_name, userId: r.user_id, name: r.name, phone: r.phone, joinedAt: r.joined_at,
        trialUntil: r.trial_until, paidUntil: r.paid_until, promiseUntil: r.promise_until, exempt: r.billing_exempt, blocked: r.billing_blocked, removalAt: r.removal_due_at,
        state: s.state, dueAt: s.dueAt, lockAt: s.lockAt,
        lastPayment: r.last_amount ? { amount: Number(r.last_amount), full: r.last_full ? Number(r.last_full) : null, paidOn: r.last_paid_on, source: r.last_source } : null,
        // Qisman to'lagan: oxirgi tasdiqlangan to'lov to'liq summadan kam va hozir to'langan davrda.
        partial: s.state === "paid" && !!r.last_amount && !!r.last_full && Number(r.last_amount) < Number(r.last_full),
      };
    });
    const counts: Record<string, number> = { total: members.length };
    for (const m of members) {
      counts[m.state] = (counts[m.state] || 0) + 1;
      if (m.partial) counts.partial = (counts.partial || 0) + 1;
    }
    const payments = billed.length
      ? (
          await pool.query(
            `SELECT p.id,p.group_id,p.user_id,p.amount,p.paid_on,p.note,p.status,p.reason,p.created_at,p.file_mime,p.period_to,p.decided_at,p.source,p.method,p.full_amount,p.discount,
                    COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, g.name AS group_name, g.monthly_price, m.paid_until, m.joined_at, d.full_name AS decided_by_name
               FROM cls_payments p JOIN users u ON u.id=p.user_id JOIN cls_groups g ON g.id=p.group_id
               LEFT JOIN cls_members m ON m.group_id=p.group_id AND m.user_id=p.user_id
               LEFT JOIN users d ON d.id=p.decided_by
              WHERE p.group_id = ANY($1::uuid[]) AND (p.status='pending' OR p.created_at > now() - interval '45 days')
              ORDER BY (p.status='pending') DESC, p.created_at DESC LIMIT 200`,
            [billed],
          )
        ).rows
      : [];
    for (const p of payments as any[]) {
      p.suggestedUntil = p.monthUntil = nextPeriod(p).to;
      p.expectedAmount = p.monthly_price ? Number(p.monthly_price) : null;
      // Kech qo'shilganning birinchi to'lovi: guruh davri oxirigacha va kutilgan summa (qolgan darslar).
      if (!p.paid_until && p.joined_at) {
        const cyc = await cyclePricing(p.group_id, new Date(p.joined_at));
        if (cyc && cyc.held > 0) Object.assign(p, { suggestedUntil: cyc.cycleEnd > new Date() ? cyc.cycleEnd : p.suggestedUntil, expectedAmount: cyc.amount, remainingLessons: cyc.remaining });
      }
    }
    const local = new Date(Date.now() + TASHKENT);
    const monthStart = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - TASHKENT);
    const monthSum = billed.length
      ? Number((await pool.query("SELECT COALESCE(sum(amount),0)::bigint AS s FROM cls_payments WHERE group_id = ANY($1::uuid[]) AND status='approved' AND decided_at >= $2", [billed, monthStart])).rows[0].s)
      : 0;
    return { groups: gs, members, payments, counts, monthSum };
  }));

  /** Chekni tasdiqlash (sukut: +1 oy) yoki rad etish (sababi bilan). Guruh o'qituvchisi yoki admin. */
  app.post(P + "/admin/payments/:pid/decide", requireStaff, route(async (req) => {
    const pid = z.coerce.number().int().positive().parse(req.params.pid), me = userOf(req);
    const b = z.object({
      action: z.enum(["approve", "reject"]),
      reason: z.string().trim().max(300).optional(),
      paidUntil: ymd.optional(),
      discount: z.boolean().optional(),
      /** O'quvchi chekda xato summa yozgan bo'lsa — tasdiqlashda chekdagi to'g'ri summa. */
      amount: sumField().optional(),
    }).parse(req.body);
    await decidePayment(pid, me, b);
    return { ok: true };
  }));

  /** Tasdiqlangan chekni bekor qilish (masalan, bir to'lov uchun chek ikki marta yuborilgan). «…gacha to'langan» sana
   *  qolgan tasdiqlangan to'lovlar bo'yicha qayta hisoblanadi; o'quvchiga xabar bormaydi. */
  app.post(P + "/admin/payments/:pid/void", requireStaff, route(async (req) => {
    const pid = z.coerce.number().int().positive().parse(req.params.pid), me = userOf(req);
    const b = z.object({ reason: z.string().trim().min(2).max(300) }).parse(req.body);
    const p = (await pool.query("SELECT * FROM cls_payments WHERE id=$1", [pid])).rows[0] || fail(404, "Chek topilmadi");
    await needGroup(p.group_id, me);
    if (p.status !== "approved") fail(409, "Faqat tasdiqlangan to‘lovni bekor qilish mumkin");
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("UPDATE cls_payments SET status='rejected', reason=$2, decided_by=$3, decided_at=now() WHERE id=$1", [pid, "Bekor qilindi: " + b.reason, me]);
      const m = (await c.query("SELECT paid_until FROM cls_members WHERE group_id=$1 AND user_id=$2 FOR UPDATE", [p.group_id, p.user_id])).rows[0];
      // Shu to'lov muddatni uzaytirgan bo'lsa — muddat uning davri qadar qisqaradi.
      if (m?.paid_until && p.period_from && p.period_to && new Date(m.paid_until).getTime() <= new Date(p.period_to).getTime() + 60_000) {
        const rest = (await c.query("SELECT max(period_to) AS t FROM cls_payments WHERE group_id=$1 AND user_id=$2 AND status='approved' AND id<>$3", [p.group_id, p.user_id, pid])).rows[0]?.t;
        const until = rest && new Date(rest) > new Date(p.period_from) ? rest : p.period_from;
        await c.query("UPDATE cls_members SET paid_until=$3 WHERE group_id=$1 AND user_id=$2", [p.group_id, p.user_id, until]);
      }
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
    return { ok: true };
  }));

  /** Tasdiqlangan to'lov summasini tuzatish (o'quvchi chekda boshqa summa yozgan yoki xato kiritilgan). Muddat o'zgarmaydi,
   *  o'quvchiga xabar bormaydi; eski summa izohda qoladi. Summa to'liq narxdan kam bo'lsa — «qisman» bo'lib ko'rinadi. */
  app.post(P + "/admin/payments/:pid/amount", requireStaff, route(async (req) => {
    const pid = z.coerce.number().int().positive().parse(req.params.pid), me = userOf(req);
    const b = z.object({ amount: sumField(), reason: z.string().trim().max(200).optional() }).parse(req.body);
    const p = (await pool.query("SELECT * FROM cls_payments WHERE id=$1", [pid])).rows[0] || fail(404, "To‘lov topilmadi");
    await needGroup(p.group_id, me);
    if (p.status !== "approved") fail(409, "Faqat tasdiqlangan to‘lov summasini tuzatish mumkin");
    if (Number(p.amount) === b.amount) return { ok: true, amount: b.amount };
    const who = (await pool.query("SELECT full_name FROM users WHERE id=$1", [me])).rows[0]?.full_name || "";
    const sum = (n: number) => n.toLocaleString("ru-RU").replace(/[,\u00a0]/g, " ");
    const mark = `Summa tuzatildi: ${sum(Number(p.amount))} → ${sum(b.amount)} so‘m${b.reason ? " (" + b.reason + ")" : ""}${who ? " — " + who : ""}`;
    await pool.query(
      "UPDATE cls_payments SET amount=$2, full_amount = CASE WHEN discount THEN $2 ELSE full_amount END, note = CASE WHEN note IS NULL OR note='' THEN $3 ELSE note || ' · ' || $3 END WHERE id=$1",
      [pid, b.amount, mark],
    );
    return { ok: true, amount: b.amount };
  }));

  /** O'quvchi bo'yicha qo'lda: nasiya sanasi, imtiyozli belgisi, to'langan sanani tuzatish. */
  app.put(P + "/admin/groups/:id/members/:userId/billing", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id), me = userOf(req);
    const { group } = await needGroup(id, me);
    const userId = z.string().min(1).max(100).parse(req.params.userId);
    const b = z.object({ promiseUntil: ymd.nullable().optional(), exempt: z.boolean().optional(), paidUntil: ymd.nullable().optional(), blocked: z.boolean().optional() }).parse(req.body);
    const m = (await pool.query("SELECT * FROM cls_members WHERE group_id=$1 AND user_id=$2 AND status='active'", [id, userId])).rows[0];
    if (!m) fail(404, "O‘quvchi topilmadi");
    const promise = b.promiseUntil === undefined ? m.promise_until : b.promiseUntil && endOfDay(b.promiseUntil);
    if (b.promiseUntil && promise!.getTime() < Date.now()) fail(400, "Nasiya sanasi bugundan oldin bo‘lmasin");
    const paid = b.paidUntil === undefined ? m.paid_until : b.paidUntil && endOfDay(b.paidUntil);
    const r = (
      await pool.query(
        `UPDATE cls_members SET promise_until=$3, billing_exempt=COALESCE($4,billing_exempt), paid_until=$5, billing_blocked=COALESCE($6,billing_blocked),
                removal_due_at = CASE WHEN $3::timestamptz IS NOT NULL OR $4 IS TRUE THEN NULL ELSE removal_due_at END
          WHERE group_id=$1 AND user_id=$2 RETURNING trial_until,paid_until,promise_until,billing_exempt,billing_blocked,removal_due_at`,
        [id, userId, promise || null, b.exempt ?? null, paid || null, b.blocked ?? null],
      )
    ).rows[0];
    if (b.blocked === true && !m.billing_blocked)
      await notifyUsers([userId], id, { title: "Darslar vaqtincha yopildi", body: `${group.name}: to‘lov masalasi bo‘yicha darslar yopildi. To‘lov qilib chekni yuboring yoki o‘qituvchiga yozing.`, path: "tolov", ref: `blocked-${id}-${userId}-${Date.now()}`, urgent: true, tag: "billing" });
    else if (b.blocked === false && m.billing_blocked)
      await notifyUsers([userId], id, { title: "Darslar yana ochildi", body: `${group.name}: o‘qituvchi darslarni ochdi.${b.promiseUntil ? ` To‘lovni ${fmt(promise!)}gacha qiling.` : ""}`, path: "tolov", ref: `unblocked-${id}-${userId}-${Date.now()}`, tag: "billing" });
    else if (b.promiseUntil)
      await notifyUsers([userId], id, { title: "To‘lov sanasi belgilandi", body: `${group.name}: to‘lovni ${fmt(promise!)}gacha qiling. Shu kungacha darslar ochiq, to‘lanmasa yopiladi.`, path: "tolov", ref: `promise-set-${id}-${userId}-${b.promiseUntil}`, tag: "billing" });
    return { member: r };
  }));

  /** O'quvchining to'lovlar tarixi va qo'lda kiritish uchun hisob-kitob (narx, bir dars narxi, qaysi sanadan). */
  app.get(P + "/admin/groups/:id/members/:userId/payments", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const { group } = await needGroup(id, userOf(req));
    const userId = z.string().min(1).max(100).parse(req.params.userId);
    const m = (await pool.query("SELECT * FROM cls_members WHERE group_id=$1 AND user_id=$2", [id, userId])).rows[0];
    if (!m) fail(404, "O‘quvchi topilmadi");
    const payments = (
      await pool.query(
        `SELECT p.id,p.amount,p.paid_on,p.note,p.status,p.reason,p.source,p.method,p.full_amount,p.discount,p.period_from,p.period_to,p.created_at,p.decided_at,
                (p.file_key IS NOT NULL) AS has_file, d.full_name AS decided_by_name
           FROM cls_payments p LEFT JOIN users d ON d.id=p.decided_by WHERE p.group_id=$1 AND p.user_id=$2 ORDER BY p.created_at DESC LIMIT 50`,
        [id, userId],
      )
    ).rows;
    return { payments, price: group.monthly_price, perLesson: group.monthly_price ? Math.round(group.monthly_price / LESSONS_PER_MONTH) : null, lessonsPerMonth: LESSONS_PER_MONTH, expected: await expectedAmount(id, m), monthUntil: nextPeriod(m).to };
  }));

  /** Qo'lda to'lov kiritish: o'quvchi chekni saytga yubora olmagan (naqd, karta, boshqa). Darhol tasdiqlangan. */
  app.post(P + "/admin/groups/:id/members/:userId/payments", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id), me = userOf(req);
    const { group } = await needGroup(id, me);
    if (!group.billing_enabled) fail(400, "Bu guruhda to‘lov yoqilmagan");
    const userId = z.string().min(1).max(100).parse(req.params.userId);
    const b = z.object({
      amount: sumField(),
      paidOn: ymd,
      paidUntil: ymd,
      method: z.enum(["cash", "card", "other"]).default("card"),
      note: z.string().trim().max(300).optional(),
      discount: z.boolean().optional(),
    }).parse(req.body);
    const to = endOfDay(b.paidUntil);
    if (to.getTime() <= Date.now()) fail(400, "«Qaysi sanagacha» bugundan keyin bo‘lishi kerak");
    const m = (await pool.query("SELECT * FROM cls_members WHERE group_id=$1 AND user_id=$2 AND status='active'", [id, userId])).rows[0];
    if (!m) fail(404, "O‘quvchi topilmadi");
    const full = b.discount ? b.amount : await expectedAmount(id, m);
    const from = m.paid_until && new Date(m.paid_until).getTime() > Date.now() ? new Date(m.paid_until) : new Date();
    const c = await pool.connect();
    let pid = 0;
    try {
      await c.query("BEGIN");
      pid = (
        await c.query(
          `INSERT INTO cls_payments(group_id,user_id,amount,paid_on,note,status,source,method,full_amount,period_from,period_to,decided_by,decided_at,discount)
           VALUES($1,$2,$3,$4,$5,'approved','manual',$6,$7,$8,$9,$10,now(),$11) RETURNING id`,
          [id, userId, b.amount, b.paidOn, b.note || null, b.method, full, from, to, me, !!b.discount],
        )
      ).rows[0].id;
      await c.query("UPDATE cls_members SET paid_until=$3, promise_until=NULL, removal_due_at=NULL, billing_blocked=false WHERE group_id=$1 AND user_id=$2", [id, userId, to]);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    const sum = b.amount.toLocaleString("ru-RU").replace(/,/g, " ");
    await notifyUsers([userId], id, { title: "To‘lov qabul qilindi", body: `${group.name}: ${sum} so‘m. Darslar ${fmt(to)}gacha ochiq.`, path: "tolov", ref: `pay-manual-${pid}`, tag: "billing" });
    return { ok: true, id: Number(pid), paidUntil: to, partial: !!full && b.amount < full };
  }));

  /** Ogohlantirib chiqarish: tanlangan o'quvchilarga xabar, 24 soatdan keyin to'lamaganlar o'zi chiqariladi. Bekor qilish ham shu yerda. */
  app.post(P + "/admin/groups/:id/members/remove-unpaid", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const { group } = await needGroup(id, userOf(req));
    const b = z.object({ userIds: z.array(z.string().min(1).max(100)).min(1).max(300), cancel: z.boolean().default(false), hours: z.number().int().min(1).max(168).default(24) }).parse(req.body);
    if (b.cancel) {
      const n = (await pool.query("UPDATE cls_members SET removal_due_at=NULL WHERE group_id=$1 AND user_id = ANY($2::varchar[]) AND removal_due_at IS NOT NULL", [id, b.userIds])).rowCount;
      return { cancelled: n };
    }
    const at = new Date(Date.now() + b.hours * 3600e3);
    const ids = (
      await pool.query(
        "UPDATE cls_members SET removal_due_at=$3 WHERE group_id=$1 AND user_id = ANY($2::varchar[]) AND status='active' AND NOT billing_exempt RETURNING user_id",
        [id, b.userIds, at],
      )
    ).rows.map((r: any) => r.user_id);
    if (ids.length)
      await notifyUsers(ids, id, {
        title: "Ogohlantirish: to‘lov qilinmagan",
        body: `${group.name}: ${b.hours} soat ichida to‘lov qilmasangiz yoki chek yubormasangiz, guruhdan chiqarilasiz.`,
        path: "tolov",
        ref: `removal-${id}-${at.getTime()}`,
        urgent: true,
        tag: "billing",
      });
    return { warned: ids.length, removeAt: at };
  }));
}

/** Keyingi to'lov davri: oxirgi to'langan sanadan (yoki qo'shilgan kundan) +1 oy; ancha kechiksa — bugundan. */
/**
 * Oylik davr guruh bo'yicha: birinchi jonli darsdan boshlab har oy 12 ta dars. Davr o'rtasida qo'shilgan o'quvchi
 * birinchi oyda faqat qolgan darslar uchun to'laydi: narx / 12 × qolgan darslar (1000 so'mgacha yaxlitlanadi),
 * to'lov muddati — guruh davrining oxiri (keyingi oydan hamma bilan bir xil).
 */
export const LESSONS_PER_MONTH = 12;
export async function cyclePricing(groupId: string, at = new Date()) {
  const g = (await pool.query(
    `SELECT g.monthly_price, g.created_at,
            (SELECT min(starts_at) FROM cls_live_sessions s WHERE s.group_id=g.id AND s.status<>'cancelled') AS anchor
       FROM cls_groups g WHERE g.id=$1`,
    [groupId],
  )).rows[0];
  if (!g) return null;
  const anchor = new Date(g.anchor || g.created_at);
  let start = anchor, k = 0;
  while (addMonths(anchor, k + 1).getTime() <= at.getTime() && k < 240) k++;
  start = addMonths(anchor, k);
  const end = addMonths(anchor, k + 1);
  const held = at < anchor ? 0 : Number((await pool.query(
    `SELECT count(DISTINCT COALESCE(lesson_id::text, id::text))::int AS n FROM cls_live_sessions
      WHERE group_id=$1 AND status<>'cancelled' AND starts_at >= $2 AND starts_at <= $3`,
    [groupId, start, at],
  )).rows[0].n);
  const remaining = Math.max(1, LESSONS_PER_MONTH - held);
  const price = g.monthly_price ? Number(g.monthly_price) : null;
  const amount = price ? Math.round((price * remaining) / LESSONS_PER_MONTH / 1000) * 1000 : null;
  return { price, perLesson: price ? Math.round(price / LESSONS_PER_MONTH) : null, held, remaining, amount, cycleStart: start, cycleEnd: end };
}

/** To'liq to'lov summasi: birinchi to'lov kech qo'shilganda — qolgan darslar uchun, aks holda oylik narx. */
async function expectedAmount(groupId: string, m: { paid_until?: Date | null; joined_at?: Date | null }) {
  const g = (await pool.query("SELECT monthly_price FROM cls_groups WHERE id=$1", [groupId])).rows[0];
  const price = g?.monthly_price ? Number(g.monthly_price) : null;
  if (!price) return null;
  if (!m.paid_until && m.joined_at) {
    const cyc = await cyclePricing(groupId, new Date(m.joined_at));
    if (cyc && cyc.held > 0 && cyc.amount) return cyc.amount;
  }
  return price;
}

/** O'qituvchi tarifi (Standart) narxi, so'm/oy. */
export const TEACHER_STANDART = 100_000;
/** O'qituvchi tarifi: amaldagi muddat tugagan kundan (yoki bugundan) bir oy. */
function teacherPeriod(paidUntil?: Date | null) {
  const from = paidUntil && new Date(paidUntil).getTime() > Date.now() ? new Date(paidUntil) : new Date();
  return { from, to: addMonths(from, 1) };
}

function nextPeriod(m: { paid_until?: Date | null; joined_at?: Date | null }) {
  let from = m.paid_until ? new Date(m.paid_until) : m.joined_at ? new Date(m.joined_at) : new Date();
  if (from.getTime() < Date.now() - 7 * DAY) from = new Date();
  return { from, to: addMonths(from, 1) };
}

/* ---------------- Eslatmalar va chiqarish (har 15 soniyada ishchi chaqiradi; har biri bir marta) ---------------- */
async function once(groupId: string, userId: string, kind: string, ref: string) {
  return !!(await pool.query("INSERT INTO cls_billing_notices(group_id,user_id,kind,ref) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [groupId, userId, kind, ref])).rowCount;
}

let lastRun = 0;
export async function runBilling(force = false, at = Date.now()) {
  if (!force && Date.now() - lastRun < 5 * 60e3) return;
  lastRun = Date.now();
  await seedBilling();
  const rows = (
    await pool.query(
      `SELECT m.group_id,m.user_id,m.trial_until,m.paid_until,m.promise_until,m.billing_exempt,m.billing_blocked,m.removal_due_at,
              COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, g.name AS group_name, g.billing_enabled,g.grace_days,g.trial_days,g.monthly_price,
              EXISTS (SELECT 1 FROM cls_payments p WHERE p.group_id=m.group_id AND p.user_id=m.user_id AND p.status='pending') AS pending
         FROM cls_members m JOIN cls_groups g ON g.id=m.group_id JOIN users u ON u.id=m.user_id
        WHERE g.billing_enabled AND NOT g.archived AND m.status='active' AND NOT u.is_test`,
    )
  ).rows;
  const now = at;
  const send = (r: any, title: string, body: string, ref: string, urgent = false) =>
    notifyUsers([r.user_id], r.group_id, { title, body: `${r.group_name}: ${body}`, path: "tolov", ref, urgent, tag: "billing" });
  for (const r of rows) {
    const s = billingState(r, r, r.pending, now);
    const left = (d: Date | null) => (d ? new Date(d).getTime() - now : Infinity);
    // Ogohlantirilgan va muddati yetgan: to'lamagan bo'lsa — chiqariladi.
    if (r.removal_due_at && new Date(r.removal_due_at).getTime() <= now && now >= payFloor()) {
      if (["paid", "review", "promise", "exempt"].includes(s.state)) await pool.query("UPDATE cls_members SET removal_due_at=NULL WHERE group_id=$1 AND user_id=$2", [r.group_id, r.user_id]);
      else {
        await pool.query("UPDATE cls_members SET status='removed', removal_due_at=NULL, removed_at=now(), removed_reason='To‘lov qilinmagan (ogohlantirishdan keyin)' WHERE group_id=$1 AND user_id=$2 AND status='active'", [r.group_id, r.user_id]);
        await notifyUsers([r.user_id], r.group_id, { title: "Guruhdan chiqarildingiz", body: `${r.group_name}: to‘lov qilinmagani uchun. Qaytish uchun o‘qituvchiga yozing.`, path: "", ref: `removed-${r.group_id}-${r.user_id}-${now}`, tag: "billing" });
      }
      continue;
    }
    if (s.state === "trial" && r.trial_until) {
      // To'lov muddati kuni: ertalab (9:00), tushdan keyin (13:00) va tugashiga 1 soat qolganda; undan oldin — 2 kun qolganda.
      const ref = new Date(r.trial_until).toISOString();
      const ms = left(r.trial_until);
      const today = localDay(now) === localDay(r.trial_until);
      const tomorrow = localDay(now + DAY) === localDay(r.trial_until);
      const hour = new Date(now + TASHKENT).getUTCHours();
      const at = hhmm(r.trial_until);
      const tail = ` To‘lanmasa, darslar yopiladi. Savollar bo‘yicha ${PAY_CONTACT} yozing.`;
      if (ms <= 3600e3) {
        if (await once(r.group_id, r.user_id, "trial-1h", ref))
          await send(r, `Darslar ${hoursLeft(ms)}dan keyin yopiladi`, `To‘lov muddati bugun soat ${at}da tugaydi. «Kurs to‘lovi» bo‘limida to‘lov qilib chekni yuboring.${tail}`, `trial1h-${r.group_id}-${r.user_id}-${ref}`, true);
      } else if (today && hour >= 13) {
        if (await once(r.group_id, r.user_id, "trial-noon", ref))
          await send(r, `To‘lov muddati bugun ${at}da tugaydi`, `${hoursLeft(ms)} qoldi. «Kurs to‘lovi» bo‘limida to‘lov qilib chekni yuboring.${tail}`, `trialnoon-${r.group_id}-${r.user_id}-${ref}`, true);
      } else if (today && hour >= 9) {
        if (await once(r.group_id, r.user_id, "trial-am", ref))
          await send(r, "Bugun — kurs to‘lovi kuni", `To‘lovni bugun soat ${at}gacha qiling va chekni «Kurs to‘lovi» bo‘limiga yuboring.${tail}`, `trialam-${r.group_id}-${r.user_id}-${ref}`, true);
      } else if (ms <= 2 * DAY && !today) {
        if (await once(r.group_id, r.user_id, "trial-2", ref))
          await send(r, tomorrow ? `To‘lov muddati — ertaga ${at}gacha` : `To‘lov muddati — ${when(r.trial_until)}`, `Kurs to‘lovini ${when(r.trial_until)}gacha qiling va chekni «Kurs to‘lovi» bo‘limiga yuboring.${tail}`, `trial2-${r.group_id}-${r.user_id}-${ref}`);
      }
    }
    if (s.state === "paid" && r.paid_until) {
      const ref = new Date(r.paid_until).toISOString();
      if (left(r.paid_until) <= DAY && (await once(r.group_id, r.user_id, "due-0", ref)))
        await send(r, "Bugun to‘lov kuni", "Kurs to‘lovini qilib chekni yuboring — darslar uzilmasin.", `due0-${r.group_id}-${r.user_id}-${ref}`);
      else if (left(r.paid_until) <= 3 * DAY && (await once(r.group_id, r.user_id, "due-3", ref)))
        await send(r, "To‘lov sanasi yaqinlashmoqda", `Keyingi to‘lov: ${fmt(r.paid_until)}. Oldindan to‘lab qo‘yishingiz mumkin.`, `due3-${r.group_id}-${r.user_id}-${ref}`);
    }
    if (s.state === "promise" && r.promise_until) {
      const ref = new Date(r.promise_until).toISOString();
      const kind = left(r.promise_until) <= DAY ? "promise-0" : left(r.promise_until) <= 2 * DAY ? "promise-1" : null;
      if (kind && (await once(r.group_id, r.user_id, kind, ref))) {
        const today = kind === "promise-0";
        await send(r, today ? "Bugun va’da qilingan to‘lov kuni" : "Ertaga to‘lov kuni", `Siz ${fmt(r.promise_until)}gacha to‘lov qilishni belgilagansiz.`, `${kind}-${r.group_id}-${r.user_id}-${ref}`);
        const staff = (await groupStaff(r.group_id)).filter((x) => x.role === "teacher").map((x) => x.user_id);
        await notifyUsers(staff, r.group_id, { title: today ? "Bugun nasiya to‘lov kuni" : "Ertaga nasiya to‘lov kuni", body: `${r.name} — ${r.group_name} (${fmt(r.promise_until)})`, path: "", ref: `${kind}-staff-${r.group_id}-${r.user_id}-${ref}`, tag: "billing" });
      }
    }
    if (s.state === "grace" && s.dueAt && (await once(r.group_id, r.user_id, "grace", s.dueAt.toISOString())))
      await send(r, "To‘lov muddati o‘tdi", `Darslar ${fmt(s.lockAt!)}da yopiladi. To‘lov qilib chekni yuboring.`, `grace-${r.group_id}-${r.user_id}-${s.dueAt.toISOString()}`, true);
    if (s.state === "overdue" && s.dueAt && (await once(r.group_id, r.user_id, "locked", s.dueAt.toISOString())))
      await send(r, "Darslar yopildi", `To‘lov qilinmagani uchun darslar vaqtincha yopildi. «Kurs to‘lovi» bo‘limida chekni yuborsangiz, tasdiqlangach yana ochiladi. Savollar bo‘yicha ${PAY_CONTACT} yozing.`, `locked-${r.group_id}-${r.user_id}-${s.dueAt.toISOString()}`, true);
  }
}

/**
 * Chek bo'yicha qaror (sayt va Telegram bot shu funksiyani chaqiradi). Qaror qilingach botdagi kartochkalar yangilanadi.
 */
const sumText = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

export async function decidePayment(pid: number, me: string, b: { action: "approve" | "reject"; reason?: string; paidUntil?: string; discount?: boolean; amount?: number }) {
  let until: Date | null = null;
  const head = (await pool.query("SELECT group_id FROM cls_payments WHERE id=$1", [pid])).rows[0];
  if (!head) fail(404, "Chek topilmadi");
  await needGroup(head.group_id, me);
  // Kech qo'shilganning birinchi to'lovi uchun guruh davri (tranzaksiyadan oldin hisoblanadi).
  const pm = (await pool.query("SELECT m.joined_at, m.paid_until FROM cls_payments p JOIN cls_members m ON m.group_id=p.group_id AND m.user_id=p.user_id WHERE p.id=$1", [pid])).rows[0];
  const cyc = pm && !pm.paid_until ? await cyclePricing(head.group_id, new Date(pm.joined_at)) : null;
  const full = pm ? await expectedAmount(head.group_id, pm) : null;
  const c = await pool.connect();
  let notice: { user: string; group: string; title: string; body: string } | null = null;
  try {
    await c.query("BEGIN");
    const p = (await c.query("SELECT * FROM cls_payments WHERE id=$1 FOR UPDATE", [pid])).rows[0];
    if (p.status !== "pending") fail(409, "Bu chek allaqachon ko‘rib chiqilgan");
    const m = (await c.query("SELECT * FROM cls_members WHERE group_id=$1 AND user_id=$2 FOR UPDATE", [p.group_id, p.user_id])).rows[0];
    if (b.action === "reject") {
      if (!b.reason) fail(400, "Rad etish sababini yozing");
      await c.query("UPDATE cls_payments SET status='rejected', reason=$2, decided_by=$3, decided_at=now() WHERE id=$1", [pid, b.reason, me]);
      notice = { user: p.user_id, group: p.group_id, title: "Chek rad etildi", body: b.reason! + " — chekni qayta yuboring." };
    } else {
      const tg = (await c.query("SELECT audience FROM cls_groups WHERE id=$1", [p.group_id])).rows[0]?.audience === "teachers";
      let period = tg ? teacherPeriod(m?.paid_until) : nextPeriod({ paid_until: m?.paid_until, joined_at: m?.joined_at });
      // Davr o'rtasida qo'shilgan: birinchi to'lov guruh davri oxirigacha (keyin hamma bilan birga to'laydi).
      // Chegirmali to'lov: summadan qat'i nazar to'liq bir oy.
      if (!tg && !b.discount && m && !m.paid_until && cyc && cyc.held > 0 && cyc.cycleEnd.getTime() > Date.now()) period = { from: new Date(m.joined_at), to: cyc.cycleEnd };
      const to = b.paidUntil ? endOfDay(b.paidUntil) : period.to;
      if (to.getTime() <= Date.now()) fail(400, "To‘lov sanasi bugundan keyin bo‘lishi kerak");
      // O'qituvchi chekdagi to'g'ri summani kiritgan: eski summa izohda qoladi, o'quvchiga xabarda aytiladi.
      let amount = Number(p.amount), fixed = "";
      if (b.amount && b.amount !== amount) {
        const who = (await c.query("SELECT full_name FROM users WHERE id=$1", [me])).rows[0]?.full_name || "";
        const mark = `Summa tuzatildi: ${sumText(amount)} → ${sumText(b.amount)} so‘m${who ? " — " + who : ""}`;
        await c.query("UPDATE cls_payments SET amount=$2, note = CASE WHEN note IS NULL OR note='' THEN $3 ELSE note || ' · ' || $3 END WHERE id=$1", [pid, b.amount, mark]);
        amount = b.amount;
        fixed = `Summa chek bo‘yicha ${sumText(amount)} so‘m deb qabul qilindi. `;
      }
      await c.query("UPDATE cls_payments SET status='approved', period_from=$2, period_to=$3, decided_by=$4, decided_at=now(), full_amount=$5, discount=$6 WHERE id=$1", [pid, period.from, to, me, b.discount ? amount : full, !!b.discount]);
      if (m) await c.query("UPDATE cls_members SET paid_until=$3, promise_until=NULL, removal_due_at=NULL, billing_blocked=false WHERE group_id=$1 AND user_id=$2", [p.group_id, p.user_id, to]);
      notice = tg
        ? { user: p.user_id, group: p.group_id, title: "Standart tarif faollashdi", body: `Rahmat! Standart tarif ${fmt(to)}gacha faol.` }
        : { user: p.user_id, group: p.group_id, title: "To‘lov tasdiqlandi", body: `Rahmat! ${fixed}${b.discount ? "Chegirmali to‘lov qabul qilindi. " : ""}Kurs ${fmt(to)}gacha to‘langan.` };
      until = to;
    }
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  if (notice) await notifyUsers([notice.user], notice.group, { title: notice.title, body: notice.body, path: "tolov", ref: `pay-decide-${pid}`, tag: "billing" });
  const info = (
    await pool.query(
      "SELECT COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, g.name AS group_name, p.amount FROM cls_payments p JOIN users u ON u.id=p.user_id JOIN cls_groups g ON g.id=p.group_id LEFT JOIN cls_members m ON m.group_id=p.group_id AND m.user_id=p.user_id WHERE p.id=$1",
      [pid],
    )
  ).rows[0];
  const who = (await pool.query("SELECT full_name FROM users WHERE id=$1", [me])).rows[0]?.full_name || "";
  const { markBotCards } = await import("./class-bot");
  await markBotCards("cp", String(pid), b.action === "approve" ? `✅ Tasdiqlandi — ${who}${until ? ` (${fmt(until)}gacha)` : ""}` : `❌ Rad etildi — ${who}: ${b.reason}`).catch(() => undefined);
  return { status: b.action === "approve" ? "approved" : "rejected", name: info?.name as string, groupName: info?.group_name as string, amount: Number(info?.amount || 0), until };
}

/** Chek kartochkasi (Telegram bot) uchun: kim, qaysi guruh, qancha, tasdiqlansa qaysi kungacha. */
export async function paymentPreview(pid: number) {
  const p = (
    await pool.query(
      `SELECT p.*, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, COALESCE(m.phone,u.phone) AS phone, g.name AS group_name,
              m.paid_until, m.trial_until, m.joined_at
         FROM cls_payments p JOIN users u ON u.id=p.user_id JOIN cls_groups g ON g.id=p.group_id
         LEFT JOIN cls_members m ON m.group_id=p.group_id AND m.user_id=p.user_id WHERE p.id=$1`,
      [pid],
    )
  ).rows[0];
  if (!p) return null;
  const tg = (await pool.query("SELECT audience FROM cls_groups WHERE id=$1", [p.group_id])).rows[0]?.audience === "teachers";
  let suggestedUntil = tg ? teacherPeriod(p.paid_until).to : nextPeriod(p).to;
  let expectedAmount: number | null = null, remainingLessons: number | null = null;
  if (!tg && !p.paid_until && p.joined_at) {
    const cyc = await cyclePricing(p.group_id, new Date(p.joined_at));
    if (cyc && cyc.held > 0) {
      if (cyc.cycleEnd > new Date()) suggestedUntil = cyc.cycleEnd;
      expectedAmount = cyc.amount;
      remainingLessons = cyc.remaining;
    }
  }
  return {
    name: p.name as string, phone: p.phone as string | null, groupName: p.group_name as string, amount: Number(p.amount), paidOn: p.paid_on, createdAt: p.created_at, note: p.note as string | null,
    paidUntil: p.paid_until, trialUntil: p.trial_until, suggestedUntil, monthUntil: nextPeriod(p).to, expectedAmount, remainingLessons, fileKey: p.file_key as string, fileMime: p.file_mime as string, status: p.status as string,
  };
}
