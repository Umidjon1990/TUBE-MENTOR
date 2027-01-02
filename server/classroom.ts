import { choosePaper, startPaper, paperSize } from "./classroom-bank";
import { QUICK_PASS } from "./classroom-chain";
// Sinfxona (online kurs): kurs → darslar (+test), guruh → a'zolar, jadval, e'lonlar, natijalar.
// Rollar: admin (hamma narsa), o'qituvchi (o'z guruhlari va kurslari), yordamchi (biriktirilgan guruhda chat va
// vazifalarni ko'radi, sozlamalarni o'zgartirmaydi). O'quvchi guruhga taklif havolasi orqali qo'shiladi.
import type { Express, NextFunction, Request, Response } from "express";
import { randomBytes, randomInt } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { isOpenLesson, openLessons } from "./open-month";
import { VIDEO_TERMS, videoCompleted, videoSourceOf } from "./classroom-videocourse";
import { requireAuth } from "./auth";
import { currentOffer, isPreapproved, recordAgreement } from "./classroom-enroll";
import { mainDueFor, mainGate } from "./classroom-flow";
import { OFFER_CONSENTS } from "./offer-draft";

export class ClassError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
type Handler = (req: Request, res: Response) => Promise<unknown>;
export const route = (fn: Handler) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.set("Cache-Control", "no-store");
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (error) {
    if (error instanceof ClassError) return res.status(error.status).json({ message: error.message });
    if (error instanceof z.ZodError) return res.status(400).json({ message: "Ma’lumot noto‘g‘ri kiritildi" });
    next(error);
  }
};
export const uuid = z.string().uuid();
const userOf = (req: Request) => String(req.session.userId);

/* ------------------------------------------------------------------ */
/* Schemas                                                             */
/* ------------------------------------------------------------------ */
const choiceSchema = z.object({
  q: z.string().trim().min(1).max(2000),
  options: z.array(z.string().trim().min(1).max(500)).min(2).max(6),
  correct: z.number().int().min(0),
  explanation: z.string().trim().max(2000).optional().default(""),
  topic: z.string().trim().max(80).optional(),
  /** Savol rasmi (cls_media xeshi). So'z imtihonida imgWord — so'z raqami, import paytida xeshga aylanadi. */
  img: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  imgWord: z.number().int().min(1).max(80).optional(),
  /** Oraliq nazorat banki: savol qaysi dars/bo'limdan (masalan «L3:grammar») — har o'quvchiga shu bo'yicha tanlab beriladi. */
  pool: z.string().trim().max(40).optional(),
}).refine((q) => q.correct < q.options.length, "To‘g‘ri javob varianti noto‘g‘ri");
/** So'zlardan gap tuzish: words — to'g'ri tartibda; o'quvchiga aralashtirib ko'rsatiladi. */
const orderSchema = z.object({
  type: z.literal("order"),
  q: z.string().trim().min(1).max(2000),
  words: z.array(z.string().trim().min(1).max(120)).min(2).max(14),
  /** Boshqa to'g'ri tartiblar (masalan, ega fe'ldan oldin kelgan varianti) — xuddi shu so'zlardan. */
  alts: z.array(z.array(z.string().trim().min(1).max(120)).min(2).max(14)).max(6).optional(),
  explanation: z.string().trim().max(2000).optional().default(""),
  topic: z.string().trim().max(80).optional(),
});
/** Moslashtirish: pairs — to'g'ri juftliklar (a ↔ b); o'quvchiga b tomoni aralashtirib ko'rsatiladi. */
const matchSchema = z.object({
  type: z.literal("match"),
  q: z.string().trim().min(1).max(2000),
  pairs: z.array(z.object({ a: z.string().trim().min(1).max(200), b: z.string().trim().min(1).max(200) })).min(2).max(8),
  explanation: z.string().trim().max(2000).optional().default(""),
  topic: z.string().trim().max(80).optional(),
});
const singleQuestion = z.union([orderSchema, matchSchema, choiceSchema]);
export const questionSchema = singleQuestion.and(z.object({
  pool: z.string().trim().max(40).optional(),
  variants: z.array(singleQuestion).max(12).optional(),
}));
export const answersSchema = z.object({ answers: z.array(z.union([z.number().int().min(0).max(10), z.array(z.number().int().min(0).max(20)).max(20)]).nullable()).max(100) });
export const quizSchema = z.object({
  questions: z.array(questionSchema).min(1).max(100),
  timeLimitMinutes: z.number().int().min(1).max(240).nullable().optional(),
  maxAttempts: z.number().int().min(1).max(20).optional(),
});
const lessonSchema = z.object({
  title: z.string().trim().min(1).max(200),
  kind: z.enum(["lesson", "midterm", "final"]).default("lesson"),
  body: z.string().max(50000).optional().default(""),
  videoUrl: z.string().trim().max(1000).optional().default(""),
  passPercent: z.number().int().min(0).max(100).optional().default(60),
});
const groupSettings = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  inviteActive: z.boolean().optional(),
  autoApprove: z.boolean().optional(),
  allowPeerDm: z.boolean().optional(),
  leaderboardMode: z.enum(["top10", "all"]).optional(),
  latePenalty: z.number().int().min(0).max(100).optional(),
  archived: z.boolean().optional(),
  offerRequired: z.boolean().optional(),
  discipline: z.boolean().optional(),
  /** Darsdan keyingi vazifalar muddati, soat (tezkor topshiriq ham shu muddatda). */
  taskHours: z.number().int().min(2).max(168).optional(),
  freeRecording: z.boolean().optional(),
  /** Kamera nazorati qat'iy: qoidabuzarlikda yozuv qabul qilinmaydi (false — faqat ogohlantirish). */
  cameraStrict: z.boolean().optional(),
});
export const inviteCode = () => randomBytes(9).toString("base64url");

/* ------------------------------------------------------------------ */
/* Access                                                              */
/* ------------------------------------------------------------------ */
export async function isAdmin(userId: string) {
  return (await pool.query("SELECT role FROM users WHERE id=$1", [userId])).rows[0]?.role === "admin";
}
export type StaffRole = "admin" | "teacher" | "assistant";
/** Platformadagi o'qituvchilik roli (guruhdan qat'i nazar). */
/** Shu guruhda shu telefon raqamli BOSHQA hisob bormi — takroriy hisob ochilishining oldini olish. */
export async function assertNoDuplicatePhone(groupId: string, userId: string, phone: string) {
  const key = String(phone || "").replace(/\D/g, "").slice(-9);
  if (key.length < 9) return;
  const other = (
    await pool.query(
      `SELECT COALESCE(NULLIF(m.display_name,''),u.full_name) AS name FROM cls_members m JOIN users u ON u.id=m.user_id
        WHERE m.group_id=$1 AND m.user_id<>$2 AND m.status<>'removed' AND u.is_active
          AND (right(regexp_replace(COALESCE(m.phone,''),'\\D','','g'),9)=$3 OR right(regexp_replace(COALESCE(u.phone,''),'\\D','','g'),9)=$3)
        LIMIT 1`,
      [groupId, userId, key],
    )
  ).rows[0];
  if (other)
    throw new ClassError(
      409,
      `Bu telefon raqami bilan guruhda boshqa hisob bor («${other.name}»). Yangi hisob ochmang — avval qaysi usul bilan kirgan bo‘lsangiz (Telegram, Google yoki telefon + kod), o‘sha bilan kiring. Kira olmasangiz, kirish sahifasidagi «Kira olmayapman» tugmasini bosing yoki o‘qituvchingizga yozing.`,
    );
}

export async function staffRole(userId: string): Promise<StaffRole | null> {
  const r = (await pool.query("SELECT u.role, s.role AS staff, s.active FROM users u LEFT JOIN cls_staff s ON s.user_id=u.id WHERE u.id=$1", [userId])).rows[0];
  if (!r) return null;
  if (r.role === "admin") return "admin";
  return r.staff && r.active ? (r.staff as StaffRole) : null;
}
/** Shu guruhdagi roli: admin hamma guruhda; o'qituvchi/yordamchi faqat biriktirilgan guruhida. */
export async function groupRole(groupId: string, userId: string): Promise<StaffRole | null> {
  const r = (
    await pool.query(
      `SELECT u.role, gs.role AS grole, s.active FROM users u
         LEFT JOIN cls_group_staff gs ON gs.user_id=u.id AND gs.group_id=$1
         LEFT JOIN cls_staff s ON s.user_id=u.id
        WHERE u.id=$2`,
      [groupId, userId],
    )
  ).rows[0];
  if (!r) return null;
  if (r.role === "admin") return "admin";
  return r.grole && r.active !== false ? (r.grole as StaffRole) : null;
}
/** Guruh bo'yicha ruxsat: "view" — o'qituvchi va yordamchi; "manage" — faqat admin va o'qituvchi. */
export async function needGroup(groupId: string, userId: string, level: "view" | "manage" = "manage") {
  const g = (await pool.query("SELECT g.*, c.title AS course_title FROM cls_groups g JOIN cls_courses c ON c.id=g.course_id WHERE g.id=$1", [groupId])).rows[0];
  if (!g) fail(404, "Guruh topilmadi");
  const role = await groupRole(groupId, userId);
  if (!role || (level === "manage" && role === "assistant")) fail(role ? 403 : 404, role ? "Bu amal faqat o‘qituvchi uchun" : "Guruh topilmadi");
  return { group: g, role: role as StaffRole };
}
/** Kurs bo'yicha ruxsat: admin; kurs egasi; yoki shu kurs bo'yicha guruhning o'qituvchisi. */
export async function needCourse(courseId: string, userId: string, level: "view" | "manage" = "manage") {
  const c = (await pool.query("SELECT * FROM cls_courses WHERE id=$1", [courseId])).rows[0];
  if (!c) fail(404, "Kurs topilmadi");
  const role = await staffRole(userId);
  if (role === "admin") return c;
  if (role && c.owner_id === userId) return c;
  const via = (
    await pool.query("SELECT gs.role FROM cls_group_staff gs JOIN cls_groups g ON g.id=gs.group_id WHERE g.course_id=$1 AND gs.user_id=$2", [courseId, userId])
  ).rows.map((r: any) => r.role);
  if (via.includes("teacher") || (level === "view" && via.length)) return c;
  return fail(404, "Kurs topilmadi");
}
export async function needLesson(lessonId: string, userId: string, level: "view" | "manage" = "manage") {
  const l = (await pool.query("SELECT * FROM cls_lessons WHERE id=$1", [lessonId])).rows[0];
  if (!l) fail(404, "Dars topilmadi");
  await needCourse(l.course_id, userId, level);
  return l;
}
/** Guruh xodimlari (o'qituvchi + yordamchi) — bildirishnoma va "O'qituvchi" kontakti uchun. */
export async function groupStaff(groupId: string) {
  return (
    await pool.query(
      `SELECT gs.user_id, gs.role, u.full_name FROM cls_group_staff gs JOIN users u ON u.id=gs.user_id
        LEFT JOIN cls_staff s ON s.user_id=gs.user_id
        WHERE gs.group_id=$1 AND u.is_active AND (u.role='admin' OR s.active) ORDER BY (gs.role='teacher') DESC, gs.created_at`,
      [groupId],
    )
  ).rows as { user_id: string; role: string; full_name: string }[];
}
/** Kirgan foydalanuvchi o'qituvchi/yordamchi/admin bo'lishi shart. */
export const requireStaff = (req: Request, res: Response, next: NextFunction) =>
  requireAuth(req, res, async (err?: unknown) => {
    if (err) return next(err);
    try {
      const role = await staffRole(String(req.session.userId));
      if (!role) return res.status(403).json({ message: "Faqat o‘qituvchilar uchun" });
      res.locals.staffRole = role;
      next();
    } catch (e) {
      next(e);
    }
  });
/** Guruhga kirish: guruh xodimi har doim; o'quvchi faqat faol a'zo bo'lsa. */
export async function membership(groupId: string, userId: string) {
  const g = (await pool.query("SELECT * FROM cls_groups WHERE id=$1", [groupId])).rows[0];
  if (!g) fail(404, "Guruh topilmadi");
  const role = await groupRole(groupId, userId);
  if (role) return { group: g, teacher: true, role, manage: role !== "assistant", member: null as any };
  const m = (await pool.query("SELECT * FROM cls_members WHERE group_id=$1 AND user_id=$2", [groupId, userId])).rows[0];
  if (!m || m.status !== "active") fail(403, m?.status === "pending" ? "A’zoligingiz o‘qituvchi tasdig‘ini kutmoqda" : "Bu guruhga kirish huquqingiz yo‘q");
  if (g.archived) fail(403, "Guruh yopilgan");
  return { group: g, teacher: false, role: null as StaffRole | null, manage: false, member: m };
}

/* ------------------------------------------------------------------ */
/* Lesson state (ochilish qoidasi)                                     */
/* ------------------------------------------------------------------ */
type LessonRow = { id: string; source_key?: string | null; position: number; kind: string; title: string; pass_percent: number; has_quiz: boolean; opens_at: Date | null; due_at: Date | null; question_count: number; max_attempts: number | null; task_count: number; live_status?: string | null; live_at?: Date | null };
export type LessonState = LessonRow & { unlocked: boolean; reason: "open" | "date" | "previous" | "unscheduled" | "live" | "demo"; best: number | null; attempts: number; passed: boolean };

/** Sinov hisobi (admin "O'quvchi sifatida kirish"): barcha qulflar ochiq, urinishlar cheklanmaydi, jarima yozilmaydi. */
/** SQL shart: qism hammaga ochiq yoki foydalanuvchi sinov hisobi / admin / guruh o'qituvchisi (previewOnly qismlar uchun). */
export const PREVIEW_OK = (alias: string, groupParam: string, userParam: string) =>
  `(NOT COALESCE((${alias}.data->>'previewOnly')::boolean,false)
     OR EXISTS(SELECT 1 FROM users pu WHERE pu.id=${userParam} AND (pu.is_test OR pu.role='admin'))
     OR EXISTS(SELECT 1 FROM cls_group_staff ps WHERE ps.group_id=${groupParam} AND ps.user_id=${userParam}))`;
/** Sinov havolasi: guruh sinov nusxasi bo'lsa — haqiqiy guruh va ochiq darslar, aks holda null. */
export async function demoOf(groupId: string): Promise<{ source: string; lessons: string[] } | null> {
  const r = (await pool.query("SELECT s.demo_of AS source, g.demo_lessons AS lessons FROM cls_groups s JOIN cls_groups g ON g.id=s.demo_of WHERE s.id=$1", [groupId])).rows[0];
  return r ? { source: r.source, lessons: (r.lessons || []).map(String) } : null;
}
export async function isGuest(userId: string) {
  return !!(await pool.query("SELECT is_guest FROM users WHERE id=$1", [userId])).rows[0]?.is_guest;
}
export async function isTestUser(userId: string) {
  return !!(await pool.query("SELECT is_test FROM users WHERE id=$1", [userId])).rows[0]?.is_test;
}
export async function lessonStates(groupId: string, userId: string, teacher = false, now = new Date()): Promise<LessonState[]> {
  if (!teacher && (await isTestUser(userId))) teacher = true;
  const demo = await demoOf(groupId);
  // Video darslik guruhi: jonli darslar, ochilish sanalari va yozuvlar manba (jonli) guruhdan olinadi.
  const videoSource = demo ? null : await videoSourceOf(groupId);
  const lessons: (LessonRow & { recording_ready?: boolean })[] = (
    await pool.query(
      `SELECT l.id,l.source_key,l.position,l.kind,l.title,l.pass_percent,(q.lesson_id IS NOT NULL) AS has_quiz,
              COALESCE((SELECT sum(d.value::int) FROM jsonb_each_text(q.draw) d), jsonb_array_length(q.questions),0)::int AS question_count, 1 AS max_attempts,
              gl.opens_at, gl.due_at,
              (SELECT (count(*) FILTER (WHERE NOT t.pool) + COALESCE(bool_or(t.pool),false)::int)::int FROM cls_tasks t WHERE t.lesson_id=l.id) AS task_count,
              EXISTS(SELECT 1 FROM cls_video_files vf WHERE vf.source_key=l.source_key) AS has_video,
              ls.status AS live_status, ls.starts_at AS live_at, ls.recording_ready
         FROM cls_groups g JOIN cls_lessons l ON l.course_id=g.course_id
         LEFT JOIN LATERAL (SELECT CASE WHEN s.finalized_at IS NOT NULL THEN 'ended' ELSE s.status END AS status, s.starts_at, (s.recording_state='ready') AS recording_ready FROM cls_live_sessions s
                             WHERE s.group_id=COALESCE(g.video_of,g.id) AND s.lesson_id=l.id AND s.status<>'cancelled' ORDER BY s.starts_at DESC LIMIT 1) ls ON true
         LEFT JOIN cls_quizzes q ON q.lesson_id=l.id
         LEFT JOIN cls_group_lessons gl ON gl.group_id=COALESCE(g.video_of,g.id) AND gl.lesson_id=l.id
        WHERE g.id=$1 ORDER BY l.position, l.created_at`,
      [groupId],
    )
  ).rows;
  const videoDone = videoSource && !teacher ? await videoCompleted(groupId, videoSource, userId) : null;
  const best = new Map<string, { best: number; attempts: number }>(
    (
      await pool.query(
        `SELECT lesson_id, max(effective_percent)::int AS best, count(*)::int AS attempts
           FROM cls_attempts WHERE group_id=$1 AND user_id=$2 AND submitted_at IS NOT NULL AND NOT practice GROUP BY lesson_id`,
        [groupId, userId],
      )
    ).rows.map((r: any) => [r.lesson_id, { best: r.best, attempts: r.attempts }]),
  );
  const manual = new Set(
    (await pool.query("SELECT lesson_id FROM cls_unlocks WHERE group_id=$1 AND user_id=$2", [groupId, userId])).rows.map((r: any) => r.lesson_id),
  );
  const free = await openLessons(groupId);
  let previousPassed = true;
  return lessons.map((l) => {
    const b = best.get(l.id);
    const passed = l.has_quiz ? (b?.best ?? -1) >= l.pass_percent : true;
    let reason: LessonState["reason"] = "open";
    // Sinov nusxasi: faqat o'qituvchi ochib bergan darslar ochiq (jonli dars va sanaga qaralmaydi), qolgani qulf.
    if (demo && !teacher) reason = demo.lessons.includes(String(l.id)) ? "open" : "demo";
    else if (videoDone && !manual.has(l.id)) {
      // Video darslik: dars jonli guruhda o'tib yozuvi tayyor bo'lgach (yoki tayyor video dars sanasi kelgach) va
      // oldingi darsning hamma bosqichi topshirilgach ochiladi.
      if (l.live_status) reason = l.live_status === "ended" && l.recording_ready ? "open" : "live";
      else if (!l.opens_at) reason = "unscheduled";
      else if (new Date(l.opens_at) > now) reason = "date";
      if (reason === "open" && !previousPassed && l.kind !== "midterm") reason = "previous";
    } else if (!teacher && !manual.has(l.id)) {
      // Jonli darsi bor dars: Zoom'da dars boshlangandan keyin ochiladi (oldingi darsdan o'tish shart emas).
      // Jonli dars o'rniga qo'yilgan tayyor video dars ham xuddi shunday — sanasi kelganda ochiladi.
      if (l.live_status) reason = l.live_status === "live" || l.live_status === "ended" ? "open" : "live";
      else if (!l.opens_at) reason = "unscheduled";
      else if (new Date(l.opens_at) > now) reason = "date";
      else if (!previousPassed && !(l as any).has_video && l.kind !== "midterm") reason = "previous";
    }
    if (free.has(String(l.id))) reason = "open"; // ochiq oy: oldingi darsga qaralmaydi
    const unlocked = reason === "open";
    // Oraliq nazorat zanjirni to'smaydi: keyingi darslar unga qaramaydi (o'tish bali yo'q, natija e'lon qilinadi).
    if (l.kind !== "midterm") previousPassed = videoDone ? unlocked && videoDone.has(l.id) : unlocked && (passed || !!b?.attempts);
    return { ...l, question_count:paperSize(l.question_count,l.source_key), unlocked, reason, best: b?.best ?? null, attempts: Math.min(1,b?.attempts ?? 0), passed };
  });
}

/* ------------------------------------------------------------------ */
/* Quiz attempts                                                       */
/* ------------------------------------------------------------------ */
function shuffle<T>(items: T[]) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
/** Savollar va variantlar tartibi har urinishda aralashtiriladi; layout = asl indekslar. */
const items = (q: any): string[] => (q.type === "order" ? q.words : q.type === "match" ? q.pairs : q.options);
/** Oraliq nazorat: bankdan har bo'lim («L1:grammar» …) bo'yicha belgilangan sondagi savollar tasodifiy tanlanadi.
 *  Har o'quvchiga boshqa to'plam tushadi (qisman takrorlanishi mumkin); bo'limda savol yetmasa — borida. */
export function drawIndexes(questions: any[], draw: Record<string, number>): number[] {
  const out: number[] = [];
  for (const [pool, n] of Object.entries(draw)) {
    const idx = questions.map((q, i) => (q?.pool === pool ? i : -1)).filter((i) => i >= 0);
    out.push(...shuffle(idx).slice(0, Math.max(0, Number(n) || 0)));
  }
  return out;
}
export function makeLayout(questions: any[], only?: number[]) {
  return shuffle(only ?? questions.map((_, i) => i)).map((qi) => {
    let o = shuffle(items(questions[qi]).map((_, j) => j));
    // Gap tuzishda aralashtirilgan tartib tasodifan to'g'ri chiqmasin.
    if (o.length > 2 && (questions[qi].type === "order" || questions[qi].type === "match") && o.every((v, i) => v === i)) o = [...o.slice(1), o[0]];
    return { q: qi, o };
  });
}
export function present(questions: any[], layout: { q: number; o: number[] }[]) {
  return layout.map((l) => {
    const q = questions[l.q];
    if (q.type === "match") return { type: "match", q: q.q, left: q.pairs.map((p: any) => p.a), right: l.o.map((j) => q.pairs[j].b) };
    return q.type === "order" ? { type: "order", q: q.q, words: l.o.map((j) => q.words[j]) } : { q: q.q, options: l.o.map((j) => q.options[j]), ...(q.img ? { img: q.img } : {}) };
  });
}
/** answers[i]: variant raqami (test) yoki ko'rsatilgan so'zlar tartibi (gap tuzish). */
export function grade(questions: any[], layout: { q: number; o: number[] }[], answers: (number | number[] | null)[]) {
  let score = 0;
  const review = layout.map((l, i) => {
    const q = questions[l.q], chosen = answers[i] ?? null;
    if (q.type === "match") {
      // chosen[i] = chap tomondagi i-element uchun tanlangan (ko'rsatilgan) o'ng element raqami.
      const ok = Array.isArray(chosen) && chosen.length === q.pairs.length && chosen.every((d, i) => l.o[d] === i);
      if (ok) score++;
      return { type: "match", q: q.q, pairs: q.pairs.map((p: any,j:number) => ({left:p.a, answer:p.b, selected:Array.isArray(chosen) ? q.pairs[l.o[chosen[j]]]?.b ?? null : null, right:Array.isArray(chosen) && l.o[chosen[j]] === j})), left: q.pairs.map((p: any) => p.a), side: l.o.map((j) => q.pairs[j].b), chosen, answer: q.pairs.map((p: any) => `${p.a} — ${p.b}`).join("; "), right: ok, explanation: q.explanation || "", topic: q.topic || null };
    }
    if (q.type === "order") {
      const seq = Array.isArray(chosen) ? chosen.map((d) => l.o[d]) : [];
      // So'zlar matni bo'yicha solishtiriladi: bir xil so'zlar o'rni almashsa ham, boshqa to'g'ri tartib (alts) ham qabul qilinadi.
      const said = seq.length === q.words.length && new Set(seq).size === seq.length ? seq.map((k) => q.words[k]).join(" ") : null;
      const right = said !== null && [q.words, ...((q.alts as string[][]) || [])].some((w) => w.join(" ") === said);
      if (right) score++;
      return { type: "order", q: q.q, words: l.o.map((j) => q.words[j]), chosen, answer: [q.words,...(q.alts || [])].map(w=>w.join(" ")).join(" / "), right, explanation: q.explanation || "", topic: q.topic || null };
    }
    const original = typeof chosen === "number" ? l.o[chosen] : null;
    const right = original === q.correct;
    if (right) score++;
    return { q: q.q, options: l.o.map((j) => q.options[j]), chosen, correct: l.o.indexOf(q.correct), right, explanation: q.explanation || "", topic: q.topic || null };
  });
  return { score, max: layout.length, review };
}

/* ---------------- Imtihon (oraliq nazorat) ---------------- */
/** Yuborishda internet sekinligi uchun qo'shimcha vaqt. */
export function reviewTopics(review: any[]) {
  return [...new Set(review.filter(r => !r.right && r.topic).map(r => r.topic))];
}
export const EXAM_GRACE = 2 * 60_000;
/** Imtihon tugash vaqti: boshlangandan test vaqti o'tgach yoki nazorat yopilishi — qaysi biri oldin bo'lsa. */
export function examEnds(quiz: { time_limit_minutes?: number | null }, startedAt: Date | string, dueAt?: Date | string | null) {
  const byTimer = quiz.time_limit_minutes ? new Date(startedAt).getTime() + quiz.time_limit_minutes * 60_000 : Infinity;
  const byClose = dueAt ? new Date(dueAt).getTime() : Infinity;
  return Math.min(byTimer, byClose);
}
function examInfo(quiz: any, a: { started_at: Date | string }, dueAt?: Date | string | null) {
  if (!quiz.exam) return {};
  const end = examEnds(quiz, a.started_at, dueAt);
  return Number.isFinite(end) ? { endsAt: new Date(end).toISOString() } : {};
}
/** Vaqti tugagan, yuborilmagan imtihon urinishini serverdagi javoblar (draft) bilan yakunlaydi. */
export async function finalizeExam(attemptId: string) {
  const a = (await pool.query("SELECT a.*, COALESCE(a.question_snapshot,b.questions,q.questions) AS questions FROM cls_attempts a JOIN cls_quizzes q ON q.lesson_id=a.lesson_id LEFT JOIN cls_previous_banks b ON b.lesson_id=a.lesson_id AND b.kind='main' WHERE a.id=$1 AND a.submitted_at IS NULL AND NOT a.practice", [attemptId])).rows[0];
  if (!a) return;
  const given = Array.isArray(a.draft) ? a.draft : [];
  const g = grade(a.questions, a.layout, a.layout.map((_: unknown, i: number) => given[i] ?? null));
  const percent = Math.round((g.score / Math.max(1, g.max)) * 100);
  await pool.query("UPDATE cls_attempts SET answers=$2,score=$3,percent=$4,effective_percent=$4,late=false,submitted_at=now() WHERE id=$1 AND submitted_at IS NULL", [attemptId, JSON.stringify(given), g.score, percent]);
}
/** Guruhdagi vaqti o'tgan imtihon urinishlarini yakunlash (o'qituvchi natijalarni ochganda va davriy). */
export async function finalizeExpiredExams(groupId?: string) {
  const rows = (await pool.query(
    `SELECT a.id, a.started_at, q.time_limit_minutes, gl.due_at FROM cls_attempts a JOIN cls_quizzes q ON q.lesson_id=a.lesson_id AND q.exam
       JOIN cls_groups g ON g.id=a.group_id LEFT JOIN cls_group_lessons gl ON gl.group_id=COALESCE(g.video_of,g.id) AND gl.lesson_id=a.lesson_id
      WHERE a.submitted_at IS NULL AND NOT a.practice AND ($1::uuid IS NULL OR a.group_id=$1)`,
    [groupId ?? null],
  )).rows;
  for (const r of rows) if (Date.now() > examEnds(r, r.started_at, r.due_at) + EXAM_GRACE) await finalizeExam(r.id);
}

/** Imtihon testi holati (o'quvchi uchun): boshlanganmi, topshirilganmi, natija. */
const isSecondMidterm = (key?: string | null) => /^(a1|b1)-n2$/.test(key || "");
// Keep answer keys private during the same upload grace period used in submit/finalize.
function reviewOpen(due: Date | string | null) {
  return !!due && Date.now() > new Date(due).getTime() + EXAM_GRACE;
}
function requireReviewOpen(due: Date | string | null) {
  if (!reviewOpen(due)) fail(403, "Mashq va izohlar guruh nazorati yakunlangach ochiladi.");
}
function midtermPoints(score: number, max: number, oral: number | null = null) {
  const writtenPoints = Math.round(800 * score / max) / 10;
  return { writtenPoints, finalPoints: oral == null ? null : Math.round((writtenPoints + Number(oral)) * 10) / 10 };
}
async function examAttemptState(groupId: string, lessonId: string, userId: string, release = false) {
  const r = (await pool.query(
    `SELECT a.started_at, a.submitted_at, a.score, a.max_score, a.percent
       ${release ? ", a.id, a.layout, a.answers, a.question_snapshot" : ""} FROM cls_attempts a
      WHERE a.group_id=$1 AND a.lesson_id=$2 AND a.user_id=$3 AND NOT a.practice ORDER BY a.submitted_at NULLS LAST, a.started_at LIMIT 1`,
    [groupId, lessonId, userId],
  )).rows[0];
  if (!r) return { status: "new" };
  const canReview = release && r.submitted_at && Array.isArray(r.question_snapshot) && Array.isArray(r.layout)
    && r.layout.every((item: any) => r.question_snapshot[item.q]);
  return r.submitted_at ? { status: "done", score: r.score, max: r.max_score, percent: r.percent,
    ...(canReview ? { attemptId: r.id, review: grade(r.question_snapshot, r.layout, r.answers || []).review } : {}) } : { status: "started", startedAt: r.started_at };
}
export const MAX_ORAL_STARTS = 2;
/** Og'zaki savol o'quvchiga ko'rinishi: javob matni (text_ar) hech qachon yuborilmaydi. */
const oralTask = (t: any, strict: boolean) => ({
  id: t.id, title: "Og‘zaki savol", prompt_ar: t.prompt_ar, prompt_uz: t.prompt_uz, max_seconds: t.max_seconds, prep_seconds: t.prep_seconds, min_seconds: t.min_seconds,
  video: t.video, proctor: t.proctor, mode: t.mode, max_score: t.max_score, strict,
});
async function oralState(groupId: string, lessonId: string, userId: string, tasks: any[], dueAt: Date | null, chain: any[]) {
  const pooled = tasks.filter((t) => t.pool);
  const pick = (await pool.query("SELECT task_id,starts FROM cls_task_picks WHERE lesson_id=$1 AND group_id=$2 AND user_id=$3", [lessonId, groupId, userId])).rows[0];
  const mine = pick ? pooled.find((t) => t.id === pick.task_id) : null;
  const sent = pooled.find((t) => t.submission && t.submission.status !== "returned") || null;
  const step = chain.find((c: any) => c.pool);
  const strict = !!(await pool.query("SELECT camera_strict FROM cls_groups WHERE id=$1", [groupId])).rows[0]?.camera_strict;
  const sub = sent?.submission || null;
  const openAll = await isOpenLesson(groupId, lessonId);
  return {
    total: pooled.length,
    maxSeconds: pooled[0]?.max_seconds ?? 60,
    prepSeconds: pooled[0]?.prep_seconds ?? 0,
    starts: pick?.starts || 0,
    maxStarts: openAll ? (pick?.starts || 0) + MAX_ORAL_STARTS : MAX_ORAL_STARTS,
    open: step ? step.open : true,
    closesAt: dueAt,
    closed: !!dueAt && Date.now() > new Date(dueAt).getTime(),
    // Savol faqat boshlagandan keyin ko'rinadi (qayta kirsa — o'sha savol).
    task: mine && pick.starts > 0 ? oralTask(mine, strict) : null,
    submission: sub ? (sub.status === "graded" ? { id: sub.id, status: sub.status, score: sub.score, created_at: sub.created_at, max: sent.max_score } : { id: sub.id, status: sub.status, created_at: sub.created_at }) : null,
  };
}

/* ------------------------------------------------------------------ */
/* Leaderboard                                                         */
/* ------------------------------------------------------------------ */
/** Reyting bo'limlari: har bir topshiriq natijasi qaysi bo'limga qo'shiladi. */
export const SECTIONS = [
  { key: "grammar", label: "Nahv va sarf" },
  { key: "text", label: "Matn va tarjima" },
  { key: "vocab", label: "So‘z boyligi" },
  { key: "listening", label: "Tinglash" },
  { key: "oral", label: "Og‘zaki" },
] as const;
export type SectionKey = (typeof SECTIONS)[number]["key"];
/** Teng ball — bir xil o'rin (1, 2, 2, 4 …). */
function rankBy<T>(rows: T[], score: (r: T) => number) {
  const sorted = [...rows].sort((a, b) => score(b) - score(a));
  const rank = new Map<T, number>();
  sorted.forEach((r, i) => rank.set(r, i > 0 && score(sorted[i - 1]) === score(r) ? rank.get(sorted[i - 1])! : i + 1));
  return rank;
}
export async function leaderboard(groupId: string, onlyUser?: string) {
  // Ball: har topshiriqning eng yaxshi natijasi (%) — asosiy test, tezkor topshiriq, qo'shimcha qismlar — va baholangan og'zaki vazifalar balli.
  // Bo'limlar: asosiy test, tezkor va mustahkamlash/tahlil → nahv va sarf; tarjima va matn qismlari → matn; so'z kartalari → so'z boyligi;
  // tinglash testlari → tinglash; video/ovozli vazifalar → og'zaki. Jarima ballari alohida ko'rsatiladi.
  const rows = (
    await pool.query(
      `WITH best AS (
         SELECT user_id, max(effective_percent) AS p FROM cls_attempts
          WHERE group_id=$1 AND submitted_at IS NOT NULL AND NOT practice GROUP BY user_id, lesson_id),
       quick AS (
         SELECT user_id, max(percent) AS p FROM cls_quick_attempts WHERE group_id=$1 AND submitted_at IS NOT NULL AND NOT practice GROUP BY user_id, lesson_id),
       parts AS (
         SELECT a.user_id, max(a.percent) AS p,
                min(CASE WHEN pt.kind='listening' THEN 'listening' WHEN pt.kind='vocab' THEN 'vocab'
                         WHEN pt.title ~* '^(tarjima|matn)' THEN 'text' ELSE 'grammar' END) AS sec
           FROM cls_part_attempts a JOIN cls_parts pt ON pt.id=a.part_id
          WHERE a.group_id=$1 AND a.submitted_at IS NOT NULL AND NOT a.practice GROUP BY a.user_id, a.part_id),
       tasks AS (
         SELECT user_id, max(COALESCE(score,0)) AS p FROM cls_submissions
          WHERE group_id=$1 AND status='graded' GROUP BY user_id, task_id),
       items AS (
         SELECT user_id, 'grammar' AS sec, COALESCE(p,0) AS p FROM best
         UNION ALL SELECT user_id, 'grammar', COALESCE(p,0) FROM quick
         UNION ALL SELECT user_id, sec, COALESCE(p,0) FROM parts
         UNION ALL SELECT user_id, 'oral', COALESCE(p,0) FROM tasks)
       SELECT m.user_id, COALESCE(NULLIF(m.display_name,''), u.full_name) AS name,
              COALESCE(sum(i.p),0)::int AS points, count(i.sec)::int AS done,
              COALESCE(sum(i.p) FILTER (WHERE i.sec='grammar'),0)::int AS grammar,
              COALESCE(sum(i.p) FILTER (WHERE i.sec='text'),0)::int AS text,
              COALESCE(sum(i.p) FILTER (WHERE i.sec='vocab'),0)::int AS vocab,
              COALESCE(sum(i.p) FILTER (WHERE i.sec='listening'),0)::int AS listening,
              COALESCE(sum(i.p) FILTER (WHERE i.sec='oral'),0)::int AS oral,
              (SELECT COALESCE(sum(points),0) FROM cls_penalties pe WHERE pe.group_id=$1 AND pe.user_id=m.user_id AND NOT pe.cancelled)::int AS penalties
         FROM cls_members m JOIN users u ON u.id=m.user_id LEFT JOIN items i ON i.user_id=m.user_id
        WHERE m.group_id=$1 AND m.status='active' AND ($2::text IS NULL OR m.user_id=$2)
        GROUP BY m.user_id, m.display_name, u.full_name
        ORDER BY points DESC, name`,
      [groupId, onlyUser ?? null],
    )
  ).rows;
  const overall = rankBy(rows, (r: any) => r.points);
  const per = Object.fromEntries(SECTIONS.map((x) => [x.key, rankBy(rows, (r: any) => r[x.key])])) as Record<SectionKey, Map<any, number>>;
  return rows.map((r: any) => ({
    ...r,
    rank: overall.get(r)!,
    sections: Object.fromEntries(SECTIONS.map((x) => [x.key, { points: r[x.key] as number, rank: per[x.key].get(r)! }])) as Record<SectionKey, { points: number; rank: number }>,
  }));
}
/** Kursda qaysi bo'limlar bor (yo'g'ini reytingda ko'rsatmaymiz). */
export async function courseSections(groupId: string): Promise<SectionKey[]> {
  const r = (
    await pool.query(
      `SELECT EXISTS(SELECT 1 FROM cls_parts p JOIN cls_lessons l ON l.id=p.lesson_id WHERE l.course_id=g.course_id AND p.kind<>'vocab' AND p.kind<>'listening' AND p.title ~* '^(tarjima|matn)') AS text,
              EXISTS(SELECT 1 FROM cls_parts p JOIN cls_lessons l ON l.id=p.lesson_id WHERE l.course_id=g.course_id AND p.kind='vocab') AS vocab,
              EXISTS(SELECT 1 FROM cls_parts p JOIN cls_lessons l ON l.id=p.lesson_id WHERE l.course_id=g.course_id AND p.kind='listening') AS listening,
              EXISTS(SELECT 1 FROM cls_tasks t JOIN cls_lessons l ON l.id=t.lesson_id WHERE l.course_id=g.course_id) AS oral
         FROM cls_groups g WHERE g.id=$1`,
      [groupId],
    )
  ).rows[0] || {};
  return SECTIONS.map((x) => x.key).filter((k) => k === "grammar" || r[k]);
}

/** O'qituvchilar guruhlari uchun yagona ichki kurs (darslarsiz, kurslar ro'yxatida ko'rinmaydi). */
async function teachersCourse(): Promise<string> {
  const found = (await pool.query("SELECT id FROM cls_courses WHERE level='teachers' ORDER BY created_at LIMIT 1")).rows[0];
  if (found) return found.id;
  return (await pool.query("INSERT INTO cls_courses(title,description,level) VALUES('O‘qituvchilar guruhi','Zoom uchrashuvlar, chat va qo‘llanma materiallari','teachers') RETURNING id")).rows[0].id;
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */
export function registerClassroom(app: Express) {
  const P = "/api/platform/class";

  /* ---------- Admin: kurslar va darslar ---------- */
  app.get(P + "/admin/courses", requireStaff, route(async (req, res) => ({
    courses: (
      await pool.query(
        `SELECT c.*, (SELECT count(*)::int FROM cls_lessons l WHERE l.course_id=c.id) AS lessons,
                (SELECT count(*)::int FROM cls_groups g WHERE g.course_id=c.id AND NOT g.archived) AS groups
           FROM cls_courses c WHERE NOT c.archived AND c.level<>'teachers'
            AND ($1 OR c.owner_id=$2 OR EXISTS(SELECT 1 FROM cls_groups g JOIN cls_group_staff gs ON gs.group_id=g.id WHERE g.course_id=c.id AND gs.user_id=$2))
          ORDER BY c.created_at DESC`,
        [res.locals.staffRole === "admin", userOf(req)],
      )
    ).rows,
  })));
  app.post(P + "/admin/courses", requireStaff, route(async (req, res) => {
    if (res.locals.staffRole === "assistant") fail(403, "Kursni faqat o‘qituvchi yaratadi");
    const b = z.object({ title: z.string().trim().min(1).max(200), description: z.string().max(5000).optional().default(""), level: z.string().max(40).optional().default("") }).parse(req.body);
    return { course: (await pool.query("INSERT INTO cls_courses(title,description,level,owner_id) VALUES($1,$2,$3,$4) RETURNING *", [b.title, b.description, b.level, userOf(req)])).rows[0] };
  }));
  app.patch(P + "/admin/courses/:id", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needCourse(id, userOf(req));
    const b = z.object({ title: z.string().trim().min(1).max(200).optional(), description: z.string().max(5000).optional(), level: z.string().max(40).optional(), archived: z.boolean().optional() }).parse(req.body);
    const c = (await pool.query(
      "UPDATE cls_courses SET title=COALESCE($2,title),description=COALESCE($3,description),level=COALESCE($4,level),archived=COALESCE($5,archived) WHERE id=$1 RETURNING *",
      [id, b.title ?? null, b.description ?? null, b.level ?? null, b.archived ?? null],
    )).rows[0];
    return c ? { course: c } : fail(404, "Kurs topilmadi");
  }));
  app.get(P + "/admin/courses/:id", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const course = await needCourse(id, userOf(req), "view");
    const lessons = (
      await pool.query(
        `SELECT l.*, q.questions, q.time_limit_minutes, q.max_attempts,
                COALESCE((SELECT json_agg(t ORDER BY t.created_at) FROM cls_tasks t WHERE t.lesson_id=l.id),'[]') AS tasks
           FROM cls_lessons l LEFT JOIN cls_quizzes q ON q.lesson_id=l.id WHERE l.course_id=$1 ORDER BY l.position, l.created_at`,
        [id],
      )
    ).rows;
    return { course, lessons };
  }));
  app.post(P + "/admin/courses/:id/lessons", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needCourse(id, userOf(req));
    const b = lessonSchema.parse(req.body);
    const pos = (await pool.query("SELECT COALESCE(max(position),0)+1 AS p FROM cls_lessons WHERE course_id=$1", [id])).rows[0].p;
    const l = (await pool.query(
      "INSERT INTO cls_lessons(course_id,position,kind,title,body,video_url,pass_percent) SELECT $1,$2,$3,$4,$5,$6,$7 WHERE EXISTS(SELECT 1 FROM cls_courses WHERE id=$1) RETURNING *",
      [id, pos, b.kind, b.title, b.body, b.videoUrl, b.passPercent],
    )).rows[0];
    return l ? { lesson: l } : fail(404, "Kurs topilmadi");
  }));
  app.patch(P + "/admin/lessons/:id", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needLesson(id, userOf(req));
    const b = lessonSchema.partial().extend({ position: z.number().int().min(1).max(1000).optional() }).parse(req.body);
    const l = (await pool.query(
      `UPDATE cls_lessons SET title=COALESCE($2,title),kind=COALESCE($3,kind),body=COALESCE($4,body),video_url=COALESCE($5,video_url),
              pass_percent=COALESCE($6,pass_percent),position=COALESCE($7,position) WHERE id=$1 RETURNING *`,
      [id, b.title ?? null, b.kind ?? null, b.body ?? null, b.videoUrl ?? null, b.passPercent ?? null, b.position ?? null],
    )).rows[0];
    return l ? { lesson: l } : fail(404, "Dars topilmadi");
  }));
  app.delete(P + "/admin/lessons/:id", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needLesson(id, userOf(req));
    const used = (await pool.query("SELECT 1 FROM cls_attempts WHERE lesson_id=$1 LIMIT 1", [id])).rowCount;
    if (used) fail(409, "Bu dars bo‘yicha natijalar bor, uni o‘chirib bo‘lmaydi");
    await pool.query("DELETE FROM cls_lessons WHERE id=$1", [id]);
  }));
  app.put(P + "/admin/lessons/:id/quiz", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needLesson(id, userOf(req));
    const b = quizSchema.parse(req.body);
    const q = (await pool.query(
      `INSERT INTO cls_quizzes(lesson_id,questions,time_limit_minutes,max_attempts) SELECT $1,$2,$3,$4 WHERE EXISTS(SELECT 1 FROM cls_lessons WHERE id=$1)
       ON CONFLICT(lesson_id) DO UPDATE SET questions=EXCLUDED.questions,time_limit_minutes=EXCLUDED.time_limit_minutes,max_attempts=EXCLUDED.max_attempts,updated_at=now() RETURNING *`,
      [id, JSON.stringify(b.questions), b.timeLimitMinutes ?? null, 1],
    )).rows[0];
    return q ? { quiz: q } : fail(404, "Dars topilmadi");
  }));
  app.delete(P + "/admin/lessons/:id/quiz", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needLesson(id, userOf(req));
    await pool.query("DELETE FROM cls_quizzes WHERE lesson_id=$1", [id]);
  }));

  /* ---------- Admin: guruhlar ---------- */
  app.get(P + "/admin/groups", requireStaff, route(async (req, res) => ({
    groups: (
      await pool.query(
        `SELECT g.*, c.title AS course_title, COALESCE(gs.role, CASE WHEN $1 THEN 'admin' END) AS my_role,
                (SELECT count(*)::int FROM cls_members m WHERE m.group_id=g.id AND m.status='active') AS members,
                (SELECT count(*)::int FROM cls_members m WHERE m.group_id=g.id AND m.status='pending') AS pending
           FROM cls_groups g JOIN cls_courses c ON c.id=g.course_id
           LEFT JOIN cls_group_staff gs ON gs.group_id=g.id AND gs.user_id=$2
          WHERE (g.archived = $3) AND g.demo_of IS NULL AND ($1 OR gs.user_id IS NOT NULL) ORDER BY g.created_at DESC`,
        [res.locals.staffRole === "admin", userOf(req), req.query.archived === "1"],
      )
    ).rows,
  })));
  app.post(P + "/admin/groups", requireStaff, route(async (req) => {
    const b = z.object({ courseId: uuid.optional(), name: z.string().trim().min(1).max(120), audience: z.enum(["students", "teachers"]).default("students") }).parse(req.body);
    // O'qituvchilar guruhi darslarga bog'lanmaydi: ichki «O'qituvchilar» kursi ishlatiladi, oferta va intizom o'chiq.
    const teachers = b.audience === "teachers";
    const courseId = teachers ? await teachersCourse() : b.courseId || fail(400, "Kursni tanlang");
    if (!teachers) await needCourse(courseId, userOf(req));
    const g = (await pool.query(
      "INSERT INTO cls_groups(course_id,name,invite_code,teacher_id,audience,offer_required,discipline,leaderboard_mode) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
      [courseId, b.name, inviteCode(), userOf(req), b.audience, !teachers, !teachers, "top10"],
    )).rows[0];
    await pool.query("INSERT INTO cls_group_staff(group_id,user_id,role) VALUES($1,$2,'teacher') ON CONFLICT DO NOTHING", [g.id, userOf(req)]);
    return { group: g };
  }));
  app.patch(P + "/admin/groups/:id", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req));
    const b = groupSettings.parse(req.body);
    const g = (await pool.query(
      `UPDATE cls_groups SET name=COALESCE($2,name),invite_active=COALESCE($3,invite_active),auto_approve=COALESCE($4,auto_approve),
              allow_peer_dm=COALESCE($5,allow_peer_dm),leaderboard_mode=COALESCE($6,leaderboard_mode),late_penalty=COALESCE($7,late_penalty),archived=COALESCE($8,archived),
              offer_required=COALESCE($9,offer_required), discipline=COALESCE($10,discipline), task_hours=COALESCE($11,task_hours), free_recording=COALESCE($12,free_recording),
              camera_strict=COALESCE($13,camera_strict)
        WHERE id=$1 RETURNING *`,
      [id, b.name ?? null, b.inviteActive ?? null, b.autoApprove ?? null, b.allowPeerDm ?? null, b.leaderboardMode ?? null, b.latePenalty ?? null, b.archived ?? null, b.offerRequired ?? null, b.discipline ?? null, b.taskHours ?? null, b.freeRecording ?? null, b.cameraStrict ?? null],
    )).rows[0];
    return g ? { group: g } : fail(404, "Guruh topilmadi");
  }));
  app.post(P + "/admin/groups/:id/invite", requireStaff, route(async (req) => {
    await needGroup(uuid.parse(req.params.id), userOf(req));
    const g = (await pool.query("UPDATE cls_groups SET invite_code=$2, invite_active=true WHERE id=$1 RETURNING *", [uuid.parse(req.params.id), inviteCode()])).rows[0];
    return g ? { group: g } : fail(404, "Guruh topilmadi");
  }));
  app.get(P + "/admin/groups/:id", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const { group, role } = await needGroup(id, userOf(req), "view");
    const members = (
      await pool.query(
        `SELECT m.user_id,m.status,m.phone,m.display_name,m.joined_at,m.muted_until,u.full_name,u.username,
                (SELECT a.id FROM cls_agreements a WHERE a.group_id=m.group_id AND a.user_id=m.user_id ORDER BY a.accepted_at DESC LIMIT 1) AS agreement_id
           FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.status<>'removed' ORDER BY m.status DESC, m.joined_at`,
        [id],
      )
    ).rows;
    const schedule = (
      await pool.query(
        `SELECT l.id AS lesson_id,l.position,l.title,l.kind,gl.opens_at,gl.due_at FROM cls_lessons l
           LEFT JOIN cls_group_lessons gl ON gl.lesson_id=l.id AND gl.group_id=$1 WHERE l.course_id=$2 ORDER BY l.position`,
        [id, group.course_id],
      )
    ).rows;
    const announcements = (await pool.query("SELECT * FROM cls_announcements WHERE group_id=$1 ORDER BY pinned DESC, created_at DESC LIMIT 50", [id])).rows;
    const staff = await groupStaff(id);
    const guides = (await pool.query("SELECT guide_id FROM cls_group_guides WHERE group_id=$1 ORDER BY created_at", [id])).rows.map((r) => r.guide_id);
    const pro = (await pool.query("SELECT user_id, guide_id FROM cls_group_pro WHERE group_id=$1", [id])).rows;
    return { group, members, schedule, announcements, staff, myRole: role, guides, pro };
  }));
  /** Arxiv: guruhdan chiqarilgan o'quvchilar (qaytarish mumkin). */
  app.get(P + "/admin/groups/:id/archived", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req), "view");
    return {
      members: (await pool.query(
        `SELECT m.user_id, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, m.phone, m.joined_at, m.removed_at, m.removed_reason, m.paid_until,
                (SELECT COALESCE(sum(p.amount),0)::int FROM cls_payments p WHERE p.group_id=m.group_id AND p.user_id=m.user_id AND p.status='approved') AS paid_total
           FROM cls_members m JOIN users u ON u.id=m.user_id
          WHERE m.group_id=$1 AND m.status='removed' AND u.is_active ORDER BY m.removed_at DESC NULLS LAST, name`,
        [id],
      )).rows,
    };
  }));
  /** Bir nechtasini darhol arxivlash (masalan, to'lov qilmaganlar). */
  app.post(P + "/admin/groups/:id/members/archive", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req));
    const b = z.object({ userIds: z.array(z.string().min(1).max(100)).min(1).max(300), reason: z.string().trim().max(200).default("To‘lov qilinmagan") }).parse(req.body);
    const n = (await pool.query(
      "UPDATE cls_members SET status='removed', removed_at=now(), removed_reason=$3, removed_by=$4, removal_due_at=NULL WHERE group_id=$1 AND user_id = ANY($2::varchar[]) AND status='active'",
      [id, b.userIds, b.reason, userOf(req)],
    )).rowCount;
    return { archived: n };
  }));
  app.post(P + "/admin/groups/:id/members/:userId", requireStaff, route(async (req) => {
    await needGroup(uuid.parse(req.params.id), userOf(req));
    const b = z.object({ action: z.enum(["approve", "remove", "restore", "mute", "unmute"]), hours: z.number().int().min(1).max(720).optional(), reason: z.string().trim().max(200).optional() }).parse(req.body);
    const args = [uuid.parse(req.params.id), z.string().min(1).max(100).parse(req.params.userId)];
    const sql = {
      approve: "UPDATE cls_members SET status='active' WHERE group_id=$1 AND user_id=$2",
      // Chiqarish = arxivlash: baholar, to'lovlar, chat saqlanadi; o'quvchi guruhga kira olmaydi.
      remove: "UPDATE cls_members SET status='removed', removed_at=now(), removed_reason=NULLIF($3,''), removed_by=$4, removal_due_at=NULL WHERE group_id=$1 AND user_id=$2 AND status<>'removed'",
      restore: "UPDATE cls_members SET status='active', removed_at=NULL, removed_reason=NULL, removed_by=NULL, removal_due_at=NULL WHERE group_id=$1 AND user_id=$2 AND status='removed'",
      mute: "UPDATE cls_members SET muted_until=now()+make_interval(hours=>$3) WHERE group_id=$1 AND user_id=$2",
      unmute: "UPDATE cls_members SET muted_until=NULL WHERE group_id=$1 AND user_id=$2",
    }[b.action];
    const r = await pool.query(sql, b.action === "mute" ? [...args, b.hours ?? 24] : b.action === "remove" ? [...args, b.reason || "", userOf(req)] : args);
    if (!r.rowCount) fail(404, "A’zo topilmadi");
  }));
  /** Jadval: har bir dars uchun ochilish va muddat; yoki boshlanish sanasi + hafta kunlari bilan avtomatik. */
  /** Bitta dars topshiriqlari muddatini belgilash/uzaytirish (null — odatdagi muddatga qaytarish). */
  app.put(P + "/admin/groups/:id/lessons/:lessonId/deadline", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id), lessonId = uuid.parse(req.params.lessonId);
    await needGroup(id, userOf(req));
    const b = z.object({ tasksDueAt: z.string().datetime({ offset: true }).nullable() }).parse(req.body);
    const r = await pool.query(
      `INSERT INTO cls_group_lessons(group_id,lesson_id,tasks_due_at)
         SELECT g.id,l.id,$3 FROM cls_groups g JOIN cls_lessons l ON l.course_id=g.course_id WHERE g.id=$1 AND l.id=$2
       ON CONFLICT(group_id,lesson_id) DO UPDATE SET tasks_due_at=EXCLUDED.tasks_due_at RETURNING tasks_due_at`,
      [id, lessonId, b.tasksDueAt],
    );
    if (!r.rowCount) fail(404, "Dars bu guruh kursida topilmadi");
    return { tasksDueAt: r.rows[0].tasks_due_at };
  }));
  app.put(P + "/admin/groups/:id/schedule", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req));
    const b = z.union([
      z.object({ items: z.array(z.object({ lessonId: uuid, opensAt: z.string().datetime({ offset: true }).nullable(), dueAt: z.string().datetime({ offset: true }).nullable() })).max(500) }),
      z.object({
        auto: z.object({
          startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
          openTime: z.string().regex(/^\d{2}:\d{2}$/),
          dueHours: z.number().int().min(1).max(24 * 14),
        }),
      }),
    ]).parse(req.body);
    const g = (await pool.query("SELECT course_id FROM cls_groups WHERE id=$1", [id])).rows[0] || fail(404, "Guruh topilmadi");
    let items: { lessonId: string; opensAt: string | null; dueAt: string | null }[];
    if ("items" in b) items = b.items;
    else {
      const lessons = (await pool.query("SELECT id FROM cls_lessons WHERE course_id=$1 ORDER BY position", [g.course_id])).rows;
      items = [];
      const d = new Date(b.auto.startDate + "T" + b.auto.openTime + ":00+05:00");
      for (const l of lessons) {
        // Hafta kuni Toshkent vaqti bo'yicha: 1 = dushanba ... 7 = yakshanba.
        const weekday = () => ((new Date(d.getTime() + 5 * 3600e3).getUTCDay() + 6) % 7) + 1;
        while (!b.auto.weekdays.includes(weekday())) d.setTime(d.getTime() + 86400e3);
        items.push({ lessonId: l.id, opensAt: d.toISOString(), dueAt: new Date(d.getTime() + b.auto.dueHours * 3600e3).toISOString() });
        d.setTime(d.getTime() + 86400e3);
      }
    }
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      for (const it of items)
        await c.query(
          `INSERT INTO cls_group_lessons(group_id,lesson_id,opens_at,due_at) SELECT $1,$2,$3,$4 WHERE EXISTS(SELECT 1 FROM cls_lessons WHERE id=$2 AND course_id=$5)
           ON CONFLICT(group_id,lesson_id) DO UPDATE SET opens_at=EXCLUDED.opens_at,due_at=EXCLUDED.due_at,
             notified_at=CASE WHEN cls_group_lessons.opens_at IS DISTINCT FROM EXCLUDED.opens_at THEN NULL ELSE cls_group_lessons.notified_at END`,
          [id, it.lessonId, it.opensAt, it.dueAt, g.course_id],
        );
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
    return { items };
  }));
  app.post(P + "/admin/groups/:id/unlock", requireStaff, route(async (req) => {
    await needGroup(uuid.parse(req.params.id), userOf(req));
    const b = z.object({ userId: z.string().min(1).max(100), lessonId: uuid }).parse(req.body);
    await pool.query("INSERT INTO cls_unlocks(group_id,user_id,lesson_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [uuid.parse(req.params.id), b.userId, b.lessonId]);
  }));
  app.post(P + "/admin/groups/:id/announcements", requireStaff, route(async (req) => {
    await needGroup(uuid.parse(req.params.id), userOf(req));
    const b = z.object({ body: z.string().trim().min(1).max(4000), pinned: z.boolean().optional().default(false) }).parse(req.body);
    const a = (await pool.query("INSERT INTO cls_announcements(group_id,body,pinned) SELECT $1,$2,$3 WHERE EXISTS(SELECT 1 FROM cls_groups WHERE id=$1) RETURNING *", [uuid.parse(req.params.id), b.body, b.pinned])).rows[0];
    if (!a) fail(404, "Guruh topilmadi");
    await notifyGroup(a.group_id, { title: "Yangi e’lon", body: b.body.slice(0, 140), path: "" });
    return { announcement: a };
  }));
  app.delete(P + "/admin/announcements/:id", requireStaff, route(async (req) => {
    const a = (await pool.query("SELECT group_id FROM cls_announcements WHERE id=$1", [uuid.parse(req.params.id)])).rows[0] || fail(404, "E’lon topilmadi");
    await needGroup(a.group_id, userOf(req));
    await pool.query("DELETE FROM cls_announcements WHERE id=$1", [uuid.parse(req.params.id)]);
  }));
  app.get(P + "/admin/groups/:id/gradebook", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const { group: g } = await needGroup(id, userOf(req), "view");
    const columns = (
      await pool.query(
        `SELECT l.id,l.position,l.title,l.kind,'quiz' AS type FROM cls_lessons l JOIN cls_quizzes q ON q.lesson_id=l.id WHERE l.course_id=$1
         UNION ALL SELECT t.id,l.position,t.title,'task','task' FROM cls_tasks t JOIN cls_lessons l ON l.id=t.lesson_id WHERE l.course_id=$1
         ORDER BY position`,
        [g.course_id],
      )
    ).rows;
    const cells = (
      await pool.query(
        `SELECT user_id, lesson_id AS id, max(effective_percent)::int AS value FROM cls_attempts WHERE group_id=$1 AND submitted_at IS NOT NULL AND NOT practice GROUP BY user_id, lesson_id
         UNION ALL SELECT user_id, task_id, max(score)::int FROM cls_submissions WHERE group_id=$1 AND status='graded' GROUP BY user_id, task_id`,
        [id],
      )
    ).rows;
    return { columns, cells, ranking: await leaderboard(id) };
  }));

  /* ---------- Taklif havolasi ---------- */
  app.get(P + "/invite/:code", route(async (req) => {
    const code = z.string().min(4).max(40).parse(req.params.code);
    const g = (await pool.query(
      "SELECT g.id,g.name,g.invite_active,g.archived,g.offer_required,g.audience,g.video_of,g.monthly_price,c.title AS course_title,c.description FROM cls_groups g JOIN cls_courses c ON c.id=g.course_id WHERE g.invite_code=$1",
      [code],
    )).rows[0];
    if (!g || !g.invite_active || g.archived) fail(404, "Taklif havolasi eskirgan yoki noto‘g‘ri");
    let status: string | null = null;
    if (req.session.userId)
      status = (await pool.query("SELECT status FROM cls_members WHERE group_id=$1 AND user_id=$2", [g.id, req.session.userId])).rows[0]?.status || null;
    const offer = g.offer_required ? await currentOffer() : null;
    return {
      group: { id: g.id, name: g.name, courseTitle: g.course_title, description: g.description, audience: g.audience, videoCourse: !!g.video_of, monthlyPrice: g.video_of ? g.monthly_price : undefined },
      status,
      offer: offer && { version: offer.version, body: offer.body, consents: OFFER_CONSENTS },
      videoTerms: g.video_of ? VIDEO_TERMS : undefined,
    };
  }));
  app.post(P + "/invite/:code/join", requireAuth, route(async (req) => {
    const code = z.string().min(4).max(40).parse(req.params.code);
    // Sinov havolasi mehmoni avval telefon va kirish kodi bilan ro'yxatdan o'tadi (aks holda hisobiga boshqa qurilmadan kira olmaydi).
    if (await isGuest(userOf(req))) fail(409, "Avval telefon raqamingiz va kirish kodingiz bilan ro‘yxatdan o‘ting");
    const b = z.object({
      phone: z.string().trim().transform((v) => v.replace(/[\s()-]/g, "")).pipe(z.string().regex(/^\+?\d{9,15}$/, "Telefon raqami noto‘g‘ri")),
      name: z.string().trim().min(2).max(80),
      agreement: z.unknown().optional(),
      videoAgree: z.boolean().optional(),
    }).parse(req.body);
    const g = (await pool.query("SELECT * FROM cls_groups WHERE invite_code=$1", [code])).rows[0];
    if (!g || !g.invite_active || g.archived) fail(404, "Taklif havolasi eskirgan yoki noto‘g‘ri");
    if (g.video_of && b.videoAgree !== true) fail(400, "Video darslik shartlariga rozilik belgisini qo‘ying");
    // Oferta: rozilik yozilmasa qo'shilib bo'lmaydi (guruh sozlamasida o'chirilmagan bo'lsa).
    const existing = (await pool.query("SELECT status FROM cls_members WHERE group_id=$1 AND user_id=$2", [g.id, userOf(req)])).rows[0];
    const agreement = existing && existing.status !== "removed" ? null : await recordAgreement(req, g, b.name, b.phone, b.agreement);
    await assertNoDuplicatePhone(g.id, userOf(req), b.phone);
    const status = g.auto_approve || (await isPreapproved(g.id, b.phone)) ? "active" : "pending";
    const m = (await pool.query(
      `INSERT INTO cls_members(group_id,user_id,status,phone,display_name) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(group_id,user_id) DO UPDATE SET phone=EXCLUDED.phone, display_name=EXCLUDED.display_name,
         status=CASE WHEN cls_members.status='removed' THEN 'pending' ELSE cls_members.status END
       RETURNING status`,
      [g.id, userOf(req), status, b.phone, b.name],
    )).rows[0];
    const staffIds = (await groupStaff(g.id)).map((x) => x.user_id);
    if (staffIds.length)
      await notifyUsers(staffIds, g.id, {
        title: m.status === "pending" ? "Guruhga qo‘shilish so‘rovi" : "Guruhga yangi o‘quvchi qo‘shildi",
        body: `${b.name} — ${g.name}`,
        path: "",
        ref: `join-${g.id}-${userOf(req)}`,
      });
    return { groupId: g.id, status: m.status, agreementId: agreement?.id || null };
  }));

  /* ---------- O'quvchi ---------- */
  app.get(P + "/my", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const role = await staffRole(uid);
    const groups = (
      await pool.query(
        role
          ? `SELECT g.id,g.name,c.title AS course_title,'active' AS status FROM cls_groups g JOIN cls_courses c ON c.id=g.course_id
              WHERE NOT g.archived AND g.demo_of IS NULL AND ($2 OR EXISTS(SELECT 1 FROM cls_group_staff gs WHERE gs.group_id=g.id AND gs.user_id=$1)) ORDER BY g.created_at DESC`
          : `SELECT g.id,g.name,c.title AS course_title,m.status,g.audience,(g.demo_of IS NOT NULL) AS demo FROM cls_members m JOIN cls_groups g ON g.id=m.group_id JOIN cls_courses c ON c.id=g.course_id
              WHERE m.user_id=$1 AND m.status IN ('active','pending') AND NOT g.archived
                -- haqiqiy guruhga qo'shilgach sinov nusxasi ro'yxatdan yo'qoladi
                AND NOT (g.demo_of IS NOT NULL AND EXISTS(SELECT 1 FROM cls_members r WHERE r.group_id=g.demo_of AND r.user_id=$1 AND r.status IN ('active','pending')))
              ORDER BY m.joined_at DESC`,
        role ? [uid, role === "admin"] : [uid],
      )
    ).rows;
    return { teacher: !!role, role, groups };
  }));
  app.get(P + "/groups/:id/home", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const { group, teacher } = await membership(id, uid);
    const states = await lessonStates(id, uid, teacher);
    const now = Date.now();
    const todo = teacher
      ? []
      : states
          .filter((s) => s.unlocked && ((s.has_quiz && !s.passed && s.attempts < (s.max_attempts ?? 1)) || s.task_count > 0))
          .slice(0, 5)
          .map((s) => ({ lessonId: s.id, title: s.title, kind: s.kind, hasQuiz: s.has_quiz, dueAt: s.due_at, overdue: !!s.due_at && new Date(s.due_at).getTime() < now }));
    const nextLesson = states.find((s) => !s.unlocked && s.opens_at);
    const demo = teacher ? null : await demoOf(id);
    const live = (
      await pool.query("SELECT id,title,starts_at,duration_minutes,status FROM cls_live_sessions WHERE group_id=$1 AND starts_at+make_interval(mins=>duration_minutes) > now() AND status<>'cancelled' ORDER BY starts_at LIMIT 1", [demo ? demo.source : id])
    ).rows[0] || null;
    const announcements = (await pool.query("SELECT id,body,pinned,created_at FROM cls_announcements WHERE group_id=$1 ORDER BY pinned DESC, created_at DESC LIMIT 3", [id])).rows;
    const pendingReview = teacher
      ? (await pool.query("SELECT count(*)::int AS n FROM cls_submissions WHERE group_id=$1 AND status='submitted'", [id])).rows[0].n
      : 0;
    return {
      group: { id: group.id, name: group.name, allowPeerDm: group.allow_peer_dm, audience: group.audience, discipline: !!group.discipline, task_hours: group.task_hours || 48, videoCourse: !!group.video_of },
      teacher,
      todo,
      live,
      nextLesson: nextLesson ? { id: nextLesson.id, title: nextLesson.title, opensAt: nextLesson.opens_at } : null,
      progress: { done: states.filter((s) => s.unlocked && s.passed).length, total: states.length },
      announcements,
      pendingReview,
      billing: teacher || demo ? null : await (await import("./classroom-billing")).billingInfo(id, uid),
      // Sinov havolasi orqali kirgan mehmon: qo'shilish ma'lumotlari (narx, qolgan darslar, taklif havolasi).
      demo: demo ? { ...(await (await import("./classroom-demo")).demoOffer(demo.source)), ...(await (await import("./classroom-join")).myJoinRequest(demo.source, uid)), memberOf: await (await import("./classroom-demo")).memberGroups(uid, demo.source) } : null,
    };
  }));
  app.get(P + "/groups/:id/lessons", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const { teacher } = await membership(id, uid);
    return {
      teacher,
      lessons: (await lessonStates(id, uid, teacher)).map((s) => ({
        id: s.id, position: s.position, kind: s.kind, title: s.title, unlocked: s.unlocked, reason: s.reason, opensAt: s.opens_at, dueAt: s.due_at,
        hasQuiz: s.has_quiz, passPercent: s.pass_percent, best: s.best, passed: s.passed, attempts: s.attempts, maxAttempts: s.max_attempts, tasks: s.task_count,
      })),
    };
  }));
  app.get(P + "/groups/:id/lessons/:lessonId", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), lessonId = uuid.parse(req.params.lessonId), uid = userOf(req);
    const { teacher, group } = await membership(id, uid);
    const state = (await lessonStates(id, uid, teacher)).find((s) => s.id === lessonId) || fail(404, "Dars topilmadi");
    if (!state.unlocked) fail(403, state.reason === "previous" ? "Avval oldingi dars testini topshiring" : "Bu dars hali ochilmagan");
    const l = (await pool.query("SELECT id,title,kind,body,video_url,pass_percent,source_key FROM cls_lessons WHERE id=$1", [lessonId])).rows[0];
    const q = (await pool.query("SELECT COALESCE((SELECT sum(d.value::int) FROM jsonb_each_text(draw) d), jsonb_array_length(questions))::int AS n,time_limit_minutes,max_attempts,exam FROM cls_quizzes WHERE lesson_id=$1", [lessonId])).rows[0];
    if (q?.exam) await finalizeExpiredExams(id);
    const tasks = (
      await pool.query(
        `SELECT t.id,t.kind,t.title,t.text_ar,t.max_seconds,t.max_score,t.proctor,t.pass_percent,t.shadow,t.prompt_ar,t.prompt_uz,t.text_uz,t.video,t.mode,t.min_seconds,t.pool,t.prep_seconds,
                (SELECT row_to_json(s) FROM (SELECT id,status,score,ai_percent,final_percent,comment,created_at,auto,flagged FROM cls_submissions s WHERE s.task_id=t.id AND s.group_id=$2 AND s.user_id=$3 AND s.status IN ('graded','submitted','returned') ORDER BY (s.status='graded') DESC, (s.status='submitted') DESC, s.created_at DESC LIMIT 1) s) AS submission,
                (SELECT count(*)::int FROM cls_submissions s WHERE s.task_id=t.id AND s.group_id=$2 AND s.user_id=$3 AND s.status<>'rejected') AS attempts
           FROM cls_tasks t WHERE t.lesson_id=$1 ORDER BY t.created_at`,
        [lessonId, id, uid],
      )
    ).rows;
    const second = !!q?.exam && isSecondMidterm(l.source_key);
    const practiceOpen = second && reviewOpen(state.due_at);
    const attempt = q?.exam ? await examAttemptState(id, lessonId, uid, practiceOpen) : null;
    const chainMod = await import("./classroom-chain");
    tasks.sort(chainMod.taskOrder);
    const chain = await chainMod.lessonChain(id, lessonId, uid, await chainMod.chainBypass(id, uid, teacher));
    const oral = tasks.some((t: any) => t.pool) && !teacher ? await oralState(id, lessonId, uid, tasks, state.due_at, chain) : null;
    const points = second && attempt?.status === "done" && attempt.max
      ? midtermPoints(attempt.score, attempt.max, oral?.submission?.status === "graded" ? oral.submission.score : null) : {};
    return {
      // Topshiriqlar zanjiri: har qadam ochiqmi, bajarilganmi, nechta hisobli urinish ishlatilgan.
      chain: Object.fromEntries(chain.map((c) => [c.key, { open: c.open, done: c.done, passed: c.passed, exhausted: c.exhausted, counted: c.counted, max: c.max, best: c.best, pass: c.pass, title: c.title }])),
      chainOrder: chain.map((c) => c.key),
      parts: await (await import("./classroom-a1")).partsFor(lessonId, id, uid), // aylanma importdan qochish
      lesson: { ...l, body: !second && l.kind==="midterm" && /^(a1|b1)-n[12]$/.test(l.source_key) ? "Nazorat savollari o‘tilgan besh darsdan tanlanadi. Faqat birinchi urinish baholanadi. Keyin cheksiz mashq qilish mumkin." : l.body, dueAt: state.due_at },
      quiz: q
        ? {
            questions: paperSize(q.n,l.source_key), timeLimitMinutes: q.time_limit_minutes, maxAttempts: 1, attempts: state.attempts, best: state.best, passed: state.passed,
            ...(q.exam ? { exam: true, opensAt: state.opens_at, closesAt: state.due_at, ...attempt, ...(second ? { secondMidterm: true, practiceOpen, ...points } : {}) } : {}),
          }
        : null,
      // Oraliq nazorat og'zaki savoli: bir nechta savoldan bittasi tasodifiy; savol faqat «Boshlash» bosilganda ko'rinadi.
      ...(oral ? { oral } : {}),
      // strict=false: kamera faqat ogohlantiradi, yozuv qayta yozdirilmaydi.
      // O'quvchiga baho faqat o'qituvchi tasdiqlagach ko'rinadi; avtomatik taklif va uning tafsilotlari ko'rsatilmaydi.
      tasks: tasks.filter((t: any) => teacher || !t.pool).map((t: any) => ({
        ...t,
        strict: !!group.camera_strict,
        submission:
          !t.submission || teacher || t.submission.status === "graded"
            ? t.submission && !teacher ? { ...t.submission, ai_percent: null, auto: false, flagged: false } : t.submission
            : { id: t.submission.id, status: t.submission.status, created_at: t.submission.created_at, comment: t.submission.status === "returned" ? t.submission.comment : null, score: null, final_percent: null, ai_percent: null, auto: false, flagged: false },
      })),
    };
  }));
  app.post(P + "/groups/:id/lessons/:lessonId/attempts", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), lessonId = uuid.parse(req.params.lessonId), uid = userOf(req);
    const { teacher } = await membership(id, uid);
    const state = (await lessonStates(id, uid, teacher)).find((s) => s.id === lessonId) || fail(404, "Dars topilmadi");
    if (!state.unlocked) fail(403, "Bu dars hali ochilmagan");
    if (!teacher && !(await isTestUser(uid))) {
      const gate = await mainGate(id, lessonId, uid);
      if (!gate.ok) fail(403, gate.reason === "live" ? "Asosiy topshiriq jonli darsdan keyin ochiladi" : gate.reason === "video" ? "Avval video darsni oxirigacha ko‘ring" : gate.reason === "absent" ? "Avval dars yozuvini oxirigacha ko‘ring" : `Avval dars yozuvini ko‘ring yoki tezkor testdan ${QUICK_PASS}% oling`);
    }
    const quiz = (await pool.query("SELECT * FROM cls_quizzes WHERE lesson_id=$1", [lessonId])).rows[0] || fail(404, "Bu darsda test yo‘q");
    const chain = await import("./classroom-chain");
    const blocked = await chain.chainGate(id, lessonId, uid, "main", teacher);
    if (blocked) fail(403, blocked);
    const test = await isTestUser(uid);
    const {row:a, questions, layout, counted} = await startPaper("main",id,lessonId,uid,quiz.questions,(practice,seen,bank,source) => {
      if (practice && quiz.exam && isSecondMidterm(source)) requireReviewOpen(state.due_at);
      if (!practice && quiz.exam && !teacher && !test && state.due_at && Date.now() > new Date(state.due_at).getTime()) fail(403, "Nazorat vaqti tugagan");
      const questions = choosePaper(bank,quiz.draw,seen,source);
      return {questions, layout: makeLayout(questions)};
    });
    if (a.practice && quiz.exam && isSecondMidterm(state.source_key)) requireReviewOpen(state.due_at);
    const exam = !!quiz.exam && !a.practice;
    if (exam && !teacher && !test && Date.now() > examEnds(quiz, a.started_at, state.due_at) + EXAM_GRACE) {
      await finalizeExam(a.id);
      fail(409, "Nazorat vaqti tugagan. Natijani dars sahifasida ko‘ring.");
    }
    return { attemptId:a.id, questions:present(questions,layout), draft:a.draft, practice:a.practice,
      timeLimitMinutes: a.practice ? null : quiz.time_limit_minutes, startedAt:a.started_at,
      attemptsMax:1, counted, bestPassed:state.passed, exam, ...(exam ? examInfo(quiz,a,state.due_at) : {}) };
  }));
  // Oraliq nazorat og'zaki savoli: «Boshlash» — tizim savolni tasodifiy tanlaydi (bir marta, keyin o'zgarmaydi).
  // Urinish bitta; internet uzilib yoki sahifa yopilib yozuv yuborilmay qolsa — yana 1 marta qayta boshlash mumkin (o'sha savol).
  app.post(P + "/groups/:id/lessons/:lessonId/oral/start", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), lessonId = uuid.parse(req.params.lessonId), uid = userOf(req);
    const { teacher, group } = await membership(id, uid);
    const state = (await lessonStates(id, uid, teacher)).find((s) => s.id === lessonId) || fail(404, "Dars topilmadi");
    if (!state.unlocked) fail(403, "Bu nazorat hali ochilmagan");
    const test = teacher || (await isTestUser(uid));
    const pooled = (await pool.query("SELECT * FROM cls_tasks WHERE lesson_id=$1 AND pool ORDER BY created_at", [lessonId])).rows;
    if (!pooled.length) fail(404, "Og‘zaki savol yo‘q");
    const openAll = await isOpenLesson(id, lessonId); // ochiq oy: qayta boshlash cheklanmaydi
    if (!test) {
      if (state.due_at && Date.now() > new Date(state.due_at).getTime()) fail(403, "Nazorat vaqti tugagan");
      const chainMod = await import("./classroom-chain");
      const step = (await chainMod.lessonChain(id, lessonId, uid)).find((c: any) => c.pool);
      if (step && !step.open) fail(403, "Avval testni topshiring");
      const sent = (await pool.query("SELECT 1 FROM cls_submissions WHERE group_id=$1 AND user_id=$2 AND task_id = ANY($3::uuid[]) AND status IN ('submitted','graded')", [id, uid, pooled.map((t: any) => t.id)])).rowCount;
      if (sent) fail(409, "Og‘zaki javobingiz yuborilgan");
    }
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      let pick = (await c.query("SELECT * FROM cls_task_picks WHERE lesson_id=$1 AND group_id=$2 AND user_id=$3 FOR UPDATE", [lessonId, id, uid])).rows[0];
      if (!pick)
        pick = (await c.query(
          "INSERT INTO cls_task_picks(lesson_id,group_id,user_id,task_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *",
          [lessonId, id, uid, pooled[randomInt(pooled.length)].id],
        )).rows[0] || (await c.query("SELECT * FROM cls_task_picks WHERE lesson_id=$1 AND group_id=$2 AND user_id=$3 FOR UPDATE", [lessonId, id, uid])).rows[0];
      if (!test && !openAll && pick.starts >= MAX_ORAL_STARTS) fail(403, "Urinishlar tugadi. Muammo bo‘lgan bo‘lsa, o‘qituvchingizga yozing — u qayta ruxsat beradi");
      pick = (await c.query("UPDATE cls_task_picks SET starts=starts+1, started_at=now() WHERE lesson_id=$1 AND group_id=$2 AND user_id=$3 RETURNING *", [lessonId, id, uid])).rows[0];
      await c.query("COMMIT");
      const t = pooled.find((x: any) => x.id === pick.task_id) || fail(404, "Savol topilmadi");
      return { task: oralTask(t, !!group.camera_strict), starts: pick.starts, maxStarts: openAll ? pick.starts + MAX_ORAL_STARTS : MAX_ORAL_STARTS };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }));
  // O'qituvchi: o'quvchiga og'zaki savolni qayta boshlashga ruxsat (savol o'sha — o'zgarmaydi).
  app.post(P + "/admin/groups/:id/lessons/:lessonId/oral-reset", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id), lessonId = uuid.parse(req.params.lessonId);
    await needGroup(id, userOf(req));
    const userId = z.object({ userId: z.string().min(1).max(64) }).parse(req.body).userId;
    await pool.query("UPDATE cls_task_picks SET starts=0 WHERE lesson_id=$1 AND group_id=$2 AND user_id=$3", [lessonId, id, userId]);
    return { ok: true };
  }));
  // O'qituvchi: oraliq nazorat natijalari (guruh bo'yicha) — test bali va og'zaki savol holati.
  app.get(P + "/admin/groups/:id/midterms", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const { group: g } = await needGroup(id, userOf(req), "view");
    await finalizeExpiredExams(id);
    const lessons = (await pool.query(
      `SELECT l.id,l.title,l.position,l.source_key,q.time_limit_minutes,COALESCE((SELECT sum(d.value::int) FROM jsonb_each_text(q.draw) d), jsonb_array_length(q.questions))::int AS questions,
              gl.opens_at, gl.due_at
         FROM cls_lessons l JOIN cls_quizzes q ON q.lesson_id=l.id AND q.exam
         LEFT JOIN cls_group_lessons gl ON gl.group_id=COALESCE($2::uuid,$1::uuid) AND gl.lesson_id=l.id
        WHERE l.course_id=$3 ORDER BY l.position`,
      [id, g.video_of || null, g.course_id],
    )).rows;
    const out: any[] = [];
    for (const l of lessons) {
      const rows = (await pool.query(
        `SELECT m.user_id, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name,
                a.score, a.max_score, a.percent, a.started_at, a.submitted_at,
                pk.starts, t.title AS oral_title, t.prompt_ar AS oral_q, s.id AS sub_id, s.status AS sub_status, s.score AS sub_score, t.max_score AS oral_max
           FROM cls_members m JOIN users u ON u.id=m.user_id
           LEFT JOIN LATERAL (SELECT * FROM cls_attempts a WHERE a.group_id=$1 AND a.lesson_id=$2 AND a.user_id=m.user_id AND NOT a.practice ORDER BY a.submitted_at NULLS LAST, a.started_at LIMIT 1) a ON true
           LEFT JOIN cls_task_picks pk ON pk.lesson_id=$2 AND pk.group_id=$1 AND pk.user_id=m.user_id
           LEFT JOIN cls_tasks t ON t.id=pk.task_id
           LEFT JOIN LATERAL (SELECT * FROM cls_submissions s WHERE s.task_id=pk.task_id AND s.group_id=$1 AND s.user_id=m.user_id AND s.status IN ('submitted','graded','returned')
                               ORDER BY (s.status='graded') DESC, s.created_at DESC LIMIT 1) s ON true
          WHERE m.group_id=$1 AND m.status='active' AND NOT u.is_test
          ORDER BY a.percent DESC NULLS LAST, name`,
        [id, l.id],
      )).rows;
      const second = isSecondMidterm(l.source_key);
      const students = second ? rows.map((x: any) => x.submitted_at && x.max_score
        ? { ...x, ...midtermPoints(x.score, x.max_score, x.sub_status === "graded" ? x.sub_score : null) } : x)
        .sort((a: any, b: any) => (b.finalPoints ?? -1) - (a.finalPoints ?? -1)) : rows;
      out.push({ ...l, questions:paperSize(l.questions,l.source_key), ...(second ? { secondMidterm: true } : {}), students });
    }
    return { midterms: out };
  }));
  // Imtihon davomida javoblar serverga ham yoziladi (internet uzilsa — vaqt tugagach shu javoblar hisoblanadi).
  app.post(P + "/attempts/:id/progress", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const answers = answersSchema.parse(req.body).answers;
    const a = (await pool.query(
      `SELECT a.id,a.started_at,q.time_limit_minutes,q.exam,a.practice,gl.due_at FROM cls_attempts a JOIN cls_quizzes q ON q.lesson_id=a.lesson_id
         JOIN cls_groups g ON g.id=a.group_id LEFT JOIN cls_group_lessons gl ON gl.group_id=COALESCE(g.video_of,g.id) AND gl.lesson_id=a.lesson_id
        WHERE a.id=$1 AND a.user_id=$2 AND a.submitted_at IS NULL`,
      [id, uid],
    )).rows[0];
    if (!a) return { saved: false };
    if ((a.exam || a.time_limit_minutes) && !a.practice && Date.now() > examEnds(a, a.started_at, a.exam ? a.due_at : null) + 15_000) return { saved: false, closed: true };
    await pool.query("UPDATE cls_attempts SET draft=$2 WHERE id=$1 AND submitted_at IS NULL", [id, JSON.stringify(answers)]);
    return { saved: true };
  }));
  app.post(P + "/attempts/:id/submit", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const answers = answersSchema.parse(req.body).answers;

    // Muddat ekrandagi bilan bir xil hisoblanadi (ulanish olinishidan oldin — pool band bo'lmasin).
    const pre = (await pool.query("SELECT group_id, lesson_id FROM cls_attempts WHERE id=$1 AND user_id=$2", [id, uid])).rows[0];
    const dueMs = pre ? await mainDueFor(pre.group_id, pre.lesson_id, uid) : null;
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const a = (await c.query("SELECT a.*, g.late_penalty, gl.due_at, l.source_key FROM cls_attempts a JOIN cls_lessons l ON l.id=a.lesson_id JOIN cls_groups g ON g.id=a.group_id LEFT JOIN cls_group_lessons gl ON gl.group_id=COALESCE(g.video_of,g.id) AND gl.lesson_id=a.lesson_id WHERE a.id=$1 AND a.user_id=$2 FOR UPDATE OF a", [id, uid])).rows[0] || fail(404, "Urinish topilmadi");
      if (a.submitted_at) fail(409, "Bu urinish allaqachon yuborilgan");
      const quiz = (await c.query("SELECT COALESCE(b.questions,q.questions) AS questions,q.exam,q.time_limit_minutes FROM cls_quizzes q LEFT JOIN cls_previous_banks b ON b.lesson_id=q.lesson_id AND b.kind='main' WHERE q.lesson_id=$1", [a.lesson_id])).rows[0] || fail(404, "Test topilmadi");
      // Imtihon: vaqt tugagandan keyin kelgan javoblar emas — vaqt ichida serverga yozilgan javoblar hisoblanadi.
      let given: (number | number[] | null)[] = answers;
      if ((quiz.exam || quiz.time_limit_minutes) && !a.practice) {
        const due = (await c.query("SELECT gl.due_at FROM cls_groups g LEFT JOIN cls_group_lessons gl ON gl.group_id=COALESCE(g.video_of,g.id) AND gl.lesson_id=$2 WHERE g.id=$1", [a.group_id, a.lesson_id])).rows[0]?.due_at;
        if (Date.now() > examEnds(quiz, a.started_at, quiz.exam ? due : null) + EXAM_GRACE) given = Array.isArray(a.draft) ? a.draft : [];
      }
      const g = grade(a.question_snapshot ?? quiz.questions, a.layout, a.layout.map((_: unknown, i: number) => given[i] ?? null));
      const percent = Math.round((g.score / Math.max(1, g.max)) * 100);
      const late = dueMs != null && dueMs < Date.now();
      // Kechikkan ish uchun ball KAMAYTIRILMAYDI: natija haqiqiy foiz. Jarima — faqat jarima ballari (muddatda topshirilmasa).
      const effective = percent;
      const pass = (await c.query("SELECT pass_percent FROM cls_lessons WHERE id=$1", [a.lesson_id])).rows[0].pass_percent;
      if (a.practice) {
        if (quiz.exam && isSecondMidterm(a.source_key)) requireReviewOpen(a.due_at);
        // Mashq: natija ko'rsatiladi, lekin hisobga olinmaydi (percent bo'sh — eng yaxshi natija va reytingga kirmaydi).
        await c.query("UPDATE cls_attempts SET answers=$2,score=$3,practice_percent=$4,late=false,submitted_at=now() WHERE id=$1", [id, JSON.stringify(answers), g.score, percent]);
        await c.query("COMMIT");
        return { score: g.score, max: g.max, percent, effectivePercent: percent, late: false, passed: percent >= pass, passPercent: pass, review: g.review, practice: true, nextOpen: true };
      }
      const chain = await import("./classroom-chain");
      const prev = (await c.query("SELECT count(*)::int AS n, max(effective_percent)::int AS best FROM cls_attempts WHERE group_id=$1 AND lesson_id=$2 AND user_id=$3 AND submitted_at IS NOT NULL AND NOT practice", [a.group_id, a.lesson_id, uid])).rows[0];
      const qmax = chain.COUNTED;
      await c.query("UPDATE cls_attempts SET answers=$2,score=$3,percent=$4,effective_percent=$5,late=$6,submitted_at=now() WHERE id=$1", [id, JSON.stringify(given), g.score, percent, effective, late]);
      await c.query("COMMIT");
      // Oraliq nazorat: natija e'lon qilinadi (o'tish bali, jarima va urinishlar yo'q).
      if (quiz.exam) return { ...(isSecondMidterm(a.source_key) ? { secondMidterm: true, ...midtermPoints(g.score, g.max) } : {}), score: g.score, max: g.max, percent, effectivePercent: percent, late: false, passed: true, passPercent: 0, review: null, exam: true, nextOpen: true, counted: prev.n + 1, attemptsMax: 1 };
      // Hisobli urinishlarda to'g'ri javoblar ko'rsatilmaydi — faqat ball.
      const best = Math.max(prev.best ?? -1, effective);
      const info = chain.attemptInfo(prev.n + 1, best, pass, qmax, chain.stepState(prev.n, prev.best, pass, qmax).done);
      return { score: g.score, max: g.max, percent, effectivePercent: effective, late, passed: effective >= pass, passPercent: pass, review: null, overtime:given!==answers, revise: reviewTopics(g.review), ...info };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }));
  app.get(P + "/groups/:id/results", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const { group, teacher } = await membership(id, uid);
    // Sinov nusxasida boshqa mehmonlar ko'rinmaydi — faqat o'z natijasi.
    const board = await leaderboard(id, group.demo_of ? uid : undefined);
    const keys = await courseSections(id);
    const mine = board.find((r: any) => r.user_id === uid) || null;
    // O'quvchiga guruhdagi o'quvchilar soni ko'rsatilmaydi: faqat top 10 va o'z o'rni (umumiy son yo'q).
    const all = teacher;
    const row = (r: any, points: number, rank: number) => ({ rank, userId: r.user_id, name: r.name, points, done: r.done, penalties: r.penalties, me: r.user_id === uid });
    // Har bo'lim bo'yicha alohida reyting (o'z o'rni doim ko'rinadi, ro'yxat top 10 yoki hammasi — guruh sozlamasiga ko'ra).
    const sectionBoards = keys.map((k) => {
      const label = SECTIONS.find((x) => x.key === k)!.label;
      const list = [...board].sort((a: any, b: any) => a.sections[k].rank - b.sections[k].rank || a.name.localeCompare(b.name));
      return { key: k, label, leaderboard: (all ? list : list.slice(0, 10)).map((r: any) => row(r, r.sections[k].points, r.sections[k].rank)) };
    });
    const me = mine
      ? { rank: mine.rank, points: mine.points, done: mine.done, penalties: mine.penalties, sections: keys.map((k) => ({ key: k, label: SECTIONS.find((x) => x.key === k)!.label, ...mine.sections[k] })) }
      : null;
    const visible = all ? board : board.slice(0, 10);
    const lessons = (await lessonStates(id, uid, teacher)).filter((s) => s.has_quiz).map((s) => ({ id: s.id, title: s.title, kind: s.kind, best: s.best, passed: s.passed, attempts: s.attempts }));
    const tasks = (
      await pool.query(
        `SELECT DISTINCT ON (s.task_id) t.title, s.score, t.max_score, s.status, s.comment, s.ai_percent, s.created_at FROM cls_submissions s JOIN cls_tasks t ON t.id=s.task_id
          WHERE s.group_id=$1 AND s.user_id=$2 AND s.status IN ('graded','submitted')
          ORDER BY s.task_id, (s.status='graded') DESC, s.score DESC NULLS LAST, s.created_at DESC LIMIT 50`,
        [id, uid],
      )
    ).rows;
    return {
      me,
      total: teacher ? board.length : null,
      leaderboard: visible.map((r: any) => row(r, r.points, r.rank)),
      sections: sectionBoards,
      lessons,
      tasks,
    };
  }));
}

/* ------------------------------------------------------------------ */
/* Bildirishnomalar: keyingi bosqichda push qo'shiladi; hozir Telegram  */
/* ------------------------------------------------------------------ */
export type ClassNotice = { title: string; body: string; path: string; ref?: string; urgent?: boolean; tag?: string; /** Push yetib borsa ham Telegram'ga ham yuborish (muhim e'lon, eslatma). */ loud?: boolean; /** Shaxsiy xabar: Telegram'da «Reply» bilan javob berish uchun. */ dm?: { from: string } };
let notifier: (userIds: string[], groupId: string, notice: ClassNotice) => Promise<void> = async () => undefined;
export function setClassNotifier(fn: typeof notifier) {
  notifier = fn;
}
export async function notifyGroup(groupId: string, notice: ClassNotice, exceptUserId?: string) {
  try {
    if (await demoOf(groupId)) return; // sinov nusxasida bildirishnoma yo'q
    const ids = (await pool.query("SELECT user_id FROM cls_members WHERE group_id=$1 AND status='active'", [groupId])).rows
      .map((r: any) => r.user_id)
      .filter((u: string) => u !== exceptUserId);
    if (ids.length) await notifier(ids, groupId, notice);
  } catch {
    console.error("Class notification failed");
  }
}
export async function notifyUsers(userIds: string[], groupId: string, notice: ClassNotice) {
  try {
    if (await demoOf(groupId)) return; // sinov nusxasida bildirishnoma yo'q
    if (userIds.length) await notifier(userIds, groupId, notice);
  } catch {
    console.error("Class notification failed");
  }
}

/** O'qituvchi shu dars testlarini mashq uchun qayta ochganmi (muddat hali tugamagan). */
export async function practiceOpen(groupId: string, lessonId: string) {
  return !!(await pool.query("SELECT 1 FROM cls_practice_grants WHERE group_id=$1 AND lesson_id=$2 AND until > now()", [groupId, lessonId])).rowCount;
}
