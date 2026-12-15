// Dars topshiriqlari zanjiri: topshiriqlar navbat bilan ochiladi.
// • Har bir test (tezkor, asosiy, qo'shimcha qismlar, so'zlar, tinglash): 3 ta hisobli urinish — eng yaxshisi baho.
//   Hisobli urinishlarda faqat ball ko'rsatiladi (to'g'ri javoblar yo'q); 3 tadan keyin — mashq: cheksiz,
//   natija hisoblanmaydi, to'g'ri javoblar ko'rsatiladi.
// • Keyingi topshiriq ochiladi: o'tish bali (80%) olinsa yoki 3 hisobli urinish tugasa (bu holda 1 jarima balli).
// • Og'zaki videolar zanjir oxirida: bittasi yuborilgach keyingisi ochiladi.
// O'qituvchi, sinov hisobi (O'quvchi rejimi) va sinov havolasi uchun zanjir qulflanmaydi.
import { pool } from "./db";
import { PREVIEW_OK, demoOf, isTestUser } from "./classroom";

export const COUNTED = 3;
export const QUICK_PASS = 80;

export type ChainStep = {
  key: string; // quick | main | part:<id> | task:<id>
  /** Oraliq nazorat og'zaki savoli (bir nechta savoldan bittasi). */
  pool?: boolean;
  title: string;
  kind: "quick" | "main" | "part" | "task";
  counted: number;
  max: number;
  best: number | null;
  pass: number;
  passed: boolean;
  exhausted: boolean; // 3 hisobli urinish tugagan, o'tilmagan
  done: boolean;
  open: boolean;
};

/** Hisobli urinishlardan keyingi holat (javob qaytarishda ishlatiladi). */
export const stepState = (counted: number, best: number | null, pass: number, max = COUNTED) => {
  const passed = best !== null && best >= pass;
  const exhausted = !passed && counted >= max;
  return { passed, exhausted, done: passed || exhausted, left: Math.max(0, max - counted) };
};

/** Og'zaki vazifalar tartibi: «Savol-javob 1..3» raqami bo'yicha, keyin qolganlari (masalan, iboralar bilan gapirish). */
export const taskOrder = (a: { title: string; mode?: string | null }, b: { title: string; mode?: string | null }) => {
  const k = (t: { title: string; mode?: string | null }) => {
    const m = /^Savol-javob\s+(\d+)/i.exec(t.title || "");
    return m ? [0, Number(m[1]), ""] : [t.mode === "speak" ? 2 : 1, 0, t.title || ""];
  };
  const x = k(a), y = k(b);
  return (x[0] as number) - (y[0] as number) || (x[1] as number) - (y[1] as number) || String(x[2]).localeCompare(String(y[2]));
};

export async function chainBypass(groupId: string, userId: string, teacher: boolean) {
  return teacher || (await isTestUser(userId)) || !!(await demoOf(groupId));
}

export async function lessonChain(groupId: string, lessonId: string, userId: string, bypass = false): Promise<ChainStep[]> {
  const lesson = (await pool.query("SELECT pass_percent FROM cls_lessons WHERE id=$1", [lessonId])).rows[0];
  if (!lesson) return [];
  const steps: Omit<ChainStep, "open">[] = [];
  const add = (key: string, kind: ChainStep["kind"], title: string, counted: number, best: number | null, pass: number, max = COUNTED) => {
    const s = stepState(counted, best, pass, max);
    steps.push({ key, kind, title, counted, max, best, pass, passed: s.passed, exhausted: s.exhausted, done: s.done });
  };

  const quick = (await pool.query(
    `SELECT (SELECT count(*) FROM cls_quick_attempts a WHERE a.group_id=$1 AND a.lesson_id=$2 AND a.user_id=$3 AND a.submitted_at IS NOT NULL AND NOT a.practice)::int AS counted,
            (SELECT max(percent) FROM cls_quick_attempts a WHERE a.group_id=$1 AND a.lesson_id=$2 AND a.user_id=$3 AND a.submitted_at IS NOT NULL)::int AS best
       FROM cls_quick_quizzes q WHERE q.lesson_id=$2 AND jsonb_array_length(q.questions)>0`,
    [groupId, lessonId, userId],
  )).rows[0];
  if (quick) add("quick", "quick", "Tezkor topshiriq", quick.counted, quick.best, QUICK_PASS);

  const main = (await pool.query(
    `SELECT q.max_attempts,
            (SELECT count(*) FROM cls_attempts a WHERE a.group_id=$1 AND a.lesson_id=$2 AND a.user_id=$3 AND a.submitted_at IS NOT NULL AND NOT a.practice)::int AS counted,
            (SELECT max(effective_percent) FROM cls_attempts a WHERE a.group_id=$1 AND a.lesson_id=$2 AND a.user_id=$3 AND a.submitted_at IS NOT NULL)::int AS best
       FROM cls_quizzes q WHERE q.lesson_id=$2`,
    [groupId, lessonId, userId],
  )).rows[0];
  if (main) add("main", "main", "Asosiy test", main.counted, main.best, lesson.pass_percent, Math.min(COUNTED, main.max_attempts || COUNTED));

  const parts = (await pool.query(
    `SELECT p.id,p.kind,p.title,p.pass_percent,p.max_attempts,p.data->>'section' AS section,
            (SELECT count(*) FROM cls_part_attempts a WHERE a.part_id=p.id AND a.group_id=$2 AND a.user_id=$3 AND a.submitted_at IS NOT NULL AND NOT a.practice)::int AS counted,
            (SELECT max(a.percent) FROM cls_part_attempts a WHERE a.part_id=p.id AND a.group_id=$2 AND a.user_id=$3 AND a.submitted_at IS NOT NULL)::int AS best
       FROM cls_parts p WHERE p.lesson_id=$1 AND ${PREVIEW_OK("p", "$2", "$3")} ORDER BY p.position, p.created_at`,
    [lessonId, groupId, userId],
  )).rows;
  const allTasks = (await pool.query(
    `SELECT t.id,t.title,t.mode,t.pool,
            EXISTS(SELECT 1 FROM cls_submissions s WHERE s.task_id=t.id AND s.group_id=$2 AND s.user_id=$3 AND s.status IN ('submitted','graded','returned')) AS sent
       FROM cls_tasks t WHERE t.lesson_id=$1`,
    [lessonId, groupId, userId],
  )).rows.sort(taskOrder);
  // Oraliq nazorat: og'zaki savollar to'plamidan o'quvchiga bittasi — zanjirda bitta qadam.
  const tasks = allTasks.filter((t: any) => !t.pool);
  const pooled = allTasks.filter((t: any) => t.pool);
  if (pooled.length) {
    const pick = (await pool.query("SELECT task_id FROM cls_task_picks WHERE lesson_id=$1 AND group_id=$2 AND user_id=$3", [lessonId, groupId, userId])).rows[0];
    const sent = pooled.find((t: any) => t.sent);
    const rep = sent || pooled.find((t: any) => t.id === pick?.task_id) || pooled[0];
    tasks.push({ ...rep, title: "Og‘zaki savol", sent: !!sent, pool: true });
  }
  const part = (p: any) => add(`part:${p.id}`, "part", p.title, p.counted, p.best, p.pass_percent, Math.min(COUNTED, p.max_attempts || COUNTED));
  const task = (t: any) => steps.push({ key: `task:${t.id}`, kind: "task", title: t.title, counted: t.sent ? 1 : 0, max: 1, best: null, pass: 0, passed: t.sent, exhausted: false, done: t.sent, ...(t.pool ? { pool: true } : {}) });

  // Tartib o'quvchi sahifasidagi bo'limlar tartibi bilan bir xil.
  if (parts.some((p: any) => p.section)) {
    // B1: sarf-nahv → matn (tushunish, matn testi, matn so'zlari) → og'zaki savol-javoblar → iboralar → gapirish → tinglash
    parts.filter((p: any) => p.section === "grammar" && p.kind !== "listening").forEach(part);
    parts.filter((p: any) => p.section === "text" && p.kind !== "vocab" && p.kind !== "listening").forEach(part);
    parts.filter((p: any) => p.section === "text" && p.kind === "vocab").forEach(part);
    tasks.filter((t: any) => t.mode !== "speak").forEach(task);
    parts.filter((p: any) => p.section === "iboralar" && p.kind === "vocab").forEach(part);
    tasks.filter((t: any) => t.mode === "speak").forEach(task);
    parts.filter((p: any) => p.kind === "listening").forEach(part);
    // Bo'limsiz qolganlari (bo'lsa) — oxirida
    parts.filter((p: any) => !p.section && p.kind !== "listening").forEach(part);
  } else {
    // A1: mustahkamlash, tarjima → so'zlar → tinglash → og'zaki videolar
    parts.filter((p: any) => p.kind !== "vocab" && p.kind !== "listening").forEach(part);
    parts.filter((p: any) => p.kind === "vocab").forEach(part);
    parts.filter((p: any) => p.kind === "listening").forEach(part);
    tasks.forEach(task);
  }
  let prev = true;
  return steps.map((s) => {
    const open = bypass || prev;
    prev = prev && s.done;
    return { ...s, open };
  });
}

/** Zanjirda shu qadam ochiqmi? Yopiq bo'lsa — sabab matni. */
export async function chainGate(groupId: string, lessonId: string, userId: string, key: string, teacher: boolean): Promise<string | null> {
  if (await chainBypass(groupId, userId, teacher)) return null;
  const steps = await lessonChain(groupId, lessonId, userId);
  const i = steps.findIndex((s) => s.key === key);
  if (i < 0 || steps[i].open) return null;
  const blocker = steps.slice(0, i).find((s) => !s.done)!;
  return `Avval «${blocker.title}» topshirig‘ini bajaring: ${blocker.kind === "task" ? "videoni yuboring" : `${blocker.pass}% oling yoki ${blocker.max} ta urinishni ishlating`}.`;
}

/** Hisobli urinish yuborilgandan keyingi javob qismi (o'quvchiga xabarlar uchun). */
export function attemptInfo(counted: number, best: number | null, pass: number, max: number, wasDone: boolean) {
  const s = stepState(counted, best, pass, max);
  return {
    counted,
    attemptsMax: max,
    left: s.left,
    best,
    passedNow: s.passed && !wasDone,
    bestPassed: s.passed,
    exhausted: s.exhausted,
    nextOpen: s.done,
    penalty: s.exhausted && !wasDone,
  };
}
