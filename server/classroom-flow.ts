import { choosePaper, startPaper, paperSize } from "./classroom-bank";
import { registerQuestionReports } from "./classroom-reports";
// Dars jarayoni va o'quv yo'li (oferta shartlari bo'yicha):
// • Zoom'dagi haqiqiy qatnashish (kirish-chiqish webhooklari) → yakuniy davomat: Keldi (vaqtning ≥70%),
//   Kechikdi (15 daqiqadan keyin kirgan), Uzrli, Kelmadi.
// • Dars boshlanib 10 daqiqa o'tsa kirmaganlarga eslatma; kelmaganlarga 3 ball, kechikkanga 1 ball.
// • Uzr: darsdan oldin (o'quvchi so'raydi yoki o'qituvchi belgilaydi) yoki keyin.
// • Darsga kirmagan o'quvchi: jarima balli yoziladi; dars yozuvini ko'radi (≥90%) → tezkor va qolgan topshiriqlar ochiladi (muddat — 1 kun).
// • Jarima ballari oyiga: 6 → 1-ogohlantirish, 10 → 2-ogohlantirish, 12 → darslar avtomatik vaqtincha bloklanadi
//   (o'qituvchi ochadi). Sinov davri (dekabr 2026, 1-yanvargacha): ball yozilmaydi, faqat "ehtimoliy jarima" ogohlantirishi.
// • Dars bosqichlari: oldindan → jonli dars → tezkor topshiriq (24 soat) → yozuvni ko'rish (≥90%) → asosiy topshiriq.
//   Darsda qatnashgan (keldi / kechikdi / sababli) o'quvchi yozuvni ko'rmasdan asosiy topshiriqqa o'tadi;
//   davomati hali qo'yilmagan bo'lsa — tezkor topshiriqdan ≥80% (QUICK_PASS) yetarli. Tezkor: faqat birinchi urinish baholanadi.
import type { Express, Request } from "express";
import { z } from "zod";
import { pool } from "./db";
import { isOpenLesson, openLessons } from "./open-month";
import { requireAuth } from "./auth";
import { platformKeyMatches } from "./platform-bridge";
import { videoSourceOf } from "./classroom-videocourse";
import { COUNTED, QUICK_PASS, attemptInfo, lessonChain, stepState } from "./classroom-chain";
import { ClassError, PREVIEW_OK, reviewTopics, SECTIONS, answersSchema, courseSections, demoOf, grade, groupStaff, isTestUser, leaderboard, lessonStates, makeLayout, membership, needGroup, notifyUsers, present, questionSchema, requireStaff, route, uuid } from "./classroom";

const P = "/api/platform/class";
const userOf = (req: Request) => String(req.session.userId);
const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
const TZ = 5 * 3600e3;
export const monthKey = (d = new Date()) => new Date(d.getTime() + TZ).toISOString().slice(0, 7);
const H = 3600e3;

export const POINTS = { absent: 3, late: 1, quick: 1, main: 1, incomplete: 1, failed: 1, conduct: 3 } as const;
/** Sinov davri: shu vaqtgacha jarima ballari yozilmaydi va darslar bloklanmaydi, o'quvchi faqat ogohlantiriladi.
 *  Dekabr 2026 butunlay sinov oyi — intizom 2027-yil 1-yanvardan to'liq ishlaydi. Muddat hodisa vaqti bo'yicha tekshiriladi
 *  (dekabrdagi dars yoki topshiriq uchun yanvarda ham ball yozilmaydi). */
const GRACE_DEFAULT = Date.parse("2027-01-01T00:00:00+05:00");
export const graceUntil = () => Number(process.env.CLASS_PENALTY_GRACE_UNTIL ?? GRACE_DEFAULT);
const OYLAR = ["yanvar", "fevral", "mart", "aprel", "may", "iyun", "iyul", "avgust", "sentabr", "oktabr", "noyabr", "dekabr"];
/** «1-yanvardan» — sinov davri tugaydigan kun. */
export const graceText = () => {
  const d = new Date(graceUntil() + TZ);
  return `${d.getUTCDate()}-${OYLAR[d.getUTCMonth()]}dan`;
};
export const BLOCK_AT = 12;
const LEVELS = [
  { level: 6, student: "1-ogohlantirish: bu oy 6 jarima balli", staff: "6 ball: 1-ogohlantirish, o‘quvchi bilan suhbatlashing" },
  { level: 10, student: "2-ogohlantirish: bu oy 10 jarima balli", staff: "10 ball: 2-ogohlantirish" },
  { level: BLOCK_AT, student: "12 jarima balli: darslar vaqtincha bloklandi", staff: "12 ball: o‘quvchi darslari avtomatik bloklandi" },
];
const PREVIEW: Record<string, string> = {
  absent: "Darsga kirmadingiz",
  late: "Darsga kechikib kirdingiz",
  quick: "Tezkor topshiriq o‘z vaqtida bajarilmadi",
  main: "Asosiy topshiriq o‘z vaqtida topshirilmadi",
  incomplete: "Dars topshiriqlari to‘liq bajarilmadi",
  failed: "Topshiriqdan 3 urinishda o‘tish baliga yetmadingiz",
  conduct: "O‘qituvchi odob qoidasi buzilganini belgiladi",
};

/* ---------------- Jarima ballari ---------------- */
export async function monthPoints(groupId: string, userId: string, month = monthKey()) {
  return Number(
    (await pool.query(
      "SELECT COALESCE(sum(points),0)::int AS n FROM cls_penalties WHERE group_id=$1 AND user_id=$2 AND NOT cancelled AND to_char(created_at + interval '5 hours','YYYY-MM')=$3",
      [groupId, userId, month],
    )).rows[0].n,
  );
}
export async function addPenalty(groupId: string, userId: string, kind: keyof typeof POINTS, ref: string, note = "", now = Date.now()): Promise<boolean | "preview"> {
  const g = (await pool.query("SELECT discipline,name FROM cls_groups WHERE id=$1", [groupId])).rows[0];
  if (!g?.discipline || (await isTestUser(userId))) return false;
  if (now < graceUntil()) {
    // Sinov haftasi: ball yozilmaydi — o'quvchiga bir martalik "ehtimoliy jarima" ogohlantirishi.
    const fresh = await pool.query("INSERT INTO cls_penalty_previews(group_id,user_id,kind,ref) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [groupId, userId, kind, ref]);
    if (fresh.rowCount)
      await notifyUsers([userId], groupId, {
        title: "Ogohlantirish (jarima yozilmadi)",
        body: `${PREVIEW[kind]}${note && kind !== "conduct" ? ` (${note})` : ""}. ${graceText()} boshlab bunday holat uchun ${POINTS[kind]} ball jarima yoziladi.`,
        path: "intizom",
        ref: `preview-${groupId}-${userId}-${kind}-${ref}`,
      });
    return "preview";
  }
  const r = await pool.query(
    "INSERT INTO cls_penalties(group_id,user_id,points,kind,ref,note) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(group_id,user_id,kind,ref) DO NOTHING RETURNING id",
    [groupId, userId, POINTS[kind], kind, ref, note],
  );
  if (!r.rowCount) return false;
  await checkThresholds(groupId, userId, g.name);
  return true;
}
async function checkThresholds(groupId: string, userId: string, groupName: string) {
  const month = monthKey(), n = await monthPoints(groupId, userId, month);
  for (const L of LEVELS) {
    if (n < L.level) continue;
    const fresh = await pool.query("INSERT INTO cls_warnings(group_id,user_id,month,level) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [groupId, userId, month, L.level]);
    if (!fresh.rowCount) continue;
    const name = (await pool.query("SELECT COALESCE(NULLIF(m.display_name,''),u.full_name) AS n FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.user_id=$2", [groupId, userId])).rows[0]?.n || "O‘quvchi";
    await notifyUsers([userId], groupId, { title: L.student, body: L.level === BLOCK_AT ? `${groupName}: jarima ballari 12 ga yetdi. Darslar vaqtincha yopildi — blokdan ochish uchun o‘qituvchingizga yozing.` : `${groupName}: darslarga qatnashing va topshiriqlarni o‘z vaqtida bajaring. 12 ballda darslar vaqtincha bloklanadi.`, path: "intizom", ref: `warn-${groupId}-${userId}-${month}-${L.level}`, urgent: true });
    if (L.level === BLOCK_AT) await pool.query("UPDATE cls_members SET discipline_blocked=true WHERE group_id=$1 AND user_id=$2", [groupId, userId]);
    const staff = (await groupStaff(groupId)).map((s: any) => s.user_id);
    if (staff.length) await notifyUsers(staff, groupId, { title: L.staff, body: `${name} — ${groupName}${L.level === BLOCK_AT ? ". Blokni «Intizom» bo‘limida ochishingiz mumkin." : ""}`, path: "", ref: `warn-staff-${groupId}-${userId}-${month}-${L.level}` });
  }
}

/* ---------------- Zoom: kirish-chiqish ---------------- */
/** Webhook qatnashchisini guruh a'zosiga bog'laydi: avval customer_key (= foydalanuvchi id), keyin ism bo'yicha. */
async function participantUser(groupId: string, p: any) {
  const key = String(p?.customer_key || "");
  if (key && (await pool.query("SELECT 1 FROM cls_members WHERE group_id=$1 AND user_id=$2 AND status='active'", [groupId, key])).rowCount) return key;
  const name = String(p?.user_name || "").trim().toLowerCase();
  if (!name) return null;
  const rows = (await pool.query(
    "SELECT m.user_id FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.status='active' AND lower(COALESCE(NULLIF(m.display_name,''),u.full_name))=$2",
    [groupId, name],
  )).rows;
  return rows.length === 1 ? rows[0].user_id : null;
}
export async function onParticipant(session: any, event: string, p: any) {
  const userId = await participantUser(session.group_id, p);
  if (!userId) return;
  if (event === "meeting.participant_joined") {
    const at = p.join_time ? new Date(p.join_time) : new Date();
    await pool.query(
      `INSERT INTO cls_presence(session_id,user_id,first_seen,open_since) VALUES($1,$2,$3,$3)
       ON CONFLICT(session_id,user_id) DO UPDATE SET open_since=COALESCE(cls_presence.open_since,EXCLUDED.open_since), first_seen=LEAST(cls_presence.first_seen,EXCLUDED.first_seen)`,
      [session.id, userId, at],
    );
  } else if (event === "meeting.participant_left") {
    const at = p.leave_time ? new Date(p.leave_time) : new Date();
    await pool.query(
      `UPDATE cls_presence SET seconds=seconds+GREATEST(0,EXTRACT(EPOCH FROM ($3::timestamptz-open_since))::int), open_since=NULL
        WHERE session_id=$1 AND user_id=$2 AND open_since IS NOT NULL`,
      [session.id, userId, at],
    );
  }
}

/* ---------------- Yakuniy davomat ---------------- */
const sessionWindow = (s: any) => {
  const start = new Date(s.started_at || s.starts_at).getTime();
  const end = s.ended_at ? new Date(s.ended_at).getTime() : new Date(s.starts_at).getTime() + s.duration_minutes * 60000;
  return { start, end, seconds: Math.max(60, Math.round((end - start) / 1000)) };
};
async function setMark(s: any, userId: string, status: string, seconds: number, manual = false) {
  await pool.query(
    `INSERT INTO cls_marks(session_id,user_id,status,seconds,manual) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT(session_id,user_id) DO UPDATE SET status=EXCLUDED.status, seconds=EXCLUDED.seconds, manual=EXCLUDED.manual, decided_at=now()`,
    [s.id, userId, status, seconds, manual],
  );
  await pool.query("UPDATE cls_penalties SET cancelled=true WHERE group_id=$1 AND user_id=$2 AND kind IN ('absent','late') AND ref=$3", [s.group_id, userId, s.id]);
  if (status === "absent" || status === "late") {
    // Bekor qilingan ballni qayta tiklash yoki yangisini yozish.
    // Sinov davri dars vaqti bo'yicha: sinov davridagi dars uchun keyinroq belgilansa ham ball yozilmaydi.
    const at = Math.min(Date.now(), new Date(s.starts_at).getTime());
    const back = at < graceUntil() ? { rowCount: 0 } : await pool.query("UPDATE cls_penalties SET cancelled=false WHERE group_id=$1 AND user_id=$2 AND kind=$3 AND ref=$4 AND created_at >= $5 RETURNING id", [s.group_id, userId, status, s.id, new Date(graceUntil())]);
    if (!back.rowCount) await addPenalty(s.group_id, userId, status, s.id, s.title, at);
  }
}
export async function finalizeSessions(now = Date.now()) {
  const due = (await pool.query(
    `SELECT * FROM cls_live_sessions WHERE finalized_at IS NULL AND status<>'cancelled'
       AND ((status='ended' AND ended_at < $1::timestamptz - interval '2 minutes') OR (starts_at + make_interval(mins=>duration_minutes+60) < $1::timestamptz))
       AND starts_at > $1::timestamptz - interval '2 days'`,
    [new Date(now)],
  )).rows;
  for (const s of due) {
    const claimed = await pool.query("UPDATE cls_live_sessions SET finalized_at=now() WHERE id=$1 AND finalized_at IS NULL", [s.id]);
    if (!claimed.rowCount) continue;
    const w = sessionWindow(s);
    await pool.query(
      "UPDATE cls_presence SET seconds=seconds+GREATEST(0,EXTRACT(EPOCH FROM ($2::timestamptz-open_since))::int), open_since=NULL WHERE session_id=$1 AND open_since IS NOT NULL",
      [s.id, new Date(w.end)],
    );
    const presence = new Map<string, any>((await pool.query("SELECT * FROM cls_presence WHERE session_id=$1", [s.id])).rows.map((r: any) => [r.user_id, r]));
    const clicks = new Set((await pool.query("SELECT user_id FROM cls_attendance WHERE session_id=$1", [s.id])).rows.map((r: any) => r.user_id));
    const excuses = new Map<string, string>((await pool.query("SELECT user_id,status FROM cls_excuses WHERE session_id=$1", [s.id])).rows.map((r: any) => [r.user_id, r.status]));
    const manual = new Set((await pool.query("SELECT user_id FROM cls_marks WHERE session_id=$1 AND manual", [s.id])).rows.map((r: any) => r.user_id));
    const members = (await pool.query("SELECT user_id FROM cls_members WHERE group_id=$1 AND status='active' AND joined_at < $2", [s.group_id, new Date(w.end)])).rows;
    const tracked = presence.size > 0; // Zoom kirish-chiqish ma'lumoti keldimi (Zoom Pro + webhook)
    for (const { user_id: u } of members) {
      if (manual.has(u)) continue;
      const p = presence.get(u), ex = excuses.get(u);
      let status: string;
      if (ex === "approved") status = "excused";
      else if (tracked && p && p.seconds >= 0.7 * w.seconds) status = new Date(p.first_seen).getTime() > w.start + 15 * 60000 ? "late" : "present";
      else if (!tracked && (clicks.has(u) || p)) status = "present";
      else status = ex === "pending" ? "pending" : "absent";
      if (status === "pending") {
        await pool.query("INSERT INTO cls_marks(session_id,user_id,status,seconds) VALUES($1,$2,'pending',$3) ON CONFLICT DO NOTHING", [s.id, u, p?.seconds || 0]);
        continue;
      }
      await setMark(s, u, status, p?.seconds || 0);
      if (status === "absent")
        await notifyUsers([u], s.group_id, { title: "Darsga kelmadingiz", body: `${s.title}: ${POINTS.absent} jarima balli yozildi. Yozuvni ko‘rish uchun o‘qituvchidan ruxsat so‘rang.`, path: "darslar", ref: `absent-${s.id}-${u}` });
    }
  }
  return due.length;
}

/** Dars boshlanib 10 daqiqa o'tsa ham kirmaganlarga eslatma (bir marta). */
export async function warnLateJoiners(now = Date.now()) {
  const due = (await pool.query(
    `UPDATE cls_live_sessions SET warned_at=now()
      WHERE warned_at IS NULL AND finalized_at IS NULL AND status='live'
        AND COALESCE(started_at,starts_at) <= $1::timestamptz - interval '10 minutes' AND starts_at > $1::timestamptz - interval '2 hours'
      RETURNING id,group_id,title`,
    [new Date(now)],
  )).rows;
  for (const s of due) {
    const ids = (await pool.query(
      `SELECT m.user_id FROM cls_members m WHERE m.group_id=$1 AND m.status='active'
         AND NOT EXISTS(SELECT 1 FROM cls_presence p WHERE p.session_id=$2 AND p.user_id=m.user_id)
         AND NOT EXISTS(SELECT 1 FROM cls_attendance a WHERE a.session_id=$2 AND a.user_id=m.user_id)
         AND NOT EXISTS(SELECT 1 FROM cls_excuses e WHERE e.session_id=$2 AND e.user_id=m.user_id AND e.status<>'rejected')`,
      [s.group_id, s.id],
    )).rows.map((r: any) => r.user_id);
    if (ids.length) await notifyUsers(ids, s.group_id, { title: "Dars boshlandi — siz hali kirmadingiz", body: `${s.title}: hoziroq qo‘shiling, aks holda «Kelmadi» deb belgilanadi.`, path: "jonli", ref: `late-${s.id}`, urgent: true });
  }
}

/* ---------------- Dars bosqichlari ---------------- */
const TZ_OFFSET = 5 * H; // Toshkent (UTC+5, yozgi vaqt yo'q)
/** Juma kuni (Toshkent vaqti) o'tgan jonli dars → vazifalar keyingi dushanba 23:00 gacha; boshqa kunlar — null. */
const FRIDAY_RULE_FROM = Date.parse("2026-12-18T00:00:00+05:00"); // qoida shu kundan; oldingi darslar muddati (va jarimalari) o'zgarmaydi
export function fridayDue(startsAt: number | string | Date): number | null {
  if (new Date(startsAt).getTime() < FRIDAY_RULE_FROM) return null;
  const local = new Date(new Date(startsAt).getTime() + TZ_OFFSET);
  if (local.getUTCDay() !== 5) return null;
  local.setUTCDate(local.getUTCDate() + 3);
  local.setUTCHours(23, 0, 0, 0);
  return local.getTime() - TZ_OFFSET;
}
type Timing = { sessionId: string | null; finalized: boolean; recordingReady: boolean; quickOpens: number | null; quickDue: number | null; mainDue: number | null; ended: boolean };
/** Har dars uchun: bog'langan jonli dars, tezkor topshiriq ochilishi/muddati, asosiy topshiriq muddati. */
async function timings(groupId: string) {
  const rows = (await pool.query(
    `SELECT l.id, l.position, gl.opens_at, gl.due_at, gl.tasks_due_at, g.task_hours,
            (SELECT row_to_json(s) FROM (SELECT id,starts_at,started_at,ended_at,duration_minutes,status,finalized_at,recording_state FROM cls_live_sessions s
               WHERE s.group_id=COALESCE(g.video_of,g.id) AND s.lesson_id=l.id AND s.status<>'cancelled' ORDER BY s.starts_at DESC LIMIT 1) s) AS session
       FROM cls_groups g JOIN cls_lessons l ON l.course_id=g.course_id LEFT JOIN cls_group_lessons gl ON gl.group_id=COALESCE(g.video_of,g.id) AND gl.lesson_id=l.id
      WHERE g.id=$1 ORDER BY l.position, l.created_at`,
    [groupId],
  )).rows;
  const map = new Map<string, Timing>();
  rows.forEach((r: any, i: number) => {
    const s = r.session;
    const ended = !!s && (s.status === "ended" || !!s.finalized_at);
    const quickOpens = s ? (ended ? new Date(s.ended_at || s.starts_at).getTime() + (s.ended_at ? 0 : s.duration_minutes * 60000) : null) : r.opens_at ? new Date(r.opens_at).getTime() : null;
    // Keyingi dars — sana bo'yicha (jadvalda darslar o'rni almashtirilgan bo'lsa ham muddat to'g'ri chiqadi).
    const at = r.opens_at ? new Date(r.opens_at).getTime() : null;
    const next = at == null
      ? rows.slice(i + 1).find((x: any) => x.opens_at)
      : rows.filter((x: any) => x.opens_at && new Date(x.opens_at).getTime() > at).sort((a: any, b: any) => new Date(a.opens_at).getTime() - new Date(b.opens_at).getTime())[0];
    // Jonli darsdan keyin: tezkor topshiriq ham, qolgan vazifalar ham — guruh muddati (task_hours, standart 48 soat); juma darsi — dushanba 23:00.
    // O'qituvchi shu dars uchun muddatni o'zi belgilagan bo'lsa (masalan uzaytirgan) — tezkor va asosiy topshiriq muddati shu.
    const override = r.tasks_due_at ? new Date(r.tasks_due_at).getTime() : null;
    // Juma darsi: tezkor va asosiy topshiriqlar dushanba 23:00 gacha (48 soatdan kechroq bo'lsa).
    const friday = s ? fridayDue(s.starts_at) : null;
    const later = (x: number | null) => (x != null && friday != null ? Math.max(x, friday) : x);
    const mainDue = override ?? later(s && quickOpens ? quickOpens + (r.task_hours || 48) * H : next ? new Date(next.opens_at).getTime() : r.due_at ? new Date(r.due_at).getTime() : quickOpens ? quickOpens + 7 * 24 * H : null);
    const quickDue = override ?? later(quickOpens ? quickOpens + (r.task_hours || 48) * H : null);
    map.set(r.id, { sessionId: s?.id || null, finalized: !!s?.finalized_at, recordingReady: s?.recording_state === "ready", quickOpens, quickDue, mainDue, ended });
  });
  return map;
}
/**
 * Asosiy topshiriq muddati — o'quvchi ekranida ko'rsatiladigan muddat bilan AYNAN bir xil:
 * jonli dars tugagan paytdan + guruh muddati (task_hours); guruhga kech qo'shilgan o'quvchi uchun qo'shilgandan 48 soat.
 * Kechikish jarimasi shu muddatga qarab hisoblanadi (eski cls_group_lessons.due_at emas).
 * Sinov nusxasi va test foydalanuvchida muddat yo'q (null).
 */
export async function mainDueFor(groupId: string, lessonId: string, userId: string): Promise<number | null> {
  if (await isTestUser(userId)) return null;
  if (await demoOf(groupId)) return null;
  if (await videoSourceOf(groupId)) return null; // video darslik: o'z sur'atida, muddat yo'q
  const x = (await timings(groupId)).get(lessonId);
  if (!x) return null;
  const joined = (await pool.query("SELECT joined_at FROM cls_members WHERE group_id=$1 AND user_id=$2", [groupId, userId])).rows[0]?.joined_at;
  if (joined && x.quickOpens && x.quickOpens < new Date(joined).getTime()) return Math.max(x.mainDue ?? 0, new Date(joined).getTime() + 48 * H);
  return x.mainDue;
}
async function quickBest(groupId: string, userId: string) {
  return new Map<string, number>((await pool.query(
    "SELECT lesson_id, max(percent)::int AS p FROM cls_quick_attempts WHERE group_id=$1 AND user_id=$2 AND submitted_at IS NOT NULL AND NOT practice GROUP BY lesson_id",
    [groupId, userId],
  )).rows.map((r: any) => [r.lesson_id, r.p]));
}

/** Yozuvni ko'rish huquqi: dars tugagach guruhning har bir o'quvchisi; dars davomida — qatnashgan yoki uzrli o'quvchi. */
export async function canWatch(session: any, userId: string, teacher: boolean) {
  if (teacher || (await isTestUser(userId))) return { ok: true as const };
  // Darsga kirmagan o'quvchi ham dars tugagach yozuvni ko'radi (jarima balli baribir yoziladi), so'ng topshiriqlar ochiladi.
  // (Guruh sozlamasi «free_recording» o'chirilgan bo'lsa — avvalgidek o'qituvchidan ruxsat so'raydi.)
  if (session.status === "ended" || session.finalized_at) {
    const free = (await pool.query("SELECT free_recording FROM cls_groups WHERE id=$1", [session.group_id])).rows[0]?.free_recording;
    if (free !== false) return { ok: true as const };
  }
  const mark = (await pool.query("SELECT status FROM cls_marks WHERE session_id=$1 AND user_id=$2", [session.id, userId])).rows[0]?.status;
  if (["present", "late", "excused"].includes(mark)) return { ok: true as const };
  const ex = (await pool.query("SELECT status FROM cls_excuses WHERE session_id=$1 AND user_id=$2", [session.id, userId])).rows[0]?.status;
  if (ex === "approved") return { ok: true as const };
  if (!session.finalized_at) {
    const seen = (await pool.query("SELECT 1 FROM cls_attendance WHERE session_id=$1 AND user_id=$2 UNION SELECT 1 FROM cls_presence WHERE session_id=$1 AND user_id=$2", [session.id, userId])).rowCount;
    if (seen) return { ok: true as const };
  }
  return { ok: false as const, request: ex || null };
}

const ATTENDED: (string | null | undefined)[] = ["present", "late", "excused"];
/** Darsga kirmagan (yakuniy davomatda «Kelmadi») o'quvchi: tezkor topshiriq yozuvni ≥90% ko'rgach ochiladi, muddati — asosiy topshiriq bilan bir xil. */
async function absentInfo(sessionId: string | null, userId: string) {
  if (!sessionId) return { absent: false, attended: false, watched: 0 };
  const mark = (await pool.query("SELECT status FROM cls_marks WHERE session_id=$1 AND user_id=$2", [sessionId, userId])).rows[0]?.status;
  const watched = (await pool.query("SELECT percent FROM cls_watch WHERE session_id=$1 AND user_id=$2", [sessionId, userId])).rows[0]?.percent || 0;
  return { absent: mark === "absent", attended: ATTENDED.includes(mark), watched };
}

export async function hasVideoFile(lessonId: string) {
  return !!(await pool.query("SELECT 1 FROM cls_lessons l JOIN cls_video_files f ON f.source_key=l.source_key WHERE l.id=$1", [lessonId])).rowCount;
}

/** Asosiy topshiriq ochiqmi: jonli darsi bo'lmagan dars, darsda qatnashgan, yozuv ≥90% ko'rilgan, tezkor ≥80%, qo'lda ochilgan yoki yozuv 24 soatda tayyor bo'lmagan. */
export async function mainGate(groupId: string, lessonId: string, userId: string) {
  if (await isTestUser(userId)) return { ok: true, reason: "test" };
  if (await demoOf(groupId)) return { ok: true, reason: "demo" }; // sinov nusxasi: ochiq darsning hamma topshirig'i ochiq
  if (await isOpenLesson(groupId, lessonId)) return { ok: true, reason: "open-month" };
  const t = (await timings(groupId)).get(lessonId);
  // Tayyor video dars: topshiriqlar videoni ≥90% ko'rgach ochiladi (o'qituvchi qo'lda ochishi mumkin).
  if (await hasVideoFile(lessonId)) {
    if ((await pool.query("SELECT 1 FROM cls_unlocks WHERE group_id=$1 AND user_id=$2 AND lesson_id=$3", [groupId, userId, lessonId])).rowCount) return { ok: true, reason: "manual" };
    const w = (await pool.query("SELECT percent FROM cls_video_watch WHERE group_id=$1 AND lesson_id=$2 AND user_id=$3", [groupId, lessonId, userId])).rows[0]?.percent || 0;
    return w >= 90 ? { ok: true, reason: "video" } : { ok: false, reason: "video" };
  }
  if (!t?.sessionId) return { ok: true, reason: "no-live" };
  if ((await pool.query("SELECT 1 FROM cls_unlocks WHERE group_id=$1 AND user_id=$2 AND lesson_id=$3", [groupId, userId, lessonId])).rowCount) return { ok: true, reason: "manual" };
  // Video darslik: vazifalar faqat yozuvni ≥90% ko'rgach.
  if (await videoSourceOf(groupId)) {
    const w = (await pool.query("SELECT percent FROM cls_watch WHERE session_id=$1 AND user_id=$2", [t.sessionId, userId])).rows[0]?.percent || 0;
    return w >= 90 ? { ok: true, reason: "watched" } : { ok: false, reason: "absent" };
  }
  const watched = (await pool.query("SELECT percent FROM cls_watch WHERE session_id=$1 AND user_id=$2", [t.sessionId, userId])).rows[0]?.percent || 0;
  if (watched >= 90) return { ok: true, reason: "watched" };
  const ab = await absentInfo(t.sessionId, userId);
  if (ab.attended) return { ok: true, reason: "attended" };
  if (!ab.absent && ((await quickBest(groupId, userId)).get(lessonId) ?? 0) >= QUICK_PASS) return { ok: true, reason: "skip" };
  if (t.ended && !t.recordingReady && t.quickOpens && Date.now() > t.quickOpens + 24 * H) return { ok: true, reason: "no-recording" };
  return { ok: false, reason: !t.ended ? "live" : ab.absent ? "absent" : "watch" };
}

/** Muddati o'tgan tezkor va asosiy topshiriqlar uchun ball (faqat yangi tizimda yakunlangan darslar, 48 soat ichida). */
export async function penalizeOverdue(now = Date.now()) {
  const groups = (await pool.query("SELECT id FROM cls_groups WHERE NOT archived AND discipline AND video_of IS NULL")).rows;
  for (const g of groups) {
    const t = await timings(g.id);
    const quick = new Set((await pool.query("SELECT q.lesson_id FROM cls_quick_quizzes q JOIN cls_lessons l ON l.id=q.lesson_id JOIN cls_groups gg ON gg.course_id=l.course_id WHERE gg.id=$1 AND jsonb_array_length(q.questions)>0", [g.id])).rows.map((r: any) => r.lesson_id));
    const main = new Set((await pool.query("SELECT q.lesson_id FROM cls_quizzes q JOIN cls_lessons l ON l.id=q.lesson_id JOIN cls_groups gg ON gg.course_id=l.course_id WHERE gg.id=$1", [g.id])).rows.map((r: any) => r.lesson_id));
    for (const [lessonId, x] of t) {
      if (!x.finalized || !x.sessionId) continue;
      const excused = `SELECT 1 FROM cls_marks mk WHERE mk.session_id=$4 AND mk.user_id=m.user_id AND mk.status IN ('excused','pending')`;
      if (quick.has(lessonId) && x.quickDue && x.quickDue < now && x.quickDue > now - 48 * H) {
        const late = (await pool.query(
          `SELECT m.user_id FROM cls_members m WHERE m.group_id=$1 AND m.status='active' AND NOT EXISTS(${excused})
             AND m.joined_at <= $3::timestamptz - interval '1 hour'
             AND NOT EXISTS(SELECT 1 FROM cls_marks mk WHERE mk.session_id=$4 AND mk.user_id=m.user_id AND mk.status='absent')
             AND NOT EXISTS(SELECT 1 FROM cls_quick_attempts a WHERE a.group_id=$1 AND a.lesson_id=$2 AND a.user_id=m.user_id AND a.submitted_at <= $3 AND NOT a.practice)`,
          [g.id, lessonId, new Date(x.quickDue), x.sessionId],
        )).rows;
        for (const r of late) await addPenalty(g.id, r.user_id, "quick", lessonId, "Tezkor topshiriq muddatida bajarilmadi", x.quickDue);
      }
      if (main.has(lessonId) && x.mainDue && x.mainDue < now && x.mainDue > now - 48 * H) {
        const late = (await pool.query(
          `SELECT m.user_id FROM cls_members m WHERE m.group_id=$1 AND m.status='active' AND NOT EXISTS(${excused})
             AND m.joined_at <= $3::timestamptz - interval '48 hours'
             AND NOT EXISTS(SELECT 1 FROM cls_attempts a WHERE a.group_id=$1 AND a.lesson_id=$2 AND a.user_id=m.user_id AND a.submitted_at <= $3 AND NOT a.practice)`,
          [g.id, lessonId, new Date(x.mainDue), x.sessionId],
        )).rows;
        for (const r of late) await addPenalty(g.id, r.user_id, "main", lessonId, "Asosiy topshiriq muddatida topshirilmadi", x.mainDue);
        // Asosiy topshiriq topshirilgan, lekin qo'shimcha qismlari (tarjima, so'zlar, og'zaki…) muddatgacha to'liq bajarilmagan.
        const partial = (await pool.query(
          `SELECT m.user_id FROM cls_members m WHERE m.group_id=$1 AND m.status='active' AND NOT EXISTS(${excused})
             AND m.joined_at <= $3::timestamptz - interval '48 hours'
             AND EXISTS(SELECT 1 FROM cls_attempts a WHERE a.group_id=$1 AND a.lesson_id=$2 AND a.user_id=m.user_id AND a.submitted_at <= $3 AND NOT a.practice)
             AND EXISTS(SELECT 1 FROM cls_parts p WHERE p.lesson_id=$2 AND NOT COALESCE((p.data->>'previewOnly')::boolean,false)
               AND NOT EXISTS (SELECT 1 FROM cls_part_attempts pa WHERE pa.part_id=p.id AND pa.group_id=$1 AND pa.user_id=m.user_id AND pa.submitted_at <= $3 AND NOT pa.practice))`,
          [g.id, lessonId, new Date(x.mainDue), x.sessionId],
        )).rows;
        for (const r of partial) await addPenalty(g.id, r.user_id, "incomplete", lessonId, "Dars topshiriqlari muddatgacha to‘liq bajarilmadi", x.mainDue);
      }
    }
  }
}

export async function runClassFlow(now = Date.now()) {
  await warnLateJoiners(now);
  await finalizeSessions(now);
  await penalizeOverdue(now);
}

/** Asosiy topshiriqning qo'shimcha qismlari (mustahkamlash, tarjima, so'zlar): nechtasi o'tish balidan o'tilgan. */
async function partProgress(groupId: string, userId: string) {
  return new Map<string, { total: number; done: number }>((await pool.query(
    `SELECT p.lesson_id, count(*)::int AS total,
            count(*) FILTER (WHERE EXISTS(SELECT 1 FROM cls_part_attempts a WHERE a.part_id=p.id AND a.group_id=$1 AND a.user_id=$2 AND a.submitted_at IS NOT NULL AND NOT a.practice))::int AS done
       FROM cls_parts p JOIN cls_lessons l ON l.id=p.lesson_id JOIN cls_groups g ON g.course_id=l.course_id
      WHERE g.id=$1 AND ${PREVIEW_OK("p", "$1", "$2")} GROUP BY p.lesson_id`,
    [groupId, userId],
  )).rows.map((r: any) => [r.lesson_id, { total: r.total, done: r.done }]));
}

/** O'quvchi uchun bitta darsning 5 bosqichi va cheklisti. */
export async function lessonFlow(groupId: string, userId: string, teacher: boolean) {
  const demo = teacher ? null : await demoOf(groupId);
  // Video darslik: jonli dars bosqichi yo'q, muddat yo'q, tezkor topshiriq va vazifalar yozuvni ko'rgach.
  const video = !!(await videoSourceOf(groupId));
  // Sinov nusxasi: ochiq darslarning barcha bosqichlari ochiq, dars yozuvi — haqiqiy guruhdan.
  const test = !teacher && (!!demo || (await isTestUser(userId)));
  const states = await lessonStates(groupId, userId, teacher);
  const parts = await partProgress(groupId, userId);
  const free = await openLessons(groupId);
  const t = await timings(demo ? demo.source : groupId);
  // Guruhga kech qo'shilgan o'quvchi: qo'shilishidan oldin o'tgan darslar vazifalari uchun qo'shilgan paytdan 48 soat.
  const joined = demo || teacher || video ? null : (await pool.query("SELECT joined_at FROM cls_members WHERE group_id=$1 AND user_id=$2", [groupId, userId])).rows[0]?.joined_at;
  const lateDue = (x: Timing): Timing => {
    if (!joined || !x.quickOpens || x.quickOpens >= new Date(joined).getTime()) return x;
    const due = new Date(joined).getTime() + 48 * H;
    return { ...x, quickDue: Math.max(x.quickDue ?? 0, due), mainDue: Math.max(x.mainDue ?? 0, due) };
  };
  const quickQ = new Map<string, number>((await pool.query(
    "SELECT q.lesson_id,l.source_key, jsonb_array_length(q.questions)::int AS n FROM cls_quick_quizzes q JOIN cls_lessons l ON l.id=q.lesson_id JOIN cls_groups g ON g.course_id=l.course_id WHERE g.id=$1",
    [groupId],
  )).rows.map((r: any) => [r.lesson_id, paperSize(r.n,r.source_key)]));
  const quick = await quickBest(groupId, userId);
  const sessionIds = [...t.values()].map((x) => x.sessionId).filter(Boolean);
  const marks = new Map<string, string>((await pool.query("SELECT session_id,status FROM cls_marks WHERE user_id=$1 AND session_id = ANY($2::uuid[])", [userId, sessionIds])).rows.map((r: any) => [r.session_id, r.status]));
  const watch = new Map<string, number>((await pool.query("SELECT session_id,percent FROM cls_watch WHERE user_id=$1 AND session_id = ANY($2::uuid[])", [userId, sessionIds])).rows.map((r: any) => [r.session_id, r.percent]));
  const excuses = new Map<string, string>((await pool.query("SELECT session_id,status FROM cls_excuses WHERE user_id=$1 AND session_id = ANY($2::uuid[])", [userId, sessionIds])).rows.map((r: any) => [r.session_id, r.status]));
  const late = new Set((await pool.query("SELECT DISTINCT lesson_id FROM cls_attempts WHERE group_id=$1 AND user_id=$2 AND submitted_at IS NOT NULL AND NOT practice AND NOT late", [groupId, userId])).rows.map((r: any) => r.lesson_id));
  const tasks = new Map<string, { total: number; done: number }>((await pool.query(
    `SELECT t.lesson_id, (count(*) FILTER (WHERE NOT t.pool) + COALESCE(bool_or(t.pool),false)::int)::int AS total,
            (count(*) FILTER (WHERE NOT t.pool AND EXISTS(SELECT 1 FROM cls_submissions s WHERE s.task_id=t.id AND s.group_id=$1 AND s.user_id=$2 AND s.status IN ('submitted','graded')))
             + COALESCE(bool_or(t.pool AND EXISTS(SELECT 1 FROM cls_submissions s WHERE s.task_id=t.id AND s.group_id=$1 AND s.user_id=$2 AND s.status IN ('submitted','graded'))),false)::int)::int AS done
       FROM cls_tasks t JOIN cls_lessons l ON l.id=t.lesson_id JOIN cls_groups g ON g.course_id=l.course_id WHERE g.id=$1 GROUP BY t.lesson_id`,
    [groupId, userId],
  )).rows.map((r: any) => [r.lesson_id, { total: r.total, done: r.done }]));
  const videoLessons = new Set<string>((await pool.query("SELECT l.id FROM cls_lessons l JOIN cls_video_files f ON f.source_key=l.source_key JOIN cls_groups g ON g.course_id=l.course_id WHERE g.id=$1", [groupId])).rows.map((r: any) => r.id));
  const vwatch = new Map<string, number>((await pool.query("SELECT lesson_id,percent FROM cls_video_watch WHERE group_id=$1 AND user_id=$2", [groupId, userId])).rows.map((r: any) => [r.lesson_id, r.percent]));
  const now = Date.now();
  return states.map((s) => {
    // Sinov rejimida muddat yo'q (vazifalar hech qachon «muddati o'tgan» bo'lmaydi).
    const x = demo || video ? { ...t.get(s.id)!, quickDue: null, mainDue: null } : lateDue(t.get(s.id)!);
    const mark = x.sessionId && !demo && !video ? marks.get(x.sessionId) || null : null;
    const quickPct = quick.get(s.id) ?? null;
    const hasQuick = (quickQ.get(s.id) || 0) > 0;
    const watched = x.sessionId ? watch.get(x.sessionId) || 0 : 0;
    const attended = ATTENDED.includes(mark);
    const skip = !video && (attended || ((quickPct ?? 0) >= QUICK_PASS && mark !== "absent"));
    const task = tasks.get(s.id) || { total: 0, done: 0 };
    const pp = parts.get(s.id) || { total: 0, done: 0 };
    const mainHas = s.has_quiz || task.total > 0 || pp.total > 0;
    const mainDone = (!s.has_quiz || s.attempts > 0) && task.done >= task.total && pp.done >= pp.total && mainHas;
    const state = (done: boolean, open: boolean, due: number | null) => (done ? "done" : !open ? "locked" : due && due < now ? "overdue" : "todo");
    // Zoom'ga kelmagan, lekin yozuvni ko'rib chiqqan o'quvchi uchun ham bosqich bajarilgan (davomat belgisi — mark — o'zgarmaydi).
    const liveItem = x.sessionId && !demo && !video
      ? { key: "live", state: ["present", "late", "excused"].includes(mark || "") || watched >= 90 || (x.ended && skip) ? "done" : mark === "absent" ? "overdue" : mark === "pending" ? "todo" : x.ended ? "todo" : "locked", mark, excuse: excuses.get(x.sessionId) || null }
      : null;
    // Video o'quvchi darsda bo'lmagan o'quvchi kabi: avval yozuv, so'ng tezkor topshiriq.
    const absent = mark === "absent" || (video && !!x.sessionId);
    const openAll = s.unlocked && free.has(String(s.id));
    const quickOpen = test || openAll || (!!x.quickOpens && x.quickOpens <= now && s.unlocked && (!absent || watched >= 90));
    const quickDue = absent ? x.mainDue : x.quickDue;
    const quickItem = hasQuick ? { key: "quick", pass: QUICK_PASS, state: state(quickPct !== null, quickOpen, quickDue), percent: quickPct, opensAt: x.quickOpens, dueAt: quickDue, afterWatch: !openAll && absent && watched < 90 } : null;
    const isVideo = videoLessons.has(s.id);
    const vpct = vwatch.get(s.id) || 0;
    const watchItem = isVideo ? { key: "watch", video: true, state: state(vpct >= 90, s.unlocked, x.mainDue), percent: vpct, ready: true, attended: false, skipped: false } : x.sessionId ? { key: "watch", state: state(watched >= 90 || skip, x.ended && x.recordingReady, x.mainDue), percent: watched, skipped: skip && watched < 90, attended, ready: x.recordingReady } : null;
    const mainOpen = test || openAll || s.unlocked && (isVideo ? vpct >= 90 : !x.sessionId || watched >= 90 || skip || (!video && x.ended && !x.recordingReady && !!x.quickOpens && now > x.quickOpens + 24 * H));
    const mainItem = mainHas ? { key: "main", state: state(mainDone, mainOpen, x.mainDue), best: s.best, passed: s.passed, dueAt: x.mainDue, tasks: task, parts: pp } : null;
    const stars = !s.unlocked ? 0 : (hasQuick ? quickPct !== null : ["present", "late", "excused"].includes(mark || "") || !x.sessionId) ? 1 + ((s.best ?? 0) >= 70 ? 1 : 0) + ((s.best ?? 0) >= 90 && late.has(s.id) ? 1 : 0) : 0;
    return {
      id: s.id, position: s.position, title: s.title, kind: s.kind, unlocked: s.unlocked, reason: s.reason, opensAt: s.opens_at,
      month: Math.floor((s.position - 1) / 12) + 1, sessionId: x.sessionId, stars: Math.min(3, stars),
      steps: [liveItem, quickItem, watchItem, mainItem].filter(Boolean),
    };
  });
}

/* ---------------- Marshrutlar ---------------- */
export function registerClassroomFlow(app: Express) {
  console.log(`[intizom] sinov davri ${new Date(graceUntil()).toISOString()} gacha (jarima ballari ${graceText()} yoziladi)`);
  registerQuestionReports(app);
  // Xizmat kaliti bilan: o'quvchi bo'yicha dars holati (diagnostika; faqat o'qish).
  app.get(P + "/service/student-diag", async (req, res, next) => {
    try {
      if (!platformKeyMatches(req.get("x-platform-key"))) return res.status(403).json({ message: "Xizmat ruxsati yo‘q" });
      const key = String(req.query.group || ""), q = String(req.query.q || "").replace(/[%_]/g, "");
      const g = (await pool.query("SELECT id FROM cls_groups WHERE source_key=$1", [key])).rows[0];
      if (!g || q.length < 3) return res.json({ error: "group/q" });
      const users = (await pool.query(
        "SELECT m.user_id, u.full_name, u.phone FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND (u.full_name ILIKE $2 OR m.display_name ILIKE $2 OR u.phone LIKE $2)",
        [g.id, `%${q}%`],
      )).rows;
      const out: any[] = [];
      for (const u of users.slice(0, 3)) {
        const flow = (await lessonFlow(g.id, u.user_id, false)).filter((l: any) => l.position === 4 || l.position === 3);
        const watch = (await pool.query("SELECT lesson_id,percent,updated_at FROM cls_video_watch WHERE group_id=$1 AND user_id=$2", [g.id, u.user_id])).rows;
        const qa = (await pool.query("SELECT lesson_id,count(*)::int n,max(percent)::int best FROM cls_quick_attempts WHERE group_id=$1 AND user_id=$2 AND submitted_at IS NOT NULL AND NOT practice GROUP BY lesson_id", [g.id, u.user_id])).rows;
        const ma = (await pool.query("SELECT lesson_id,count(*)::int n,max(effective_percent)::int best FROM cls_attempts WHERE group_id=$1 AND user_id=$2 AND submitted_at IS NOT NULL AND NOT practice GROUP BY lesson_id", [g.id, u.user_id])).rows;
        const chain: any = {};
        for (const l of flow) chain[l.id] = (await lessonChain(g.id, l.id, u.user_id)).map((c) => ({ k: c.key.slice(0, 13), t: c.title, open: c.open, done: c.done, n: c.counted, best: c.best }));
        const mem = (await pool.query("SELECT status,discipline_blocked FROM cls_members WHERE group_id=$1 AND user_id=$2", [g.id, u.user_id])).rows[0];
        out.push({ name: u.full_name, phone: u.phone, mem, flow, watch, qa, ma, chain });
      }
      res.json({ users: out });
    } catch (e) {
      next(e);
    }
  });
  // O'quvchi: oylik xarita + har dars bosqichlari + bu oygi jarima ballari.
  app.get(P + "/groups/:id/flow", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const { teacher } = await membership(id, uid);
    const lessons = await lessonFlow(id, uid, teacher);
    const penalties = teacher ? [] : (await pool.query(
      "SELECT points,kind,note,created_at FROM cls_penalties WHERE group_id=$1 AND user_id=$2 AND NOT cancelled AND to_char(created_at + interval '5 hours','YYYY-MM')=$3 ORDER BY created_at DESC",
      [id, uid, monthKey()],
    )).rows;
    const steps = lessons.flatMap((l) => l.steps as any[]);
    const blocked = teacher ? false : !!(await pool.query("SELECT discipline_blocked FROM cls_members WHERE group_id=$1 AND user_id=$2", [id, uid])).rows[0]?.discipline_blocked;
    return {
      lessons,
      videoCourse: !!(await videoSourceOf(id)),
      blocked,
      graceUntil: new Date(graceUntil()),
      blockAt: BLOCK_AT,
      points: penalties.reduce((a: number, p: any) => a + p.points, 0),
      penalties,
      week: { done: steps.filter((s) => s.state === "done").length, overdue: steps.filter((s) => s.state === "overdue").length },
    };
  }));

  // Uzr: darsdan oldin ("kira olmayman") yoki keyin (yozuvni ko'rishga ruxsat so'rash).
  app.post(P + "/live/:id/excuse", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const b = z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body);
    const s = (await pool.query("SELECT * FROM cls_live_sessions WHERE id=$1", [id])).rows[0] || fail(404, "Dars topilmadi");
    const { teacher } = await membership(s.group_id, uid);
    if (teacher) fail(400, "O‘qituvchi uchun emas");
    const phase = Date.now() < new Date(s.starts_at).getTime() ? "before" : "after";
    const r = await pool.query(
      `INSERT INTO cls_excuses(session_id,user_id,phase,reason) VALUES($1,$2,$3,$4)
       ON CONFLICT(session_id,user_id) DO UPDATE SET reason=EXCLUDED.reason, phase=EXCLUDED.phase, created_at=now() WHERE cls_excuses.status='pending' RETURNING id,status`,
      [id, uid, phase, b.reason],
    );
    if (!r.rowCount) fail(409, "Bu dars bo‘yicha so‘rovingiz allaqachon ko‘rib chiqilgan");
    const staff = (await groupStaff(s.group_id)).map((x: any) => x.user_id);
    const name = (await pool.query("SELECT full_name FROM users WHERE id=$1", [uid])).rows[0]?.full_name || "O‘quvchi";
    if (staff.length) await notifyUsers(staff, s.group_id, { title: phase === "before" ? "Darsga kira olmayman" : "Yozuvga ruxsat so‘rovi", body: `${name} — ${s.title}: ${b.reason}`, path: "", ref: `excuse-${r.rows[0].id}` });
    return { status: "pending", phase };
  }));

  // Yozuvni ko'rish: 10 soniyalik bo'laklar; ≥90% ko'rilsa asosiy topshiriq ochiladi.
  app.post(P + "/live/:id/watch", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const b = z.object({ from: z.number().min(0).max(36000), to: z.number().min(0).max(36000), duration: z.number().min(1).max(36000) }).parse(req.body);
    const s = (await pool.query("SELECT * FROM cls_live_sessions WHERE id=$1", [id])).rows[0] || fail(404, "Dars topilmadi");
    const guest = await (await import("./classroom-demo")).demoWatchOk(s, uid);
    if (!guest) {
      const { teacher } = await membership(s.group_id, uid);
      if (!(await canWatch(s, uid, teacher)).ok) fail(403, "Yozuvni ko‘rishga ruxsat yo‘q");
    }
    if (b.to - b.from > 45 || b.to < b.from) return { percent: null };
    const row = (await pool.query("SELECT buckets,duration FROM cls_watch WHERE session_id=$1 AND user_id=$2", [id, uid])).rows[0];
    const set = new Set<number>(row?.buckets || []);
    for (let k = Math.floor(b.from / 10); k <= Math.floor(Math.max(b.from, b.to - 1) / 10); k++) set.add(k);
    const duration = Math.max(row?.duration || 0, Math.round(b.duration));
    const total = Math.max(1, Math.ceil(duration / 10));
    const percent = Math.min(100, Math.round(([...set].filter((k) => k < total).length / total) * 100));
    await pool.query(
      `INSERT INTO cls_watch(session_id,user_id,buckets,duration,percent) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(session_id,user_id) DO UPDATE SET buckets=EXCLUDED.buckets,duration=EXCLUDED.duration,percent=EXCLUDED.percent,updated_at=now()`,
      [id, uid, JSON.stringify([...set].sort((a, c) => a - c)), duration, percent],
    );
    return { percent };
  }));

  // Tezkor topshiriq: dars tugagach ochiladi, bitta urinish.
  app.post(P + "/groups/:id/lessons/:lessonId/quick", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), lessonId = uuid.parse(req.params.lessonId), uid = userOf(req);
    const { teacher } = await membership(id, uid);
    const quiz = (await pool.query("SELECT questions FROM cls_quick_quizzes WHERE lesson_id=$1", [lessonId])).rows[0];
    if (!quiz?.questions?.length) fail(404, "Bu darsda tezkor topshiriq yo‘q");
    const state = (await lessonStates(id, uid, teacher)).find((s) => s.id === lessonId) || fail(404, "Dars topilmadi");
    const demo = teacher ? null : await demoOf(id);
    const t = demo ? undefined : (await timings(id)).get(lessonId);
    const test = !teacher && (!!demo || (await isTestUser(uid)) || (state.unlocked && (await isOpenLesson(id, lessonId))));
    if (!teacher && !test && (!state.unlocked || !t?.quickOpens || t.quickOpens > Date.now())) fail(403, "Tezkor topshiriq dars tugagach ochiladi");
    const ab = await absentInfo(t?.sessionId || null, uid);
    if (!teacher && !test && ab.absent && ab.watched < 90) fail(403, "Darsga kirmagansiz: avval dars yozuvini oxirigacha ko‘ring, so‘ng tezkor topshiriq ochiladi");
    if (!teacher && !test && t?.sessionId && ab.watched < 90 && (await videoSourceOf(id))) fail(403, "Avval dars yozuvini oxirigacha (kamida 90%) ko‘ring, so‘ng tezkor topshiriq ochiladi");
    const {row:a,questions,layout,best,counted} = await startPaper("quick",id,lessonId,uid,quiz.questions,(_,seen,bank,source) => {
      const questions = choosePaper(bank,null,seen,source);
      return {questions,layout:makeLayout(questions)};
    });
    return {attemptId:a.id,questions:present(questions,layout),draft:a.draft,dueAt:t?.quickDue,practice:a.practice,
      attemptsMax:COUNTED,counted,bestPassed:(best ?? -1)>=QUICK_PASS};
  }));
  app.post(P + "/quick-attempts/:id/progress", requireAuth, route(async req => {
    const {answers} = answersSchema.parse(req.body);
    const r = await pool.query("UPDATE cls_quick_attempts SET draft=$3 WHERE id=$1 AND user_id=$2 AND submitted_at IS NULL",
      [uuid.parse(req.params.id),userOf(req),JSON.stringify(answers)]);
    return {saved:!!r.rowCount};
  }));
  app.post(P + "/quick-attempts/:id/submit", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const answers = answersSchema.parse(req.body).answers;
    const a = (await pool.query("SELECT * FROM cls_quick_attempts WHERE id=$1 AND user_id=$2", [id, uid])).rows[0] || fail(404, "Urinish topilmadi");
    if (a.submitted_at) fail(409, "Allaqachon yuborilgan");
    const quiz = (await pool.query("SELECT COALESCE(b.questions,q.questions) AS questions FROM cls_quick_quizzes q LEFT JOIN cls_previous_banks b ON b.lesson_id=q.lesson_id AND b.kind='quick' WHERE q.lesson_id=$1", [a.lesson_id])).rows[0] || fail(404, "Topshiriq topilmadi");
    const g = grade(a.question_snapshot ?? quiz.questions, a.layout, a.layout.map((_: unknown, i: number) => answers[i] ?? null));
    const percent = Math.round((g.score / Math.max(1, g.max)) * 100);
    if (a.practice) {
      const r = await pool.query("UPDATE cls_quick_attempts SET answers=$2,score=$3,practice_percent=$4,submitted_at=now() WHERE id=$1 AND submitted_at IS NULL", [id, JSON.stringify(answers), g.score, percent]);
      if (!r.rowCount) fail(409, "Allaqachon yuborilgan");
      return { score: g.score, max: g.max, percent, passPercent: QUICK_PASS, passed: percent >= QUICK_PASS, skip: false, review: g.review, practice: true, nextOpen: true };
    }
    const prev = (await pool.query("SELECT count(*)::int AS n, max(percent)::int AS best FROM cls_quick_attempts WHERE group_id=$1 AND lesson_id=$2 AND user_id=$3 AND submitted_at IS NOT NULL AND NOT practice", [a.group_id, a.lesson_id, uid])).rows[0];
    const r = await pool.query("UPDATE cls_quick_attempts SET answers=$2,score=$3,percent=$4,submitted_at=now() WHERE id=$1 AND submitted_at IS NULL", [id, JSON.stringify(answers), g.score, percent]);
    if (!r.rowCount) fail(409, "Allaqachon yuborilgan");
    const best = Math.max(prev.best ?? -1, percent);
    const info = attemptInfo(prev.n + 1, best, QUICK_PASS, COUNTED, stepState(prev.n, prev.best, QUICK_PASS).done);
    // Hisobli urinishda to'g'ri javoblar ko'rsatilmaydi.
    return { score: g.score, max: g.max, percent, passPercent: QUICK_PASS, passed: percent >= QUICK_PASS, skip: best >= QUICK_PASS, review: null, revise: reviewTopics(g.review), ...info };
  }));

  /* ---------- O'qituvchi ---------- */
  app.get(P + "/admin/lessons/:id/quick", requireStaff, route(async (req) => ({
    questions: (await pool.query("SELECT questions FROM cls_quick_quizzes WHERE lesson_id=$1", [uuid.parse(req.params.id)])).rows[0]?.questions || [],
  })));
  app.put(P + "/admin/lessons/:id/quick", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const b = z.object({ questions: z.array(questionSchema).max(30) }).parse(req.body);
    if (!b.questions.length) await pool.query("DELETE FROM cls_quick_quizzes WHERE lesson_id=$1", [id]);
    else await pool.query("INSERT INTO cls_quick_quizzes(lesson_id,questions) VALUES($1,$2) ON CONFLICT(lesson_id) DO UPDATE SET questions=EXCLUDED.questions, updated_at=now()", [id, JSON.stringify(b.questions)]);
    return { count: b.questions.length };
  }));

  // Davomat va uzrlar.
  app.get(P + "/admin/live/:id/marks", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const s = (await pool.query("SELECT * FROM cls_live_sessions WHERE id=$1", [id])).rows[0] || fail(404, "Dars topilmadi");
    await needGroup(s.group_id, userOf(req), "view");
    const w = sessionWindow(s);
    return {
      finalized: !!s.finalized_at,
      lessonSeconds: w.seconds,
      people: (await pool.query(
        `SELECT m.user_id, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, mk.status, mk.manual, p.seconds, p.first_seen,
                (SELECT row_to_json(e) FROM (SELECT id,reason,status,phase FROM cls_excuses e WHERE e.session_id=$1 AND e.user_id=m.user_id) e) AS excuse
           FROM cls_members m JOIN users u ON u.id=m.user_id
           LEFT JOIN cls_marks mk ON mk.session_id=$1 AND mk.user_id=m.user_id
           LEFT JOIN cls_presence p ON p.session_id=$1 AND p.user_id=m.user_id
          WHERE m.group_id=$2 AND m.status='active' ORDER BY name`,
        [id, s.group_id],
      )).rows,
    };
  }));
  app.post(P + "/admin/live/:id/mark", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const b = z.object({ userId: z.string().min(1).max(100), status: z.enum(["present", "late", "excused", "absent"]) }).parse(req.body);
    const s = (await pool.query("SELECT * FROM cls_live_sessions WHERE id=$1", [id])).rows[0] || fail(404, "Dars topilmadi");
    await needGroup(s.group_id, userOf(req));
    await setMark(s, b.userId, b.status, 0, true);
  }));
  // O'qituvchi oldindan "Uzrli" deb belgilaydi.
  app.post(P + "/admin/live/:id/excuse", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const b = z.object({ userId: z.string().min(1).max(100), reason: z.string().trim().max(500).default("") }).parse(req.body);
    const s = (await pool.query("SELECT * FROM cls_live_sessions WHERE id=$1", [id])).rows[0] || fail(404, "Dars topilmadi");
    await needGroup(s.group_id, userOf(req));
    await pool.query(
      `INSERT INTO cls_excuses(session_id,user_id,phase,reason,status,decided_by,decided_at) VALUES($1,$2,'before',$3,'approved',$4,now())
       ON CONFLICT(session_id,user_id) DO UPDATE SET status='approved', decided_by=EXCLUDED.decided_by, decided_at=now()`,
      [id, b.userId, b.reason || "O‘qituvchi belgiladi", userOf(req)],
    );
    if (s.finalized_at) await setMark(s, b.userId, "excused", 0, true);
  }));
  app.get(P + "/admin/groups/:id/excuses", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req), "view");
    return {
      excuses: (await pool.query(
        `SELECT e.*, s.title, s.starts_at, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name FROM cls_excuses e
           JOIN cls_live_sessions s ON s.id=e.session_id JOIN users u ON u.id=e.user_id LEFT JOIN cls_members m ON m.group_id=s.group_id AND m.user_id=e.user_id
          WHERE s.group_id=$1 AND e.status='pending' ORDER BY e.created_at`,
        [id],
      )).rows,
    };
  }));
  app.post(P + "/admin/excuses/:id", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const b = z.object({ approve: z.boolean() }).parse(req.body);
    const e = (await pool.query("SELECT e.*, s.group_id FROM cls_excuses e JOIN cls_live_sessions s ON s.id=e.session_id WHERE e.id=$1", [id])).rows[0] || fail(404, "So‘rov topilmadi");
    await needGroup(e.group_id, userOf(req));
    await pool.query("UPDATE cls_excuses SET status=$2, decided_by=$3, decided_at=now() WHERE id=$1", [id, b.approve ? "approved" : "rejected", userOf(req)]);
    const s = (await pool.query("SELECT * FROM cls_live_sessions WHERE id=$1", [e.session_id])).rows[0];
    const mark = (await pool.query("SELECT status FROM cls_marks WHERE session_id=$1 AND user_id=$2", [s.id, e.user_id])).rows[0]?.status;
    if (b.approve && s.finalized_at && mark !== "present" && mark !== "late") await setMark(s, e.user_id, "excused", 0, true);
    if (!b.approve && mark === "pending") await setMark(s, e.user_id, "absent", 0);
    await notifyUsers([e.user_id], e.group_id, {
      title: b.approve ? "So‘rovingiz qabul qilindi" : "So‘rovingiz rad etildi",
      body: b.approve ? `${s.title}: dars uzrli deb belgilandi, yozuv ochiq.` : `${s.title}: o‘qituvchi so‘rovni rad etdi.`,
      path: "darslar",
      ref: `excuse-decided-${id}`,
    });
  }));

  // Jarima ballari: ko'rinish, qo'lda (chat odobi) qo'shish, bekor qilish.
  app.get(P + "/admin/groups/:id/discipline", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req), "view");
    const month = monthKey();
    return {
      month,
      graceUntil: new Date(graceUntil()),
      blockAt: BLOCK_AT,
      students: (await pool.query(
        `SELECT m.user_id, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, m.discipline_blocked AS blocked,
                COALESCE((SELECT sum(points) FROM cls_penalties p WHERE p.group_id=m.group_id AND p.user_id=m.user_id AND NOT p.cancelled AND to_char(p.created_at + interval '5 hours','YYYY-MM')=$2),0)::int AS points,
                (SELECT COALESCE(json_agg(row_to_json(x) ORDER BY x.created_at DESC),'[]') FROM (SELECT id,points,kind,note,created_at FROM cls_penalties p WHERE p.group_id=m.group_id AND p.user_id=m.user_id AND NOT p.cancelled AND to_char(p.created_at + interval '5 hours','YYYY-MM')=$2) x) AS items
           FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.status='active' ORDER BY points DESC, name`,
        [id, month],
      )).rows,
    };
  }));
  app.post(P + "/admin/groups/:id/penalties", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req));
    const b = z.object({ userId: z.string().min(1).max(100), note: z.string().trim().min(3).max(300) }).parse(req.body);
    const ok = await addPenalty(id, b.userId, "conduct", `conduct-${Date.now()}`, b.note);
    if (!ok) fail(409, "Bu guruhda jarima ballari o‘chirilgan");
    return { preview: ok === "preview" };
  }));
  // 12 balldan keyingi avtomatik blokni ochish (yoki qo'lda yopish).
  app.post(P + "/admin/groups/:id/members/:userId/discipline", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id), userId = z.string().min(1).max(100).parse(req.params.userId);
    const { group } = await needGroup(id, userOf(req));
    const b = z.object({ blocked: z.boolean() }).parse(req.body);
    const m = (await pool.query("UPDATE cls_members SET discipline_blocked=$3 WHERE group_id=$1 AND user_id=$2 AND status='active' RETURNING user_id", [id, userId, b.blocked])).rows[0] || fail(404, "O‘quvchi topilmadi");
    await notifyUsers([m.user_id], id, b.blocked
      ? { title: "Darslar vaqtincha yopildi", body: `${group.name}: intizom sababli darslar vaqtincha yopildi. O‘qituvchingizga yozing.`, path: "intizom", ref: `dblock-${id}-${userId}-${Date.now()}`, urgent: true }
      : { title: "Darslar yana ochildi", body: `${group.name}: o‘qituvchi blokni ochdi. Darslarga qatnashing va topshiriqlarni o‘z vaqtida bajaring.`, path: "darslar", ref: `dunblock-${id}-${userId}-${Date.now()}` });
    return { blocked: b.blocked };
  }));
  app.delete(P + "/admin/penalties/:id", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    const p = (await pool.query("SELECT group_id FROM cls_penalties WHERE id=$1", [id])).rows[0] || fail(404, "Ball topilmadi");
    await needGroup(p.group_id, userOf(req));
    await pool.query("UPDATE cls_penalties SET cancelled=true WHERE id=$1", [id]);
  }));

  // O'qituvchi cheklisti: o'quvchilar × darslar.
  app.get(P + "/admin/groups/:id/checklist", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req), "view");
    const members = (await pool.query("SELECT m.user_id, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.status='active' ORDER BY name", [id])).rows;
    const rows = [];
    let lessons: any[] = [];
    for (const m of members) {
      const flow = await lessonFlow(id, m.user_id, false);
      if (!lessons.length) lessons = flow.filter((l) => l.unlocked).map((l) => ({ id: l.id, position: l.position, title: l.title }));
      const cells = flow.filter((l) => l.unlocked).map((l) => {
        const st = (l.steps as any[]).map((s) => s.state);
        return st.includes("overdue") ? "overdue" : st.length && st.every((x) => x === "done") ? "done" : "todo";
      });
      rows.push({ userId: m.user_id, name: m.name, cells, overdue: cells.filter((c) => c === "overdue").length });
    }
    rows.sort((a, b) => b.overdue - a.overdue || a.name.localeCompare(b.name));
    return { lessons, rows };
  }));

  // O'quvchi ko'zi bilan: tanlangan o'quvchining darslar oqimi va har darsdagi topshiriqlar zanjiri (faqat ko'rish).
  // Shikoyatlarni tekshirish uchun — o'quvchi hisobiga kirmasdan, u nimani ochiq/yopiq ko'rayotganini ko'rsatadi.
  app.get(P + "/admin/groups/:id/members/:userId/flow", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id), userId = z.string().min(1).max(100).parse(req.params.userId);
    await needGroup(id, userOf(req), "view");
    const m = (await pool.query("SELECT COALESCE(NULLIF(m.display_name,''),u.full_name) AS name FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.user_id=$2", [id, userId])).rows[0];
    if (!m) throw new ClassError(404, "O‘quvchi bu guruhda emas");
    const flow = await lessonFlow(id, userId, false);
    const lessons = [];
    for (const l of flow) lessons.push({ ...l, chain: l.unlocked ? await lessonChain(id, l.id, userId) : [] });
    return { name: m.name, lessons };
  }));

  /** O'quvchining batafsil natijalari: har dars bo'yicha har topshiriq bali, bajarilmaganlari (havola bilan) va jarima ballari sababi bilan. */
  app.get(P + "/groups/:id/results/detail", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    await membership(id, uid);
    const flow = await lessonFlow(id, uid, false);
    const lessons = [];
    let todo = 0;
    // Og'zaki vazifalar: har vazifaning oxirgi yuborilgani — holati, bahosi, ustoz izohi (ustoz nomi bilan), ruxsat berilgan dalil.
    const subs = new Map<string, any>(
      (
        await pool.query(
          `SELECT DISTINCT ON (s.task_id) s.id, s.task_id, s.status, s.score, s.comment, s.graded_at, s.created_at, s.approved_by, a.full_name AS teacher_name,
                  s.integrity, s.integrity_shared, (s.video_key IS NOT NULL AND s.video_deleted_at IS NULL) AS has_video,
                  (s.audio_key IS NOT NULL AND s.sampled IS NULL) AS has_audio, t.max_score
             FROM cls_submissions s JOIN cls_tasks t ON t.id=s.task_id LEFT JOIN users a ON a.id=s.approved_by
            WHERE s.group_id=$1 AND s.user_id=$2 AND s.status IN ('submitted','graded','returned')
            ORDER BY s.task_id, s.created_at DESC`,
          [id, uid],
        )
      ).rows.map((r: any) => [r.task_id, r]),
    );
    const oralOf = (taskId: string) => {
      const r = subs.get(taskId);
      if (!r) return null;
      const shared = r.integrity_shared && r.integrity?.suspicious && r.has_video;
      return {
        id: r.id, status: r.status as "submitted" | "graded" | "returned",
        score: r.status === "graded" ? r.score : null, max: r.max_score,
        comment: r.status === "submitted" ? "" : String(r.comment || ""),
        gradedAt: r.graded_at, sentAt: r.created_at,
        teacher: r.approved_by ? { id: r.approved_by, name: r.teacher_name || "Ustoz" } : null,
        hasVideo: !!r.has_video, hasAudio: !!r.has_audio,
        evidence: shared ? { summary: String(r.integrity.summary || ""), frames: (r.integrity.frames || []).map((f: any) => ({ n: f.n, t: f.t, reason: f.reason })) } : null,
      };
    };
    for (const l of flow as any[]) {
      if (!l.unlocked) continue;
      const chain = await lessonChain(id, l.id, uid);
      const steps = l.steps as any[];
      const live = steps.find((x) => x.key === "live"), watch = steps.find((x) => x.key === "watch"), main = steps.find((x) => x.key === "main");
      const items = chain.map((c) => {
        const state = c.done ? (c.passed || c.kind === "task" ? "done" : "low") : c.open ? "todo" : "locked";
        if (state === "todo") todo++;
        return {
          key: c.key, kind: c.kind, title: c.title, best: c.best, pass: c.pass, attempts: c.counted, max: c.max, state,
          ...(c.kind === "task" ? { oral: oralOf(c.key.slice(5)) } : {}),
          // Qayerdan o'tadi: tezkor va asosiy test — o'z sahifasi; qolganlari dars sahifasida.
          to: c.kind === "quick" ? `tezkor/${l.id}` : c.kind === "main" ? `test/${l.id}` : `dars/${l.id}`,
        };
      });
      const scored = items.filter((i) => i.best !== null && i.best !== undefined);
      lessons.push({
        id: l.id, position: l.position, title: l.title, kind: l.kind,
        live: live ? { state: live.state, mark: live.mark || null } : null,
        watch: watch ? { state: watch.state, percent: watch.percent ?? null, video: !!watch.video, skipped: !!watch.skipped } : null,
        due: main?.dueAt || null, overdue: steps.some((x) => x.state === "overdue"),
        average: scored.length ? Math.round(scored.reduce((n, i) => n + Number(i.best), 0) / scored.length) : null,
        done: items.filter((i) => i.state === "done" || i.state === "low").length, total: items.length,
        items,
      });
    }
    const pen = (await pool.query(
      "SELECT id, points, kind, ref, note, cancelled, created_at FROM cls_penalties WHERE group_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 200",
      [id, uid],
    )).rows;
    const byId = new Map((flow as any[]).map((l) => [l.id, l]));
    const sessions = new Map<string, string>(
      (await pool.query("SELECT id::text, lesson_id FROM cls_live_sessions WHERE group_id=$1 AND lesson_id IS NOT NULL", [(await videoSourceOf(id)) || id])).rows.map((r: any) => [r.id, r.lesson_id]),
    );
    const penalties = pen.map((p: any) => {
      const u = String(p.ref || "").match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
      const l = u ? byId.get(u) || byId.get(sessions.get(u) || "") : null;
      return { id: Number(p.id), points: p.points, reason: PREVIEW[p.kind] || p.kind, note: p.note || null, cancelled: p.cancelled, at: p.created_at, lesson: l ? { id: l.id, position: l.position, title: l.title } : null };
    });
    // So'nggi og'zaki baholar (10 kun ichida), eng yangisi birinchi.
    const recent = lessons
      .flatMap((l: any) => l.items.filter((i: any) => i.oral?.status === "graded").map((i: any) => ({ lessonId: l.id, lessonTitle: l.title, title: i.title, ...i.oral })))
      .filter((r: any) => r.gradedAt && Date.now() - new Date(r.gradedAt).getTime() < 10 * 86400e3)
      .sort((a: any, b: any) => new Date(b.gradedAt).getTime() - new Date(a.gradedAt).getTime())
      .slice(0, 5)
      .map((r: any) => ({ id: r.id, lessonId: r.lessonId, lessonTitle: r.lessonTitle, title: r.title, score: r.score, max: r.max, gradedAt: r.gradedAt }));
    return {
      lessons: lessons.reverse(),
      recent,
      todo,
      penalties,
      penaltyTotal: penalties.filter((p) => !p.cancelled).reduce((n, p) => n + p.points, 0),
      monthPoints: await monthPoints(id, uid),
    };
  }));

  // O'qituvchi hisoboti: tanlangan dars bo'yicha har o'quvchi — davomat, tezkor, asosiy test, qismlar, vazifalar, jarima; umumiy reyting.
  app.get(P + "/admin/groups/:id/report", requireStaff, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await needGroup(id, userOf(req), "view");
    const members = (await pool.query("SELECT m.user_id, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.status='active' ORDER BY name", [id])).rows;
    const flows = await Promise.all(members.map(async (m: any) => ({ m, flow: await lessonFlow(id, m.user_id, false) })));
    const lessons = (await lessonStates(id, userOf(req), true)).map((l) => ({ id: l.id, position: l.position, title: l.title, kind: l.kind, opened: flows.some((f) => f.flow.find((x) => x.id === l.id)?.unlocked) }));
    const wanted = typeof req.query.lessonId === "string" ? uuid.parse(req.query.lessonId) : null;
    const lesson = (wanted && lessons.find((l) => l.id === wanted)) || [...lessons].reverse().find((l) => l.opened) || lessons[0] || null;
    const pen = lesson
      ? new Map<string, number>((await pool.query(
          `SELECT p.user_id, sum(p.points)::int AS n FROM cls_penalties p WHERE p.group_id=$1 AND NOT p.cancelled
              AND (p.ref=$2 OR p.ref IN (SELECT s.id::text FROM cls_live_sessions s WHERE s.group_id=$1 AND s.lesson_id=$2::uuid)) GROUP BY p.user_id`,
          [id, lesson.id],
        )).rows.map((r: any) => [r.user_id, r.n]))
      : new Map<string, number>();
    const rows = lesson
      ? flows.map(({ m, flow }) => {
          const l = flow.find((x) => x.id === lesson.id)!;
          const step = (k: string) => (l.steps as any[]).find((x) => x.key === k) || null;
          const live = step("live"), quick = step("quick"), watch = step("watch"), main = step("main");
          const states = (l.steps as any[]).map((x) => x.state);
          return {
            userId: m.user_id, name: m.name, unlocked: l.unlocked,
            mark: live?.mark || null, quick: quick ? quick.percent : null, watched: watch ? watch.percent : null,
            main: main ? main.best : null, parts: main?.parts || null, tasks: main?.tasks || null,
            status: !l.unlocked ? "locked" : states.length && states.every((x) => x === "done") ? "done" : states.includes("overdue") ? "overdue" : "todo",
            penalties: pen.get(m.user_id) || 0,
          };
        })
      : [];
    const order = { overdue: 0, todo: 1, locked: 2, done: 3 } as Record<string, number>;
    rows.sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));
    const ranking = (await leaderboard(id)).map((r: any) => ({ rank: r.rank, userId: r.user_id, name: r.name, points: r.points, done: r.done, penalties: r.penalties, sections: r.sections }));
    const keys = await courseSections(id);
    return { lessons, lesson, rows, ranking, sections: SECTIONS.filter((x) => keys.includes(x.key)) };
  }));

  // Topshirish statistikasi: tanlangan dars (tartib raqami bo'yicha — har guruhning o'z kursidagi shu dars) bo'yicha
  // har o'quvchi to'liq / chala / urinib ko'rib yubormagan / umuman topshirmagan; eng yaxshi natijalar. groupId=all — barcha guruhlarim.
  app.get(P + "/admin/submission-stats", requireStaff, route(async (req) => {
    const me = userOf(req);
    const { myGroups } = await import("./classroom-staff");
    const mine = (await myGroups(me)).map((g) => g.id);
    const students = mine.length
      ? (await pool.query("SELECT id, name, course_id FROM cls_groups WHERE id = ANY($1::uuid[]) AND audience='students' ORDER BY name", [mine])).rows
      : [];
    const want = typeof req.query.groupId === "string" && req.query.groupId !== "all" ? uuid.parse(req.query.groupId) : null;
    const groups = want ? students.filter((g: any) => g.id === want) : students;
    if (want && !groups.length) throw new ClassError(404, "Guruh topilmadi");
    // Darslar ro'yxati (tartib raqami bo'yicha) — tanlangan guruh(lar) kurslaridan.
    const lessonRows = groups.length
      ? (await pool.query("SELECT id, course_id, position, title FROM cls_lessons WHERE course_id = ANY($1::uuid[]) ORDER BY position", [[...new Set(groups.map((g: any) => g.course_id))]])).rows
      : [];
    const positions = [...new Set(lessonRows.map((l: any) => l.position as number))].sort((a, b) => a - b);
    const out: any[] = [];
    let picked = Number(req.query.position) || 0;
    // Har guruhning dars holati (ochilganmi) — o'qituvchi ko'rinishida.
    const opened = new Map<string, Set<number>>();
    for (const g of groups) {
      const st = await lessonStates(g.id, me, true);
      opened.set(g.id, new Set(st.filter((x) => x.opens_at !== null && new Date(x.opens_at).getTime() <= Date.now()).map((x) => x.position)));
    }
    if (!picked) {
      // Sukut: hamma guruhda ochilgan eng oxirgi dars.
      const common = positions.filter((p) => groups.some((g: any) => opened.get(g.id)?.has(p)));
      picked = common.length ? common[common.length - 1] : positions[0] || 1;
    }
    for (const g of groups) {
      const lesson = lessonRows.find((l: any) => l.course_id === g.course_id && l.position === picked);
      if (!lesson) {
        out.push({ id: g.id, name: g.name, lesson: null, rows: [] });
        continue;
      }
      const members = (await pool.query(
        `SELECT m.user_id, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name, COALESCE(m.phone,u.phone) AS phone
           FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 AND m.status='active' AND NOT COALESCE(u.is_test,false) ORDER BY name`,
        [g.id],
      )).rows;
      const hasQuiz = !!(await pool.query("SELECT 1 FROM cls_quizzes WHERE lesson_id=$1", [lesson.id])).rowCount;
      const tried = new Set((await pool.query(
        `SELECT user_id FROM cls_attempts WHERE group_id=$1 AND lesson_id=$2
         UNION SELECT user_id FROM cls_quick_attempts WHERE group_id=$1 AND lesson_id=$2
         UNION SELECT a.user_id FROM cls_part_attempts a JOIN cls_parts p ON p.id=a.part_id WHERE a.group_id=$1 AND p.lesson_id=$2
         UNION SELECT s.user_id FROM cls_submissions s JOIN cls_tasks t ON t.id=s.task_id WHERE s.group_id=$1 AND t.lesson_id=$2`,
        [g.id, lesson.id],
      )).rows.map((r: any) => r.user_id));
      // Og'zaki vazifalar: o'qituvchi tasdiqlagan baholar o'rtachasi (%).
      const oralScore = new Map<string, number>((await pool.query(
        `SELECT s.user_id, round(avg(s.final_percent))::int AS p FROM cls_submissions s JOIN cls_tasks t ON t.id=s.task_id
          WHERE s.group_id=$1 AND t.lesson_id=$2 AND s.status='graded' AND s.final_percent IS NOT NULL GROUP BY s.user_id`,
        [g.id, lesson.id],
      )).rows.map((r: any) => [r.user_id, r.p]));
      const rows = [];
      for (const m of members) {
        const flow = await lessonFlow(g.id, m.user_id, false);
        const l = flow.find((x) => x.id === lesson.id);
        if (!l) continue;
        const step = (k: string) => (l.steps as any[]).find((x) => x.key === k) || null;
        const quick = step("quick"), main = step("main");
        const parts = main?.parts || { total: 0, done: 0 }, tasks = main?.tasks || { total: 0, done: 0 };
        const total = (quick ? 1 : 0) + (hasQuiz ? 1 : 0) + parts.total + tasks.total;
        const done = (quick && quick.percent !== null ? 1 : 0) + (hasQuiz && main?.best !== null && main?.best !== undefined ? 1 : 0) + parts.done + tasks.done;
        const scores = [quick?.percent, hasQuiz ? main?.best : null].filter((v) => typeof v === "number") as number[];
        const status = total > 0 && done >= total ? "full" : done > 0 ? "partial" : tried.has(m.user_id) ? "tried" : "none";
        rows.push({
          userId: m.user_id, name: m.name, phone: m.phone, status, done, total,
          quick: quick ? quick.percent : undefined, test: hasQuiz ? main?.best ?? null : undefined,
          parts: parts.total ? parts : undefined, tasks: tasks.total ? tasks : undefined,
          score: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null,
          oralScore: oralScore.get(m.user_id) ?? null,
          overdue: (l.steps as any[]).some((x) => x.state === "overdue"),
        });
      }
      out.push({ id: g.id, name: g.name, lesson: { id: lesson.id, position: lesson.position, title: lesson.title, opened: opened.get(g.id)?.has(lesson.position) || false }, rows });
    }
    const lessons = positions.map((p) => ({
      position: p,
      titles: groups.map((g: any) => lessonRows.find((l: any) => l.course_id === g.course_id && l.position === p)?.title).filter(Boolean),
      opened: groups.some((g: any) => opened.get(g.id)?.has(p)),
    }));
    return { position: picked, lessons, groups: out, allGroups: students.map((g: any) => ({ id: g.id, name: g.name })) };
  }));

}
