// O'qituvchining o'z sinfi: o'quvchilarni havola orqali qo'shadi, tayyor yoki AI bilan tuzilgan testni
// online o'tkazadi (bir martalik kod, vaqt chegarasi), natijalarni ko'radi. Tarif chegaralari shu yerda.
// Hozir faqat Bepul tarif ishlaydi; Standart — o'qituvchilar guruhida tasdiqlangan to'lov muddati ichida.
import type { Express, Request } from "express";
import { randomBytes } from "node:crypto";
import OpenAI from "openai";
import { z } from "zod";
import { pool } from "./db";
import { requireAuth } from "./auth";
import { ClassError, route } from "./classroom";

import { textModel, useTextModel } from "./ai-model";
const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
const userOf = (req: Request) => String(req.session.userId);
const uuid = z.string().uuid();

export type Tier = "free" | "standart" | "pro" | "vip";
/** Tariflar jadvali bilan bir xil: guruh, o'quvchi (jami), oyiga online test, oyiga AI test, natijalar tarixi. */
export const LIMITS: Record<Tier, { classes: number; students: number; sessions: number; ai: number; history: boolean }> = {
  free: { classes: 1, students: 10, sessions: 3, ai: 1, history: false },
  standart: { classes: 5, students: 50, sessions: 10, ai: 5, history: true },
  pro: { classes: 10, students: 100, sessions: 20, ai: 10, history: true },
  vip: { classes: 20, students: 200, sessions: Number.MAX_SAFE_INTEGER, ai: 20, history: true },
};
const UPGRADE = "Bu chegara Bepul tarifda. Ko‘proq imkoniyat — Standart tarifda (tez kunda).";

/** O'qituvchi: admin yoki o'qituvchilar guruhining faol a'zosi. Tarif: tasdiqlangan to'lov muddati ichida — Standart. */
async function teacher(uid: string) {
  const r = (
    await pool.query(
      `SELECT u.role, u.full_name,
              (SELECT max(m.paid_until) FROM cls_members m JOIN cls_groups g ON g.id=m.group_id AND g.audience='teachers' AND NOT g.archived
                WHERE m.user_id=u.id AND m.status='active') AS paid_until,
              EXISTS(SELECT 1 FROM cls_members m JOIN cls_groups g ON g.id=m.group_id AND g.audience='teachers' AND NOT g.archived
                WHERE m.user_id=u.id AND m.status='active') AS member
         FROM users u WHERE u.id=$1 AND u.is_active`,
      [uid],
    )
  ).rows[0];
  if (!r || (r.role !== "admin" && !r.member)) fail(403, "Bu bo‘lim o‘qituvchilar uchun. Avval o‘qituvchilar guruhiga qo‘shiling.");
  const tier: Tier = r.paid_until && new Date(r.paid_until).getTime() > Date.now() ? "standart" : "free";
  return { tier, limits: LIMITS[tier], name: r.full_name as string };
}

const monthStart = () => {
  // Toshkent vaqti bo'yicha oy boshi.
  const now = new Date(Date.now() + 5 * 3600_000);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 5 * 3600_000);
};
async function usage(uid: string) {
  const r = (
    await pool.query(
      `SELECT (SELECT count(*)::int FROM tc_classes WHERE teacher_id=$1 AND NOT archived) AS classes,
              (SELECT count(*)::int FROM tc_members m JOIN tc_classes c ON c.id=m.class_id WHERE c.teacher_id=$1 AND NOT c.archived AND m.removed_at IS NULL) AS students,
              (SELECT count(*)::int FROM tc_sessions WHERE teacher_id=$1 AND opened_at>=$2) AS sessions,
              (SELECT count(*)::int FROM tc_tests WHERE teacher_id=$1 AND source='ai' AND created_at>=$2) AS ai`,
      [uid, monthStart()],
    )
  ).rows[0];
  return r as { classes: number; students: number; sessions: number; ai: number };
}

const code = (n = 8) => {
  const A = "abcdefghjkmnpqrstuvwxyz23456789";
  return [...randomBytes(n)].map((b) => A[b % A.length]).join("");
};

/** Savol: matn yoki arabcha gap, variantlar, to'g'ri javob, ixtiyoriy matn (o'qish) va audio. */
const question = z.object({
  text: z.string().max(600).default(""),
  ar: z.string().max(1200).default(""),
  passage: z.string().max(3000).optional(),
  audio: z.string().regex(/^\/a[012]-audio\/(?:0[1-9]|1\d|20|o[1-4]|y)\.mp3$/).optional(),
  sec: z.string().max(200).optional(),
  opts: z.array(z.string().min(1).max(300)).min(2).max(8),
  c: z.number().int().min(0),
});
type Q = z.infer<typeof question>;
const cleanQs = (qs: Q[]) => qs.filter((q) => q.c < q.opts.length && (q.text || q.ar));

async function ownClass(id: string, uid: string) {
  const c = (await pool.query("SELECT * FROM tc_classes WHERE id=$1 AND teacher_id=$2 AND NOT archived", [id, uid])).rows[0];
  return c || fail(404, "Sinf topilmadi");
}

let openai: OpenAI | undefined;
function ai() {
  const key = process.env.OPENAI_API_KEY || process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  if (!key) return null;
  openai ||= useTextModel(new OpenAI({ apiKey: key, ...(process.env.OPENAI_API_KEY ? {} : { baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL }) }));
  return openai;
}

export function registerTeacherClasses(app: Express) {
  const P = "/api/platform/tclass";

  /* ---------------- O'qituvchi ---------------- */
  app.get(P + "/me", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const t = await teacher(uid);
    const classes = (
      await pool.query(
        `SELECT c.id, c.name, c.invite_code, c.created_at,
                (SELECT count(*)::int FROM tc_members m WHERE m.class_id=c.id AND m.removed_at IS NULL) AS members
           FROM tc_classes c WHERE c.teacher_id=$1 AND NOT c.archived ORDER BY c.created_at`,
        [uid],
      )
    ).rows;
    return { tier: t.tier, aiOpen: process.env.TEACHER_AI_TESTS === "on", limits: { ...t.limits, sessions: Math.min(t.limits.sessions, 9999) }, usage: await usage(uid), classes };
  }));

  app.post(P + "/classes", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const t = await teacher(uid);
    const b = z.object({ name: z.string().trim().min(2, "Sinf nomini yozing").max(80) }).parse(req.body);
    if ((await usage(uid)).classes >= t.limits.classes) fail(402, `Sinflar soni chegarasi: ${t.limits.classes} ta. ${UPGRADE}`);
    const c = (await pool.query("INSERT INTO tc_classes(teacher_id,name,invite_code) VALUES($1,$2,$3) RETURNING id,name,invite_code,created_at", [uid, b.name, code(10)])).rows[0];
    return { class: { ...c, members: 0 } };
  }));

  app.patch(P + "/classes/:id", requireAuth, route(async (req) => {
    const uid = userOf(req);
    await teacher(uid);
    const id = uuid.parse(req.params.id);
    await ownClass(id, uid);
    const b = z.object({ name: z.string().trim().min(2).max(80).optional(), resetInvite: z.boolean().optional() }).parse(req.body);
    const c = (
      await pool.query(
        "UPDATE tc_classes SET name=COALESCE($2,name), invite_code=CASE WHEN $3 THEN $4 ELSE invite_code END WHERE id=$1 RETURNING id,name,invite_code",
        [id, b.name ?? null, !!b.resetInvite, code(10)],
      )
    ).rows[0];
    return { class: c };
  }));

  app.get(P + "/classes/:id", requireAuth, route(async (req) => {
    const uid = userOf(req);
    await teacher(uid);
    const id = uuid.parse(req.params.id);
    const c = await ownClass(id, uid);
    const members = (
      await pool.query(
        `SELECT m.user_id AS "userId", COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, u.phone, m.joined_at AS "joinedAt",
                (SELECT count(*)::int FROM tc_answers a JOIN tc_sessions s ON s.id=a.session_id WHERE s.class_id=m.class_id AND a.user_id=m.user_id AND a.submitted_at IS NOT NULL) AS done
           FROM tc_members m JOIN users u ON u.id=m.user_id WHERE m.class_id=$1 AND m.removed_at IS NULL ORDER BY m.joined_at`,
        [id],
      )
    ).rows;
    return { class: { id: c.id, name: c.name, invite_code: c.invite_code }, members };
  }));

  app.delete(P + "/classes/:id/members/:userId", requireAuth, route(async (req) => {
    const uid = userOf(req);
    await teacher(uid);
    const id = uuid.parse(req.params.id);
    await ownClass(id, uid);
    await pool.query("UPDATE tc_members SET removed_at=now() WHERE class_id=$1 AND user_id=$2 AND removed_at IS NULL", [id, String(req.params.userId)]);
    return { ok: true };
  }));

  /** Online test: savollar o'qituvchi tanlagan to'plamdan (sayt yuboradi) yoki o'zi tuzgan AI testidan. */
  app.post(P + "/sessions", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const t = await teacher(uid);
    const b = z
      .object({
        classId: uuid,
        title: z.string().trim().min(2).max(160),
        sourceRef: z.string().max(80).default(""),
        testId: uuid.optional(),
        questions: z.array(question).max(80).optional(),
        minutes: z.number().int().min(3).max(180).default(20),
      })
      .parse(req.body);
    await ownClass(b.classId, uid);
    let qs: Q[] = [];
    if (b.testId) {
      const tt = (await pool.query("SELECT questions FROM tc_tests WHERE id=$1 AND teacher_id=$2", [b.testId, uid])).rows[0];
      if (!tt) fail(404, "Test topilmadi");
      qs = z.array(question).parse(tt.questions);
    } else qs = b.questions || [];
    qs = cleanQs(qs);
    if (qs.length < 3) fail(400, "Testda kamida 3 ta savol bo‘lsin");
    if ((await usage(uid)).sessions >= t.limits.sessions) fail(402, `Bu oy uchun online testlar chegarasi: ${t.limits.sessions} ta. ${UPGRADE}`);
    await pool.query("UPDATE tc_sessions SET status='closed' WHERE class_id=$1 AND status='open'", [b.classId]);
    const s = (
      await pool.query(
        `INSERT INTO tc_sessions(class_id,teacher_id,title,source_ref,questions,minutes,code,closes_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,now()+make_interval(mins=>$6)) RETURNING id,title,code,minutes,opened_at,closes_at,status`,
        [b.classId, uid, b.title, b.testId ? "test:" + b.testId : b.sourceRef, JSON.stringify(qs), b.minutes, code(6)],
      )
    ).rows[0];
    return { session: { ...s, count: qs.length } };
  }));

  app.get(P + "/sessions", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const t = await teacher(uid);
    const rows = (
      await pool.query(
        `SELECT s.id, s.title, s.code, s.minutes, s.opened_at AS "openedAt", s.closes_at AS "closesAt",
                CASE WHEN s.status='open' AND s.closes_at>now() THEN 'open' ELSE 'closed' END AS status,
                c.name AS "className", jsonb_array_length(s.questions) AS count,
                (SELECT count(*)::int FROM tc_answers a WHERE a.session_id=s.id AND a.submitted_at IS NOT NULL) AS submitted,
                (SELECT round(avg(a.correct*100.0/NULLIF(a.total,0)))::int FROM tc_answers a WHERE a.session_id=s.id AND a.submitted_at IS NOT NULL) AS avg
           FROM tc_sessions s JOIN tc_classes c ON c.id=s.class_id WHERE s.teacher_id=$1 ORDER BY s.opened_at DESC LIMIT 100`,
        [uid],
      )
    ).rows;
    // Bepul: faqat oxirgi test natijasi ochiq; qolganlari ro'yxatda qulf bilan ko'rinadi.
    return { history: t.limits.history, sessions: rows.map((r, i) => ({ ...r, locked: !t.limits.history && i > 0 })) };
  }));

  app.get(P + "/sessions/:id", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const t = await teacher(uid);
    const id = uuid.parse(req.params.id);
    const s = (await pool.query("SELECT s.*, c.name AS class_name FROM tc_sessions s JOIN tc_classes c ON c.id=s.class_id WHERE s.id=$1 AND s.teacher_id=$2", [id, uid])).rows[0];
    if (!s) fail(404, "Test topilmadi");
    if (!t.limits.history) {
      const last = (await pool.query("SELECT id FROM tc_sessions WHERE teacher_id=$1 ORDER BY opened_at DESC LIMIT 1", [uid])).rows[0];
      if (last?.id !== id) fail(402, `Oldingi testlar natijalari — Standart tarifda. Bepul tarifda oxirgi test natijasi ko‘rinadi.`);
    }
    const qs = s.questions as Q[];
    const rows = (
      await pool.query(
        `SELECT m.user_id AS "userId", COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, a.correct, a.total, a.answers, a.started_at AS "startedAt", a.submitted_at AS "submittedAt"
           FROM tc_members m JOIN users u ON u.id=m.user_id LEFT JOIN tc_answers a ON a.session_id=$1 AND a.user_id=m.user_id
          WHERE m.class_id=$2 AND (m.removed_at IS NULL OR a.user_id IS NOT NULL) ORDER BY a.correct DESC NULLS LAST, name`,
        [id, s.class_id],
      )
    ).rows;
    // Har savol bo'yicha to'g'ri javob foizi — qaysi mavzu qiyin bo'lganini ko'rish uchun.
    const done = rows.filter((r) => r.submittedAt);
    const perQuestion = qs.map((q, i) => ({
      i,
      text: q.text || q.ar,
      correctPct: done.length ? Math.round((done.filter((r) => (r.answers || [])[i] === q.c).length * 100) / done.length) : null,
    }));
    const open = s.status === "open" && new Date(s.closes_at).getTime() > Date.now();
    return {
      session: { id: s.id, title: s.title, code: s.code, minutes: s.minutes, openedAt: s.opened_at, closesAt: s.closes_at, status: open ? "open" : "closed", className: s.class_name, count: qs.length },
      students: rows.map((r) => ({ userId: r.userId, name: r.name, state: r.submittedAt ? "done" : r.startedAt ? "working" : "waiting", correct: r.correct, total: r.total, pct: r.submittedAt && r.total ? Math.round((r.correct * 100) / r.total) : null })),
      perQuestion,
    };
  }));

  app.post(P + "/sessions/:id/close", requireAuth, route(async (req) => {
    const uid = userOf(req);
    await teacher(uid);
    const id = uuid.parse(req.params.id);
    const r = await pool.query("UPDATE tc_sessions SET status='closed', closes_at=LEAST(closes_at,now()) WHERE id=$1 AND teacher_id=$2", [id, uid]);
    if (!r.rowCount) fail(404, "Test topilmadi");
    return { ok: true };
  }));

  /* ---------------- AI bilan test tuzish ---------------- */
  app.get(P + "/tests", requireAuth, route(async (req) => {
    const uid = userOf(req);
    await teacher(uid);
    const rows = (await pool.query("SELECT id, title, source, questions, created_at AS \"createdAt\" FROM tc_tests WHERE teacher_id=$1 ORDER BY created_at DESC LIMIT 50", [uid])).rows;
    return { tests: rows };
  }));

  app.post(P + "/tests/ai", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const t = await teacher(uid);
    const b = z
      .object({
        topic: z.string().trim().min(3, "Mavzuni yozing").max(300),
        level: z.enum(["A0", "A1", "A2", "B1", "B2"]).default("A1"),
        words: z.string().trim().max(1500).default(""),
        count: z.number().int().min(5).max(15).default(10),
      })
      .parse(req.body);
    // AI bilan test tuzish vaqtincha yopiq (TEACHER_AI_TESTS=on bilan yoqiladi).
    if (process.env.TEACHER_AI_TESTS !== "on") fail(403, "AI bilan test tuzish tez kunda ochiladi");
    if ((await usage(uid)).ai >= t.limits.ai) fail(402, `Bu oy uchun AI test chegarasi: ${t.limits.ai} ta. ${UPGRADE}`);
    const client = ai() || fail(503, "AI hozir ishlamayapti. Keyinroq urinib ko‘ring.");
    const prompt = `Arab tili o'qituvchisi uchun ${b.level} darajasidagi o'quvchilarga ${b.count} ta test savoli tuz.
Mavzu: ${b.topic}
${b.words ? "Foydalaniladigan so'zlar/gaplar: " + b.words : ""}
Talablar: har savolda 3 ta variant, faqat bittasi to'g'ri; savollar xalqaro test tuzish qoidalariga mos, juda oson emas; chalg'ituvchi variantlar ishonarli.
Arabcha so'z va gaplarni to'liq harakatlari bilan yoz. Savol matni o'zbek tilida (lotin). Grammatik atamalarni yoki arabcha, yoki oddiy o'zbekcha yoz (lotin transliteratsiyasisiz).
Faqat JSON qaytar: {"title":"...","questions":[{"text":"savol (o'zbekcha)","ar":"arabcha gap yoki bo'sh","opts":["...","...","..."],"c":0}]}`;
    const r = await client.chat.completions.create(
      { model: textModel(process.env.OPENAI_ASK_MODEL), reasoning_effort: "medium", response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] },
      { timeout: 180_000 },
    );
    let parsed: any;
    try {
      parsed = JSON.parse(r.choices[0].message.content || "{}");
    } catch {
      fail(502, "AI javobini o‘qib bo‘lmadi. Qayta urinib ko‘ring.");
    }
    const qs = cleanQs(z.array(question).max(20).parse((parsed.questions || []).map((q: any) => ({ text: String(q.text || ""), ar: String(q.ar || ""), opts: (q.opts || []).map(String), c: Number(q.c) || 0 }))));
    if (qs.length < 3) fail(502, "AI yetarli savol tuza olmadi. Mavzuni aniqroq yozib qayta urinib ko‘ring.");
    const title = String(parsed.title || b.topic).slice(0, 160);
    const row = (await pool.query("INSERT INTO tc_tests(teacher_id,title,source,questions) VALUES($1,$2,'ai',$3) RETURNING id,title,source,created_at AS \"createdAt\"", [uid, title, JSON.stringify(qs)])).rows[0];
    return { test: { ...row, questions: qs } };
  }));

  app.put(P + "/tests/:id", requireAuth, route(async (req) => {
    const uid = userOf(req);
    await teacher(uid);
    const id = uuid.parse(req.params.id);
    const b = z.object({ title: z.string().trim().min(2).max(160), questions: z.array(question).min(3).max(40) }).parse(req.body);
    const r = await pool.query("UPDATE tc_tests SET title=$3, questions=$4 WHERE id=$1 AND teacher_id=$2", [id, uid, b.title, JSON.stringify(cleanQs(b.questions))]);
    if (!r.rowCount) fail(404, "Test topilmadi");
    return { ok: true };
  }));

  app.delete(P + "/tests/:id", requireAuth, route(async (req) => {
    const uid = userOf(req);
    await teacher(uid);
    await pool.query("DELETE FROM tc_tests WHERE id=$1 AND teacher_id=$2", [uuid.parse(req.params.id), uid]);
    return { ok: true };
  }));

  /* ---------------- O'quvchi ---------------- */
  app.get(P + "/join/:code", route(async (req) => {
    const c = (
      await pool.query("SELECT c.id, c.name, u.full_name AS teacher FROM tc_classes c JOIN users u ON u.id=c.teacher_id WHERE c.invite_code=$1 AND NOT c.archived", [String(req.params.code)])
    ).rows[0];
    if (!c) fail(404, "Havola eskirgan yoki noto‘g‘ri. O‘qituvchingizdan yangi havola so‘rang.");
    return { class: { name: c.name, teacher: c.teacher } };
  }));

  app.post(P + "/join/:code", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const c = (await pool.query("SELECT * FROM tc_classes WHERE invite_code=$1 AND NOT archived", [String(req.params.code)])).rows[0];
    if (!c) fail(404, "Havola eskirgan yoki noto‘g‘ri.");
    if (c.teacher_id === uid) fail(400, "Bu sizning sinfingiz");
    const b = z.object({ name: z.string().trim().min(2, "Ism-familiyangizni yozing").max(80) }).parse(req.body);
    const was = (await pool.query("SELECT removed_at FROM tc_members WHERE class_id=$1 AND user_id=$2", [c.id, uid])).rows[0];
    if (was && !was.removed_at) return { ok: true, already: true };
    const t = await teacher(c.teacher_id).catch(() => ({ limits: LIMITS.free }));
    if ((await usage(c.teacher_id)).students >= t.limits.students) fail(402, "Sinfda bo‘sh joy qolmagan. O‘qituvchingizga yozing.");
    await pool.query(
      "INSERT INTO tc_members(class_id,user_id,display_name) VALUES($1,$2,$3) ON CONFLICT(class_id,user_id) DO UPDATE SET removed_at=NULL, display_name=EXCLUDED.display_name, joined_at=now()",
      [c.id, uid, b.name],
    );
    return { ok: true };
  }));

  app.get(P + "/my", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const rows = (
      await pool.query(
        `SELECT c.id, c.name, u.full_name AS teacher,
                (SELECT json_build_object('code',s.code,'title',s.title,'closesAt',s.closes_at,'done',a.submitted_at IS NOT NULL)
                   FROM tc_sessions s LEFT JOIN tc_answers a ON a.session_id=s.id AND a.user_id=$1
                  WHERE s.class_id=c.id AND s.status='open' AND s.closes_at>now() ORDER BY s.opened_at DESC LIMIT 1) AS open
           FROM tc_members m JOIN tc_classes c ON c.id=m.class_id AND NOT c.archived JOIN users u ON u.id=c.teacher_id
          WHERE m.user_id=$1 AND m.removed_at IS NULL ORDER BY m.joined_at`,
        [uid],
      )
    ).rows;
    return { classes: rows };
  }));

  async function studentSession(code: string, uid: string) {
    const s = (await pool.query("SELECT * FROM tc_sessions WHERE code=$1", [code])).rows[0];
    if (!s) fail(404, "Test topilmadi. Kodni tekshiring.");
    const m = (await pool.query("SELECT 1 FROM tc_members WHERE class_id=$1 AND user_id=$2 AND removed_at IS NULL", [s.class_id, uid])).rowCount;
    if (!m) fail(403, "Bu test sinf a’zolari uchun. Avval o‘qituvchingiz bergan havola orqali sinfga qo‘shiling.");
    return s;
  }

  app.get(P + "/s/:code", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const s = await studentSession(String(req.params.code), uid);
    const a = (await pool.query("SELECT * FROM tc_answers WHERE session_id=$1 AND user_id=$2", [s.id, uid])).rows[0];
    const open = s.status === "open" && new Date(s.closes_at).getTime() > Date.now();
    if (a?.submitted_at) return { session: { title: s.title, status: "done" }, result: { correct: a.correct, total: a.total } };
    if (!open) return { session: { title: s.title, status: "closed" } };
    if (!a) await pool.query("INSERT INTO tc_answers(session_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [s.id, uid]);
    const qs = (s.questions as Q[]).map(({ c: _c, ...q }) => q);
    return { session: { title: s.title, status: "open", closesAt: s.closes_at, minutes: s.minutes }, questions: qs };
  }));

  app.post(P + "/s/:code/submit", requireAuth, route(async (req) => {
    const uid = userOf(req);
    const s = await studentSession(String(req.params.code), uid);
    // 1 daqiqa kechikish ruxsat (internet sekin bo'lsa).
    if (new Date(s.closes_at).getTime() + 60_000 < Date.now()) fail(409, "Test vaqti tugagan");
    const qs = s.questions as Q[];
    const b = z.object({ answers: z.array(z.number().int().min(-1).max(10)).max(qs.length) }).parse(req.body);
    const ans = qs.map((_, i) => (typeof b.answers[i] === "number" ? b.answers[i] : -1));
    const correct = qs.reduce((n, q, i) => n + (ans[i] === q.c ? 1 : 0), 0);
    const r = await pool.query(
      `INSERT INTO tc_answers(session_id,user_id,answers,correct,total,submitted_at) VALUES($1,$2,$3,$4,$5,now())
       ON CONFLICT(session_id,user_id) DO UPDATE SET answers=EXCLUDED.answers, correct=EXCLUDED.correct, total=EXCLUDED.total, submitted_at=now()
       WHERE tc_answers.submitted_at IS NULL`,
      [s.id, uid, JSON.stringify(ans), correct, qs.length],
    );
    if (!r.rowCount) fail(409, "Javoblaringiz allaqachon yuborilgan");
    return { result: { correct, total: qs.length } };
  }));
}
