// Dekabr yakuni: majburiy xabarlar («Tushundim»), dars qarzlari ro'yxati, 3-yanvardan keyin qarzdor kabinetini yopish.
//
// Qarz — dekabrda o'tilgan darsning topshirilmagan bosqichi: tezkor va asosiy test, qismlar, og'zaki vazifalar.
// Qarz emas: video ko'rish, tekshirilayotgan og'zaki vazifa, 1-oraliq nazoratning og'zaki savoli (texnik muammo bo'lgan),
// muddati (kech qo'shilganlar uchun) 3-yanvardan keyin tugaydigan bosqichlar.
import type { Express, Request } from "express";
import { z } from "zod";
import { pool } from "./db";
import { requireAuth } from "./auth";
import { ClassError, demoOf, isTestUser, membership, needGroup, notifyUsers, requireStaff, route, uuid } from "./classroom";
import { lessonFlow } from "./classroom-flow";
import { lessonChain } from "./classroom-chain";
import { billingInfo, payFloor } from "./classroom-billing";
import { publishNews } from "./classroom-news";

const TZ = 5 * 3600e3;
const userOf = (req: Request) => String(req.session.userId);
export const DEBT_FROM = Date.parse("2026-12-01T00:00:00+05:00");
/** Dekabr darslari (shu vaqtgacha ochilgan) — qarz hisobi faqat shularga. */
const DEBT_TO = Date.parse("2027-01-01T00:00:00+05:00");
/** Topshirish muddati: 3-yanvar 23:59 (o'quvchilar iltimosiga ko'ra 2026-12-31 dan uzaytirilgan). */
export const DEBT_DEADLINE = Date.parse("2027-01-04T00:00:00+05:00");
const EXAM_DAY = Date.parse("2027-01-03T00:00:00+05:00");
const RULES_END = Date.parse("2027-01-11T00:00:00+05:00");
const MONTHS = ["yanvar", "fevral", "mart", "aprel", "may", "iyun", "iyul", "avgust", "sentabr", "oktabr", "noyabr", "dekabr"];
const day = (d: Date | string | number) => {
  const t = new Date(new Date(d).getTime() + TZ);
  return `${t.getUTCDate()}-${MONTHS[t.getUTCMonth()]}`;
};

export type DebtItem = { key: string; kind: string; title: string; to: string; open: boolean; returned: boolean };
export type DebtLesson = { id: string; label: string; title: string; watch: { percent: number; ready: boolean } | null; items: DebtItem[] };

async function eligible(groupId: string) {
  const g = (await pool.query("SELECT 1 FROM cls_groups WHERE id=$1 AND audience='students' AND video_of IS NULL AND billing_enabled AND NOT archived", [groupId])).rowCount;
  return !!g && !(await demoOf(groupId));
}

/** O'quvchining dekabr qarzlari, darslar tartibida. */
export async function debtsOf(groupId: string, userId: string): Promise<DebtLesson[]> {
  if (await isTestUser(userId)) return [];
  const flow = (await lessonFlow(groupId, userId, false)) as any[];
  const returned = new Set((await pool.query(
    `SELECT DISTINCT s.task_id FROM cls_submissions s WHERE s.group_id=$1 AND s.user_id=$2 AND s.status='returned'
        AND NOT EXISTS(SELECT 1 FROM cls_submissions o WHERE o.task_id=s.task_id AND o.group_id=$1 AND o.user_id=$2 AND o.status IN ('submitted','graded'))`,
    [groupId, userId],
  )).rows.map((r: any) => String(r.task_id)));
  const out: DebtLesson[] = [];
  for (const l of flow) {
    const opens = l.opensAt ? new Date(l.opensAt).getTime() : null;
    if (!opens || opens < DEBT_FROM || opens >= DEBT_TO || opens > Date.now()) continue;
    const step = (k: string) => l.steps.find((x: any) => x.key === k);
    const live = step("live"), quick = step("quick"), watch = step("watch"), main = step("main");
    // Dars hali o'tilmagan (jonli dars boshlanmagan) — qarz emas.
    if (!l.unlocked && l.reason !== "previous") continue;
    if ((!quick || quick.state === "done") && (!main || main.state === "done")) continue;
    if (main?.dueAt && main.dueAt >= DEBT_DEADLINE + 60e3) continue;
    let items: DebtItem[] = (await lessonChain(groupId, l.id, userId))
      .map((c) => ({ c, back: c.kind === "task" && returned.has(c.key.slice(5)) }))
      .filter(({ c, back }) => (!c.done || back) && !(l.kind === "midterm" && c.kind === "task"))
      .map(({ c, back }) => ({
        key: c.key, kind: c.kind, title: c.title, open: l.unlocked && c.open, returned: back,
        to: c.kind === "quick" ? `tezkor/${l.id}` : c.kind === "main" ? `test/${l.id}` : `dars/${l.id}`,
      }));
    // Uzrli kelmagan: faqat tezkor topshirig'i qolgan bo'lsa — qarz emas.
    if (live?.mark === "excused" && items.every((i) => i.kind === "quick")) items = [];
    if (!items.length) continue;
    const needWatch = items[0].kind === "quick" ? !!quick?.afterWatch : main?.state === "locked";
    out.push({
      id: l.id,
      label: String(l.title).match(/^(\d+-dars|\d+-oraliq nazorat)/)?.[0] || `${l.position}-dars`,
      title: l.title,
      watch: needWatch && watch ? { percent: watch.percent || 0, ready: watch.ready !== false } : null,
      items,
    });
  }
  return out;
}
const countOf = (d: DebtLesson[]) => d.reduce((n, l) => n + l.items.length, 0);

/** Majburiy xabarlar: shu o'quvchiga tegishlilari, ko'rsatish tartibida. **…** — qalin matn. */
async function notices(groupId: string, userId: string, debts: DebtLesson[], now = Date.now()) {
  const list: { key: string; title: string; body: string[]; debts?: boolean }[] = [];
  if (now < EXAM_DAY)
    list.push({
      key: "dec26-exam", title: "2-oraliq nazorat 3-yanvarga ko‘chirildi",
      body: [
        "Hurmatli o‘quvchilar! 2-oraliq nazorat (6–10-darslar) **3-yanvar, yakshanba** kuni o‘tkaziladi va **ertalab** ochiladi.",
        "Avval ochilgan test yopildi. Aniq vaqti va imtihon tartibi alohida, batafsil tushuntiriladi.",
        "Shu kungacha 6–10-darslarni yaxshilab takrorlang.",
      ],
    });
  if (now < DEBT_DEADLINE && debts.length)
    list.push({
      key: "dec26-debts", title: "Qarzlaringiz: 3-yanvar 23:59 gacha", debts: true,
      body: [
        `Dekabr darslaridan sizda **${countOf(debts)} ta bajarilmagan topshiriq** bor. Ro‘yxat pastda, har birini «Qarzlarim» sahifasidan ochib bajarasiz.`,
        "Barcha qarzlarni **3-yanvar soat 23:59 gacha** topshiring. Shu vaqtgacha bitta qarz qolsa ham, **kabinetingiz yopiladi va qayta ochilmaydi.**",
      ],
    });
  if (now < payFloor()) {
    const b = await billingInfo(groupId, userId);
    const due = b?.dueAt ? new Date(b.dueAt).getTime() : null;
    if (b && due && due <= payFloor() && ["paid", "trial", "grace", "overdue", "promise"].includes(b.state))
      list.push({
        key: "dec26-pay", title: "To‘lov: 5-yanvargacha",
        body: [
          due > now ? `Kursingiz **${day(due)}gacha** to‘langan.` : `Kurs to‘lovingiz muddati **${day(due)}** kuni tugagan.`,
          "Yanvar uchun to‘lovni **5-yanvar soat 23:59 gacha** amalga oshiring: «Moliya» → «Chek yuborish».",
          "Hali to‘lamagan bo‘lsangiz ham, to‘lov uchun 5-yanvargacha vaqtingiz bor. 5-yanvardan keyin to‘lov bo‘lmasa, **kabinet yopiladi.**",
        ],
      });
  }
  if (now < RULES_END)
    list.push({
      key: "dec26-rules", title: "Vazifalarni o‘z vaqtida bajaring",
      body: [
        "1-yanvardan intizom tizimi **to‘liq ishlaydi**. Topshiriq muddatida bajarilmasa, jarima ballari yoziladi, **12 ballga** yetganda darslar bloklanadi.",
        "Vazifalarni dars kuni yoki ertasiga bajaring, oxirgi kunni kutmang.",
      ],
    });
  return list;
}

type AdminRow = { userId: string; name: string; lockedAt: Date | null; debts: DebtLesson[]; count: number; read: string[] };
async function groupDebts(groupId: string): Promise<AdminRow[]> {
  const ms = (await pool.query(
    `SELECT m.user_id, m.debt_locked_at, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name,
            ARRAY(SELECT key FROM cls_campaign_log k WHERE k.group_id=m.group_id AND k.user_id=m.user_id AND k.key LIKE 'ack:%') AS read
       FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.status='active' AND NOT u.is_test ORDER BY name`,
    [groupId],
  )).rows;
  const out: AdminRow[] = [];
  for (let i = 0; i < ms.length; i += 4)
    out.push(...(await Promise.all(ms.slice(i, i + 4).map(async (m: any) => {
      const debts = await debtsOf(groupId, m.user_id);
      return { userId: m.user_id, name: m.name, lockedAt: m.debt_locked_at, debts, count: countOf(debts), read: m.read.map((k: string) => k.slice(4)) };
    }))));
  return out;
}

const logged = async (groupId: string, key: string) => !!(await pool.query("SELECT 1 FROM cls_campaign_log WHERE group_id=$1 AND user_id='' AND key=$2", [groupId, key])).rowCount;
const log = (groupId: string, key: string, userId = "") => pool.query("INSERT INTO cls_campaign_log(group_id,user_id,key) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [groupId, userId, key]);

/** Muddat tugadi: hali bitta qarzi ham bor o'quvchilarning kabineti yopiladi. Guruh uchun bir marta. */
export async function closeDebtors(groupId: string) {
  if (await logged(groupId, "closed")) return 0;
  const rows = (await groupDebts(groupId)).filter((r) => r.count > 0);
  for (const r of rows) {
    const n = (await pool.query("UPDATE cls_members SET debt_locked_at=now() WHERE group_id=$1 AND user_id=$2 AND status='active' AND debt_locked_at IS NULL", [groupId, r.userId])).rowCount;
    if (n) await notifyUsers([r.userId], groupId, { title: "Kabinetingiz yopildi", body: `3-yanvargacha ${r.count} ta qarz topshirilmadi.`, path: "", ref: `debt-closed-${groupId}-${r.userId}`, urgent: true });
  }
  await log(groupId, "closed");
  return rows.length;
}

/** Muddat uzaytirilgani haqida muhim e'lon — har guruhga bir marta, o'qituvchi nomidan. */
async function announceExtension(groupId: string) {
  const claimed = (await pool.query("INSERT INTO cls_campaign_log(group_id,user_id,key) VALUES($1,'','news:extend') ON CONFLICT DO NOTHING", [groupId])).rowCount;
  if (!claimed) return;
  const by = (await pool.query(
    "SELECT s.user_id FROM cls_group_staff s JOIN users u ON u.id=s.user_id WHERE s.group_id=$1 AND s.role='teacher' ORDER BY (u.role='admin') DESC LIMIT 1", [groupId],
  )).rows[0]?.user_id;
  try {
    if (!by) throw new Error("o'qituvchi topilmadi");
    await publishNews(by, [groupId], {
      title: "Qarzlar muddati 3-yanvargacha uzaytirildi", important: true,
      body: [
        "Assalomu alaykum, hurmatli o‘quvchilar!",
        "Ko‘plab iltimoslarga ko‘ra dekabr qarzlarini topshirish uchun qo‘shimcha vaqt berildi: 3-yanvar, soat 23:59 gacha. Shu vaqtgacha hech kimning kabineti yopilmaydi.",
        "Dekabrning barcha darslari va topshiriqlari ochiq: istalganidan boshlab bajaring, ruxsat so‘rash shart emas. Qolgan ishlaringiz «Qarzlarim» sahifasida.",
        "Imkoniyatdan foydalanib, oxirgi kunga qoldirmang.",
      ].join("\n\n"),
    });
    console.log(`[campaign] muddat e'loni yuborildi: ${groupId}`);
  } catch (e) {
    await pool.query("DELETE FROM cls_campaign_log WHERE group_id=$1 AND user_id='' AND key='news:extend'", [groupId]);
    console.error("[campaign] e'lon yuborilmadi", (e as Error).message);
  }
}

let lastRun = 0;
/** Ishchi: birinchi bildirishnoma, 29-dekabr – 3-yanvar kechki eslatmalar (19:00), 4-yanvar 00:00 da yopish. */
export async function runCampaign(now = Date.now(), force = false) {
  if (!force && Date.now() - lastRun < 60e3) return;
  lastRun = Date.now();
  if (now > DEBT_DEADLINE + 3 * 86400e3) return;
  const hour = new Date(now + TZ).getUTCHours(), date = new Date(now + TZ).toISOString().slice(0, 10);
  const groups = (await pool.query("SELECT id FROM cls_groups WHERE audience='students' AND video_of IS NULL AND billing_enabled AND NOT archived AND demo_of IS NULL")).rows;
  for (const { id } of groups) {
    if (!(await logged(id, "launch"))) continue; // o'qituvchi/admin ishga tushirmagan guruhda hech narsa yuborilmaydi va yopilmaydi
    if (now >= DEBT_DEADLINE) {
      await closeDebtors(id);
      continue;
    }
    if (hour >= 8 && hour < 23) {
      await announceExtension(id);
      const ids = (await pool.query(
        `INSERT INTO cls_campaign_log(group_id,user_id,key) SELECT m.group_id,m.user_id,'push:start' FROM cls_members m JOIN users u ON u.id=m.user_id
          WHERE m.group_id=$1 AND m.status='active' AND NOT u.is_test ON CONFLICT DO NOTHING RETURNING user_id`,
        [id],
      )).rows.map((r: any) => r.user_id);
      if (ids.length) await notifyUsers(ids, id, { title: "❗️ Muhim xabarlar", body: "Oraliq nazorat, qarzlar va to‘lov haqida. Kabinetga kirib, har birini o‘qib chiqing.", path: "darslar", ref: `dec26-start-${id}`, urgent: true });
    }
    if (hour >= 19 && hour < 23 && ["2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03"].includes(date) && !(await logged(id, "remind:" + date))) {
      await log(id, "remind:" + date);
      for (const r of (await groupDebts(id)).filter((x) => x.count > 0))
        await notifyUsers([r.userId], id, {
          title: `Sizda ${r.count} ta qarz qoldi`,
          body: `${date === "2027-01-03" ? "Bugun" : "3-yanvar"} soat 23:59 gacha topshiring. Aks holda kabinet yopiladi.`,
          path: "qarzlar", ref: `debt-${date}-${id}-${r.userId}`, urgent: true,
        });
    }
  }
}

export function registerClassCampaign(app: Express) {
  const P = "/api/platform/class";
  // Bitta so'rov: majburiy xabarlar, qarzlar ro'yxati va kabinet yopilganmi.
  app.get(P + "/groups/:id/campaign", requireAuth, route(async (req, res) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const { teacher } = await membership(id, uid);
    if (teacher || (await isTestUser(uid)) || !(await eligible(id))) return { active: false, locked: false, items: [], debts: [], count: 0 };
    const locked = !!(await pool.query("SELECT debt_locked_at FROM cls_members WHERE group_id=$1 AND user_id=$2", [id, uid])).rows[0]?.debt_locked_at;
    const debts = await debtsOf(id, uid);
    const acked = new Set((await pool.query("SELECT key FROM cls_campaign_log WHERE group_id=$1 AND user_id=$2", [id, uid])).rows.map((r: any) => r.key));
    return {
      active: true, locked, debts, count: countOf(debts), deadline: new Date(DEBT_DEADLINE - 1000), over: Date.now() >= DEBT_DEADLINE,
      // Ishga tushirilguncha xabarlar faqat ko'rish rejimida (ustozga) ko'rinadi.
      items: (res.locals.viewAs || (await logged(id, "launch")) ? await notices(id, uid, debts) : []).map((n) => ({ ...n, acked: acked.has("ack:" + n.key) })),
      viewOnly: !!res.locals.viewAs,
    };
  }));
  app.post(P + "/groups/:id/campaign/:key/ack", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req), key = z.string().regex(/^dec26-[a-z]{2,20}$/).parse(req.params.key);
    const { teacher } = await membership(id, uid);
    if (!teacher) await log(id, "ack:" + key, uid);
    return { ok: true };
  }));

  /* O'qituvchi: qarzdorlar, xabarlarni kim o'qigani, yopilgan kabinetni ochish. */
  app.get(P + "/admin/groups/:id/debts", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req), "view");
    if (!(await eligible(id))) return { active: false, rows: [] };
    return { active: true, launched: await logged(id, "launch"), deadline: new Date(DEBT_DEADLINE - 1000), over: Date.now() >= DEBT_DEADLINE, rows: await groupDebts(id) };
  }));
  app.post(P + "/admin/groups/:id/campaign/launch", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req));
    if (!(await eligible(id))) throw new ClassError(400, "Bu guruh uchun emas");
    await log(id, "launch");
    return { launched: true };
  }));
  app.post(P + "/admin/groups/:id/members/:userId/debt-lock", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id), userId = z.string().min(1).max(100).parse(req.params.userId);
    await needGroup(id, userOf(req));
    const b = z.object({ locked: z.boolean() }).parse(req.body);
    const r = await pool.query("UPDATE cls_members SET debt_locked_at=CASE WHEN $3::boolean THEN now() END WHERE group_id=$1 AND user_id=$2 AND status='active' RETURNING user_id", [id, userId, b.locked]);
    if (!r.rowCount) throw new ClassError(404, "O‘quvchi topilmadi");
    await notifyUsers([userId], id, { title: b.locked ? "Kabinetingiz yopildi" : "Kabinetingiz ochildi", body: b.locked ? "O‘qituvchingizga yozing." : "Qolgan topshiriqlarni bajarishingiz mumkin.", path: b.locked ? "" : "qarzlar", ref: `debtlock-${id}-${userId}-${Date.now()}`, urgent: true });
    return { locked: b.locked };
  }));
}
