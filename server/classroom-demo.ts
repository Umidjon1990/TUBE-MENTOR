// Sinov havolasi: ro'yxatdan o'tmagan odam guruhning ochib berilgan darslarini ko'radi va ishlaydi.
//
// Har bir haqiqiy guruhning bitta yashirin «sinov nusxasi» bor (cls_groups.demo_of = haqiqiy guruh): kurs va darslar
// o'sha, a'zolari — mehmonlar. Shuning uchun mehmonlarning testlari, so'z kartalari va tinglash natijalari haqiqiy
// guruh reytingi, hisobotlari, davomati va to'lovlariga hech qachon tushmaydi. Sinov nusxasida chat, jonli darsga
// kirish, bildirishnomalar, jarima, to'lov, video yuklash va AI tekshiruv o'chiq; dars yozuvi haqiqiy guruhdan
// (faqat ochiq darslar uchun) ko'rsatiladi. Mehmon «Qo'shilaman» desa — hisobi oddiy hisobga aylanadi va haqiqiy
// guruhning odatiy qo'shilish/to'lov yo'lidan o'tadi.
import type { Express, Request } from "express";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { videoWatchOk } from "./classroom-videocourse";
import { requireAuth } from "./auth";
import { ClassError, needGroup, requireStaff, route, uuid } from "./classroom";
import { cyclePricing } from "./classroom-billing";
import { moveMember } from "./classroom-staff";
import { groupStaff, isGuest, notifyUsers } from "./classroom";

const P = "/api/platform/class";
const userOf = (req: Request) => String(req.session.userId);
const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const newCode = () => Array.from(randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join("");
const codeSchema = z.string().regex(/^[a-z0-9-]{4,40}$/);

/** Haqiqiy guruhning sinov nusxasi (yo'q bo'lsa yaratiladi). */
async function ensureShadow(realId: string) {
  const found = (await pool.query("SELECT id FROM cls_groups WHERE demo_of=$1", [realId])).rows[0];
  if (found) return found.id as string;
  const made = (
    await pool.query(
      `INSERT INTO cls_groups(course_id,name,invite_code,invite_active,auto_approve,allow_peer_dm,leaderboard_mode,teacher_id,demo_of,billing_enabled,discipline,audience)
       SELECT course_id, name || ' (sinov)', 'demo-' || $2, false, false, false, 'top10', teacher_id, id, false, false, audience FROM cls_groups WHERE id=$1
       ON CONFLICT DO NOTHING RETURNING id`,
      [realId, newCode()],
    )
  ).rows[0];
  return made ? (made.id as string) : ((await pool.query("SELECT id FROM cls_groups WHERE demo_of=$1", [realId])).rows[0].id as string);
}

/** Mehmonga ko'rsatiladigan taklif: guruh, ochiq darslar, narx (qolgan darslar bo'yicha), keyingi jonli dars. */
export async function demoOffer(realId: string) {
  const g = (
    await pool.query(
      `SELECT g.id,g.name,g.invite_code,g.invite_active,g.billing_enabled,g.monthly_price,g.trial_until,g.demo_lessons,c.title AS course_title
         FROM cls_groups g JOIN cls_courses c ON c.id=g.course_id WHERE g.id=$1`,
      [realId],
    )
  ).rows[0];
  if (!g) return null;
  const lessons = (
    await pool.query("SELECT id,title,position FROM cls_lessons WHERE id = ANY($1::uuid[]) ORDER BY position", [g.demo_lessons || []])
  ).rows;
  const total = Number((await pool.query("SELECT count(*)::int AS n FROM cls_lessons l JOIN cls_groups g ON g.course_id=l.course_id WHERE g.id=$1", [realId])).rows[0].n);
  const next = (
    await pool.query(
      "SELECT title,starts_at,duration_minutes FROM cls_live_sessions WHERE group_id=$1 AND status<>'cancelled' AND starts_at > now() ORDER BY starts_at LIMIT 1",
      [realId],
    )
  ).rows[0] || null;
  const pricing = g.billing_enabled && g.monthly_price ? await cyclePricing(realId) : null;
  return {
    groupId: g.id,
    groupName: g.name,
    courseTitle: g.course_title,
    openLessons: lessons.map((l: any) => ({ id: l.id, title: l.title, position: l.position })),
    lessonsTotal: total,
    nextLive: next ? { title: next.title, startsAt: next.starts_at, durationMinutes: next.duration_minutes } : null,
    pricing: pricing && {
      monthly: pricing.price,
      lessonsPerMonth: 12,
      perLesson: pricing.perLesson,
      held: pricing.held,
      remaining: pricing.remaining,
      now: pricing.amount,
      cycleEnd: pricing.cycleEnd,
    },
  };
}

/** O'quvchi a'zo bo'lgan boshqa (haqiqiy, o'quvchilar) guruhlar — ko'rish rejimida «shu guruhga o'tish» uchun. */
export async function memberGroups(userId: string, exceptRealId?: string) {
  return (
    await pool.query(
      `SELECT g.id, g.name FROM cls_members m JOIN cls_groups g ON g.id=m.group_id
        WHERE m.user_id=$1 AND m.status='active' AND g.demo_of IS NULL AND NOT g.archived AND g.audience='students' AND ($2::uuid IS NULL OR g.id<>$2)
        ORDER BY m.joined_at DESC`,
      [userId, exceptRealId || null],
    )
  ).rows as { id: string; name: string }[];
}

/** Sinov/ko'rish nusxasining birinchi ochiq darsi bo'lmasa — kursning 1-darsi. */
async function defaultLessons(group: any) {
  let lessons: string[] = (group.demo_lessons || []).map(String);
  if (!lessons.length) {
    const first = (await pool.query("SELECT id FROM cls_lessons WHERE course_id=$1 ORDER BY position, created_at LIMIT 1", [group.course_id])).rows[0];
    if (first) lessons = [String(first.id)];
  }
  return lessons;
}
async function freeCode(_column: "demo_code" | "preview_code") {
  for (let i = 0; i < 6; i++) {
    const c = newCode();
    if (!(await pool.query(`SELECT 1 FROM cls_groups WHERE demo_code=$1 OR preview_code=$1`, [c])).rowCount) return c;
  }
  return fail(500, "Havola yaratib bo‘lmadi, qayta urinib ko‘ring");
}

/** Mehmon haqiqiy guruhning dars yozuvini ko'ra oladimi: sinov nusxasi a'zosi va dars ochiq. */
export async function demoWatchOk(session: { group_id: string; lesson_id: string | null }, userId: string) {
  if (!session.lesson_id) return false;
  // Video darslik o'quvchisi: manba guruh yozuvini, dars unga ochiq bo'lsa, ko'radi.
  if (await videoWatchOk(session, userId)) return true;
  return !!(
    await pool.query(
      `SELECT 1 FROM cls_members m JOIN cls_groups s ON s.id=m.group_id JOIN cls_groups g ON g.id=s.demo_of
        WHERE m.user_id=$1 AND m.status='active' AND g.id=$2 AND (g.demo_code IS NOT NULL OR g.preview_code IS NOT NULL) AND $3::uuid = ANY(g.demo_lessons)`,
      [userId, session.group_id, session.lesson_id],
    )
  ).rowCount;
}

async function demoStats(realId: string) {
  const shadow = (await pool.query("SELECT id FROM cls_groups WHERE demo_of=$1", [realId])).rows[0]?.id;
  if (!shadow) return { visitors: 0, tried: 0, joined: 0, today: 0 };
  const r = (
    await pool.query(
      `SELECT count(*)::int AS visitors,
              count(*) FILTER (WHERE m.joined_at > now() - interval '1 day')::int AS today,
              count(*) FILTER (WHERE EXISTS(SELECT 1 FROM cls_attempts a WHERE a.group_id=$1 AND a.user_id=m.user_id)
                                  OR EXISTS(SELECT 1 FROM cls_part_attempts a WHERE a.group_id=$1 AND a.user_id=m.user_id)
                                  OR EXISTS(SELECT 1 FROM cls_quick_attempts a WHERE a.group_id=$1 AND a.user_id=m.user_id))::int AS tried,
              count(*) FILTER (WHERE EXISTS(SELECT 1 FROM cls_members r WHERE r.group_id=$2 AND r.user_id=m.user_id AND r.status IN ('active','pending')))::int AS joined
         FROM cls_members m WHERE m.group_id=$1`,
      [shadow, realId],
    )
  ).rows[0];
  return r;
}

/**
 * Sinov nusxasida o'chiq bo'limlar: chat (sayt namunani o'zida ko'rsatadi), video/ovozli vazifa yuborish (AI tekshiruv xarajati),
 * to'lov cheklari. Bu yerda server darajasida yopiladi — sayt nima yuborsa ham.
 */
const BLOCKED = /^\/api\/platform\/class\/groups\/([0-9a-f-]{36})\/(chat(?:\/.*)?|tasks\/[^/]+\/submit|payments)$/i;
const demoCache = new Map<string, { at: number; demo: boolean }>();
async function isShadow(groupId: string) {
  const hit = demoCache.get(groupId);
  if (hit && Date.now() - hit.at < 300_000) return hit.demo;
  const demo = !!(await pool.query("SELECT 1 FROM cls_groups WHERE id=$1 AND demo_of IS NOT NULL", [groupId])).rowCount;
  if (demoCache.size > 5000) demoCache.clear();
  demoCache.set(groupId, { at: Date.now(), demo });
  return demo;
}

export function registerClassDemo(app: Express) {
  app.use(async (req, res, next) => {
    const m = BLOCKED.exec(req.path);
    if (!m) return next();
    try {
      if (!(await isShadow(m[1]))) return next();
      if (req.method === "GET" && m[2] === "chat/unread") return res.json({ unread: 0 });
      if (req.method === "GET" && m[2].startsWith("chat")) return res.json({ demo: true, messages: [], threads: [], people: [] });
      res.status(403).json({ code: "demo", message: m[2].startsWith("chat")
        ? "Sinov rejimida chat namuna sifatida ishlaydi: xabarlar hech kimga yuborilmaydi. Guruhga qo‘shilganingizda o‘qituvchi va guruhdoshlaringizga yoza olasiz."
        : m[2] === "payments" ? "To‘lov guruhga qo‘shilgandan keyin qilinadi"
        : "Sinov rejimida vazifalar yuborilmaydi va tekshirilmaydi. Guruhga qo‘shilganingizda o‘qituvchi va avtomatik tekshiruv baholaydi." });
    } catch (e) {
      next(e);
    }
  });

  /* ---------- O'qituvchi: sinov havolasini boshqarish ---------- */
  app.get(P + "/admin/groups/:id/demo", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const { group } = await needGroup(id, userOf(req), "view");
    if (group.demo_of) fail(400, "Bu sinov nusxasi");
    const lessons = (await pool.query("SELECT id,title,position,kind FROM cls_lessons WHERE course_id=$1 ORDER BY position, created_at", [group.course_id])).rows;
    return {
      enabled: !!group.demo_code,
      code: group.demo_code,
      lessons: (group.demo_lessons || []).map(String),
      courseLessons: lessons,
      stats: await demoStats(id),
      offer: group.demo_code ? await demoOffer(id) : null,
    };
  }));
  app.put(P + "/admin/groups/:id/demo", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const { group } = await needGroup(id, userOf(req));
    if (group.demo_of) fail(400, "Bu sinov nusxasi");
    const b = z.object({ enabled: z.boolean(), lessons: z.array(uuid).max(60).optional(), regenerate: z.boolean().optional() }).parse(req.body);
    let lessons: string[] = b.lessons ?? (group.demo_lessons || []).map(String);
    if (b.lessons) {
      const ok = (await pool.query("SELECT id FROM cls_lessons WHERE course_id=$1 AND id = ANY($2::uuid[])", [group.course_id, b.lessons])).rows.map((r: any) => String(r.id));
      lessons = b.lessons.filter((x) => ok.includes(x));
    }
    if (b.enabled && !lessons.length) {
      // Standart: kursning 1-darsi.
      const first = (await pool.query("SELECT id FROM cls_lessons WHERE course_id=$1 ORDER BY position, created_at LIMIT 1", [group.course_id])).rows[0];
      if (first) lessons = [String(first.id)];
    }
    let code: string | null = group.demo_code;
    if (!b.enabled) code = null;
    else if (!code || b.regenerate) {
      await ensureShadow(id);
      code = await freeCode("demo_code");
    }
    await pool.query("UPDATE cls_groups SET demo_code=$2, demo_lessons=$3::uuid[] WHERE id=$1", [id, code, lessons]);
    return { enabled: !!code, code, lessons, stats: await demoStats(id) };
  }));

  /* ---------- A'zolar uchun ko'rish havolasi (o'qituvchi) ---------- */
  app.get(P + "/admin/groups/:id/preview", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const { group } = await needGroup(id, userOf(req), "view");
    if (group.demo_of) fail(400, "Bu sinov nusxasi");
    const shadow = (await pool.query("SELECT id FROM cls_groups WHERE demo_of=$1", [id])).rows[0]?.id;
    const switched = shadow
      ? Number((await pool.query(
          "SELECT count(*)::int AS n FROM cls_members s JOIN cls_members r ON r.user_id=s.user_id AND r.group_id=$2 AND r.status='active' WHERE s.group_id=$1 AND EXISTS(SELECT 1 FROM cls_members o WHERE o.user_id=s.user_id AND o.status='removed' AND o.group_id<>$2)",
          [shadow, id],
        )).rows[0].n)
      : 0;
    return { enabled: !!group.preview_code, code: group.preview_code, lessons: (group.demo_lessons || []).map(String), switched };
  }));
  app.put(P + "/admin/groups/:id/preview", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const { group } = await needGroup(id, userOf(req));
    if (group.demo_of) fail(400, "Bu sinov nusxasi");
    const b = z.object({ enabled: z.boolean(), regenerate: z.boolean().optional() }).parse(req.body);
    let code: string | null = group.preview_code;
    if (!b.enabled) code = null;
    else if (!code || b.regenerate) {
      await ensureShadow(id);
      code = await freeCode("preview_code");
    }
    const lessons = await defaultLessons(group);
    await pool.query("UPDATE cls_groups SET preview_code=$2, demo_lessons=$3::uuid[] WHERE id=$1", [id, code, lessons]);
    return { enabled: !!code, code, lessons };
  }));

  /* ---------- Ko'rish havolasi (o'quvchi): faqat guruhlarimiz a'zolari ---------- */
  const previewGroup = async (raw: string) => {
    const code = codeSchema.safeParse(raw);
    const g = code.success ? (await pool.query("SELECT id,name FROM cls_groups WHERE preview_code=$1 AND NOT archived", [code.data])).rows[0] : null;
    if (!g) fail(404, "Bu ko‘rish havolasi eskirgan yoki o‘chirilgan. O‘qituvchidan yangi havola so‘rang.");
    return g as { id: string; name: string };
  };
  app.get(P + "/preview/:code", route(async (req) => {
    const g = await previewGroup(String(req.params.code));
    const o = await demoOffer(g.id);
    return { offer: o && { groupId: o.groupId, groupName: o.groupName, courseTitle: o.courseTitle, openLessons: o.openLessons, lessonsTotal: o.lessonsTotal, nextLive: o.nextLive } };
  }));
  app.post(P + "/preview/:code/enter", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const g = await previewGroup(String(req.params.code));
    const real = (await pool.query("SELECT status FROM cls_members WHERE group_id=$1 AND user_id=$2", [g.id, uid])).rows[0];
    if (real?.status === "active") return { groupId: g.id, real: true };
    if ((await isGuest(uid)) || !(await memberGroups(uid, g.id)).length)
      fail(403, "Bu havola faqat guruhlarimizda o‘qiyotgan o‘quvchilar uchun. Akkauntingizga kiring yoki o‘qituvchidan sinov havolasini so‘rang.");
    const shadow = await ensureShadow(g.id);
    const u = (await pool.query("SELECT full_name FROM users WHERE id=$1", [uid])).rows[0];
    await pool.query(
      `INSERT INTO cls_members(group_id,user_id,status,display_name,billing_exempt) VALUES($1,$2,'active',$3,true)
       ON CONFLICT(group_id,user_id) DO UPDATE SET status='active'`,
      [shadow, uid, (u?.full_name || "O‘quvchi").slice(0, 60)],
    );
    return { groupId: shadow, real: false };
  }));

  /** O'quvchi o'zi guruhini almashtiradi (ko'rish/sinov sinfxonasidan): to'lov holati o'zgarmaydi. */
  app.post(P + "/groups/:id/switch", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const b = z.object({ from: uuid, confirm: z.literal(true, { errorMap: () => ({ message: "O‘tishni tasdiqlang" }) }) }).parse(req.body);
    const shadow = (await pool.query("SELECT demo_of FROM cls_groups WHERE id=$1", [id])).rows[0];
    if (!shadow?.demo_of) fail(404, "Guruh topilmadi");
    const target = shadow.demo_of as string;
    if (!(await pool.query("SELECT 1 FROM cls_members WHERE group_id=$1 AND user_id=$2 AND status='active'", [id, uid])).rowCount) fail(403, "Avval ko‘rish havolasi orqali kiring");
    if (!(await memberGroups(uid, target)).some((g) => g.id === b.from)) fail(403, "Siz bu guruh a’zosi emassiz");
    const names = (await pool.query("SELECT id,name,archived FROM cls_groups WHERE id = ANY($1::uuid[])", [[b.from, target]])).rows;
    const fromName = names.find((x: any) => x.id === b.from)?.name, to = names.find((x: any) => x.id === target);
    if (!to || to.archived) fail(404, "Guruh topilmadi");
    await moveMember(b.from, target, uid);
    const who = (await pool.query("SELECT COALESCE(NULLIF(m.display_name,''),u.full_name) AS n FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.user_id=$2", [target, uid])).rows[0]?.n || "O‘quvchi";
    const staff = [...new Set([...(await groupStaff(target)), ...(await groupStaff(b.from))].filter((s) => s.role === "teacher").map((s) => s.user_id))];
    await notifyUsers(staff, target, { title: "O‘quvchi guruhini almashtirdi", body: `${who}: «${fromName}» → «${to.name}» (o‘zi, ko‘rish havolasidan). To‘lovi o‘zgarmadi.`, path: "", ref: `switch-${uid}-${target}-${Date.now()}` }).catch(() => undefined);
    await notifyUsers([uid], target, { title: `Siz «${to.name}» guruhiga o‘tdingiz`, body: "Darslar, chat va jonli darslar endi shu guruhda. To‘lovingiz o‘zgarmadi.", path: "darslar", ref: `switch-self-${uid}-${target}` }).catch(() => undefined);
    return { moved: true, groupId: target, from: { id: b.from, name: fromName }, to: { id: target, name: to.name } };
  }));

  /* ---------- Ommaviy: havola sahifasi (kirishsiz) ---------- */
  app.get(P + "/demo/:code", route(async (req) => {
    const code = codeSchema.safeParse(req.params.code);
    const g = code.success ? (await pool.query("SELECT id FROM cls_groups WHERE demo_code=$1 AND NOT archived", [code.data])).rows[0] : null;
    if (!g) fail(404, "Bu sinov havolasi eskirgan yoki o‘chirilgan. O‘qituvchidan yangi havola so‘rang.");
    return { offer: await demoOffer(g.id) };
  }));

  /* ---------- Kirish: mehmon (yoki kirgan foydalanuvchi) sinov nusxasiga qo'shiladi ---------- */
  app.post(P + "/demo/:code/enter", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const code = codeSchema.safeParse(req.params.code);
    const g = code.success ? (await pool.query("SELECT id FROM cls_groups WHERE demo_code=$1 AND NOT archived", [code.data])).rows[0] : null;
    if (!g) fail(404, "Bu sinov havolasi eskirgan yoki o‘chirilgan");
    // Allaqachon haqiqiy guruh a'zosi — to'g'ridan-to'g'ri o'z sinfxonasiga.
    const real = (await pool.query("SELECT status FROM cls_members WHERE group_id=$1 AND user_id=$2", [g.id, uid])).rows[0];
    if (real?.status === "active") return { groupId: g.id, real: true };
    const shadow = await ensureShadow(g.id);
    const u = (await pool.query("SELECT full_name FROM users WHERE id=$1", [uid])).rows[0];
    await pool.query(
      `INSERT INTO cls_members(group_id,user_id,status,display_name,billing_exempt) VALUES($1,$2,'active',$3,true)
       ON CONFLICT(group_id,user_id) DO UPDATE SET status='active'`,
      [shadow, uid, (u?.full_name || "Mehmon").slice(0, 60)],
    );
    return { groupId: shadow, real: false };
  }));
}

/** Ro'yxatdan o'tmagan, 14 kundan beri kirmagan mehmonlar va ularning sinov natijalari o'chiriladi. */
export async function cleanupGuests() {
  const old = (
    await pool.query(
      `SELECT u.id FROM users u WHERE u.is_guest AND u.is_active AND u.created_at < now() - interval '14 days'
         AND NOT EXISTS(SELECT 1 FROM platform_sessions s WHERE s.user_id=u.id AND s.revoked_at IS NULL AND s.expires_at > now() + interval '76 days')
       LIMIT 500`,
    )
  ).rows;
  let removed = 0;
  for (const { id } of old) {
    try {
      await pool.query("DELETE FROM users WHERE id=$1 AND is_guest", [id]);
      removed++;
    } catch {
      // Boshqa jadvalda bog'langan yozuv bo'lsa — o'chirmaymiz (keyingi safar ham tegmaymiz).
      await pool.query("UPDATE users SET is_active=false WHERE id=$1 AND is_guest", [id]).catch(() => undefined);
    }
  }
  return removed;
}
