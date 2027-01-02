import { choosePaper, startPaper, paperSize } from "./classroom-bank";
// A1 kursi (kitob asosidagi darslar): asosiy topshiriqning qo'shimcha qismlari, so'z boyligi, ovoz va import.
// • Qism (cls_parts): kind "quiz" — mustahkamlash yoki tarjima testi (savollar data.questions da);
//   kind "vocab" — so'zlar (data.words). O'quvchi avval so'zlarni yodlaydi, keyin so'z imtihoni ochiladi.
// • Har urinishda savollar to'liq nusxasi (va tartibi) urinishning o'zida saqlanadi: to'g'ri javob o'quvchiga
//   yuborilmaydi, tekshiruv faqat serverda.
// • kind "listening" — tinglash testi: data.sections (dialog, monolog: audio xeshi + savollar soni) va
//   data.questions (hamma savollar audio tartibida). previewOnly — faqat sinov hisobi (O'quvchi rejimi) va
//   o'qituvchilarga ko'rinadi; oddiy o'quvchiga ham, dars jarayoniga ham hisoblanmaydi.
// • Ovoz: so'zlar, namunaviy gaplar va og'zaki matn gaplari ElevenLabs'dagi klon ovozda BIR MARTA yaratiladi va
//   omborda saqlanadi (cls_tts). Kalit sozlanmagan bo'lsa 503 — sayt brauzer ovoziga o'tadi.
// • Sinov hisobi (users.is_test) o'z natijalarini tozalab, darsni boshidan sinab ko'ra oladi.
// • Import: kurs darsini tayyor kontent bilan yaratadi yoki yangilaydi (source_key bo'yicha). Kitob matni bu ochiq
//   repoda saqlanmaydi — uni sayt serveri yopiq repodan yuboradi.
import type { Express, Request } from "express";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { isOpenLesson } from "./open-month";
import { hashPassword, requireAuth } from "./auth";
import { platformKeyMatches } from "./platform-bridge";
import { classStore } from "./class-storage";
import { COUNTED, QUICK_PASS, attemptInfo, chainGate, stepState } from "./classroom-chain";
import { ClassError, PREVIEW_OK, reviewTopics, answersSchema, grade, inviteCode, isGuest, isTestUser, lessonStates, makeLayout, membership, needCourse, practiceOpen, present, questionSchema, requireStaff, route, uuid } from "./classroom";
import { mainGate } from "./classroom-flow";

const P = "/api/platform/class";
const userOf = (req: Request) => String(req.session.userId);
const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};

export const wordSchema = z.object({
  ar: z.string().trim().min(1).max(200),
  plural: z.string().trim().max(200).optional().default(""),
  uz: z.string().trim().min(1).max(200),
  exAr: z.string().trim().max(500).optional().default(""),
  exUz: z.string().trim().max(500).optional().default(""),
  /** Arabcha ta'rif (التعريف). */
  def: z.string().trim().max(500).optional().default(""),
  defUz: z.string().trim().max(500).optional().default(""),
  /** Rasm: bazadagi xesh (import paytida imageData'dan yaratiladi). */
  img: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  imageData: z.string().max(400_000).optional(),
});
/** Dars sahifasidagi bo'lim (B1): grammar — sarf va nahv, text — matn, iboralar — iboralar kitobi. Bo'lmasa — A1 tartibi. */
const partExtra = {
  section: z.enum(["grammar", "text", "iboralar"]).optional(),
  /** Qisqa yo'l-yo'riq (o'zbekcha), qism boshida ko'rsatiladi. */
  intro: z.string().trim().max(1000).optional(),
};
const partSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("quiz"),
    title: z.string().trim().min(1).max(200),
    passPercent: z.number().int().min(0).max(100).default(80),
    maxAttempts: z.number().int().min(1).max(20).default(1).transform(() => 1),
    questions: z.array(questionSchema).min(1).max(100),
    ...partExtra,
    /** O'qish matni (arabcha): savollar ustida ko'rsatiladi (matnni tushunish, matn testi). */
    text: z.string().trim().max(8000).optional(),
    textTitle: z.string().trim().max(200).optional(),
  }),
  z.object({
    kind: z.literal("listening"),
    title: z.string().trim().min(1).max(200),
    passPercent: z.number().int().min(0).max(100).default(80),
    maxAttempts: z.number().int().min(1).max(20).default(1).transform(() => 1),
    /** Har audio necha marta eshittiriladi (Milliy sertifikatdagidek — 2). */
    plays: z.number().int().min(1).max(5).default(2),
    previewOnly: z.boolean().default(false),
    sections: z.array(z.object({
      title: z.string().trim().min(1).max(120),
      /** Import paytida audioData (mp3, base64) omborga yoziladi va audio xeshiga aylanadi. */
      audio: z.string().regex(/^[a-f0-9]{40}$/).optional(),
      audioData: z.string().max(6_000_000).optional(),
      questions: z.array(questionSchema).min(1).max(30),
    })).min(1).max(4),
    ...partExtra,
  }),
  z.object({
    kind: z.literal("vocab"),
    title: z.string().trim().min(1).max(200),
    passPercent: z.number().int().min(0).max(100).default(80),
    maxAttempts: z.number().int().min(1).max(20).default(1).transform(() => 1),
    words: z.array(wordSchema).min(4).max(80),
    /** Tayyor video darslar (YouTube): "words" — so'zlar (ixtiyoriy ko'rish), "qa" — savol-javob. */
    videos: z.array(z.object({ id: z.enum(["words", "qa"]), title: z.string().trim().min(1).max(120), youtube: z.string().regex(/^[\w-]{6,20}$/), ratio: z.string().regex(/^\d{2,4}\/\d{2,4}$/).optional() })).max(4).default([]),
    /** Qo'llanmadagi tayyor so'z testi. Bo'lsa imtihon shu savollardan (+ ta'rif savollari) tuziladi. */
    exam: z.array(questionSchema).max(100).default([]),
    ...partExtra,
    /** Test vaqti: har savolga necha soniya (standart 10; iboralar kabi uzun savollar uchun ko'proq). */
    seconds: z.number().int().min(5).max(90).optional(),
  }),
]);

/* ---------------- So'z imtihoni savollari ---------------- */
function pick<T>(list: T[], n: number, not: T) {
  const pool = list.filter((x) => x !== not);
  const out: T[] = [];
  while (out.length < n && pool.length) out.push(pool.splice(randomInt(pool.length), 1)[0]);
  return out;
}
/** Har so'zga bitta savol: arabcha → ma'no, ma'no → arabcha yoki birlik → ko'plik (navbatma-navbat, tasodifiy). */
export function vocabQuestions(words: z.infer<typeof wordSchema>[], only?: "def") {
  const uz = [...new Set(words.map((w) => w.uz))];
  const ar = [...new Set(words.map((w) => w.ar))];
  const plurals = [...new Set(words.map((w) => w.plural).filter(Boolean))];
  return words.filter((w) => !only || w.def).map((w, i) => {
    const kinds = only ? ["def"] : ["ar-uz", "uz-ar", ...(w.plural && plurals.length >= 4 ? ["plural"] : []), ...(w.def ? ["def", "def"] : [])];
    const kind = kinds[(i + randomInt(kinds.length)) % kinds.length];
    if (kind === "uz-ar") {
      const options = [w.ar, ...pick(ar, 3, w.ar)];
      return { q: `«${w.uz}» arabchada qanday?`, options, correct: 0, explanation: w.exAr ? `${w.exAr}${w.exUz ? " — " + w.exUz : ""}` : "", topic: "so‘z" };
    }
    if (kind === "def") {
      const options = [w.ar, ...pick(ar, 3, w.ar)];
      return { q: `Ta’rifga mos so‘zni toping: «${w.def}»`, options, correct: 0, explanation: `${w.ar} — ${w.uz}${w.defUz ? ` (${w.defUz})` : ""}`, topic: "so‘z" };
    }
    if (kind === "plural") {
      const options = [w.plural, ...pick(plurals, 3, w.plural)];
      return { q: `«${w.ar}» so‘zining ko‘pligi qaysi?`, options, correct: 0, explanation: `${w.ar} — ${w.plural}`, topic: "so‘z" };
    }
    const options = [w.uz, ...pick(uz, 3, w.uz)];
    return { q: `«${w.ar}» so‘zining ma’nosi?`, options, correct: 0, explanation: w.exAr ? `${w.exAr}${w.exUz ? " — " + w.exUz : ""}` : "", topic: "so‘z" };
  });
}

/** So'z imtihoni: tayyor test bo'lsa — uning savollari va 8 ta tasodifiy ta'rif savoli; bo'lmasa har so'zga bittadan. */
/** So'z testi vaqti: har savolga 20 soniya (moslashtirish — har juftga 8, gap tuzish — 20). So'zlarni ko'rib olishning oldini oladi. */
/** So'z/ibora testlarida bir savolga vaqt (soniya) — savol uzunligiga qarab:
 *  qisqa (savol + variantlar ≤ 90 harf, harakatsiz) — 20 s; o'rtacha (≤ 170) — 35 s; uzun — 45 s;
 *  moslashtirish — juftlik boshiga 8 s (kamida 30 s); gap tuzish — 45 s. */
export const VOCAB_SECONDS = 20;
const plainLen = (q: any) => String(q?.q || "").concat(...((q?.options as string[]) || [])).replace(/[\u064b-\u0652\u0670\u0640]/g, "").length;
export function questionSeconds(q: any, _base?: number) {
  if (q?.type === "match") return Math.max(30, 8 * (q.pairs?.length || 4));
  if (q?.type === "order") return 45;
  const n = plainLen(q);
  return n <= 90 ? VOCAB_SECONDS : n <= 170 ? 35 : 45;
}
/** Eski kontentdagi «seconds» endi ishlatilmaydi — vaqt savol uzunligidan hisoblanadi; ro'yxatda eng kami ko'rsatiladi. */
export const vocabBase = (_seconds?: unknown) => VOCAB_SECONDS;
const GRACE_MS = 30_000;
export function vocabExam(data: { words: z.infer<typeof wordSchema>[]; exam?: any[]; section?: string }) {
  if (!data.exam?.length) return vocabQuestions(data.words);
  // Tayyor test yetarli: tasodifiy «ta’rif» savollari qo'shilmaydi — qisqa ta'riflar bir nechta so'zga mos kelib qolardi
  // (masalan, «شَرَابٌ سَاخِنٌ» — choy ham, qahva ham).
  return [...data.exam];
}

/* ---------------- O'quvchi: dars qismlari ---------------- */

export async function partsFor(lessonId: string, groupId: string, userId: string) {
  const rows = (
    await pool.query(
      `SELECT p.id,p.kind,p.title,p.pass_percent,p.max_attempts,
              CASE WHEN p.kind='vocab' THEN COALESCE(NULLIF(jsonb_array_length(p.data->'exam'),0),jsonb_array_length(p.data->'words')) ELSE jsonb_array_length(p.data->'questions') END AS count,
              (SELECT source_key FROM cls_lessons WHERE id=p.lesson_id) AS source_key, p.data->'sections' AS sections,
              COALESCE((p.data->>'previewOnly')::boolean,false) AS preview_only,
              (SELECT max(a.percent) FROM cls_part_attempts a WHERE a.part_id=p.id AND a.group_id=$2 AND a.user_id=$3 AND a.submitted_at IS NOT NULL AND NOT a.practice)::int AS best,
              (SELECT count(*) FROM cls_part_attempts a WHERE a.part_id=p.id AND a.group_id=$2 AND a.user_id=$3 AND a.submitted_at IS NOT NULL AND NOT a.practice)::int AS attempts,
              EXISTS(SELECT 1 FROM cls_vocab_progress v WHERE v.part_id=p.id AND v.group_id=$2 AND v.user_id=$3) AS learned,
              COALESCE(p.data->'videos','[]'::jsonb) AS videos, p.data->>'section' AS section, (p.data ? 'text') AS has_text, p.data->>'seconds' AS seconds
         FROM cls_parts p WHERE p.lesson_id=$1 AND ${PREVIEW_OK("p", "$2", "$3")} ORDER BY p.position, p.created_at`,
      [lessonId, groupId, userId],
    )
  ).rows;
  const openAll = await isOpenLesson(groupId, lessonId);
  return rows.map((r: any) => ({
    id: r.id, kind: r.kind, title: r.title, passPercent: r.pass_percent, maxAttempts: 1, count: r.kind==="listening" && r.sections ? r.sections.reduce((n:number,sec:any)=>n+paperSize(sec.count,r.source_key),0) : paperSize(r.count,r.source_key),
    best: r.best, attempts: Math.min(1,r.attempts), passed: r.best !== null && r.best >= r.pass_percent, learned: r.learned || openAll, videos: r.videos,
    section: r.section || null, hasText: !!r.has_text, seconds: r.kind === "vocab" ? vocabBase(r.seconds) : null, preview: !!r.preview_only,
  }));
}

async function partContext(groupId: string, partId: string, userId: string) {
  const { teacher } = await membership(groupId, userId);
  const part = (await pool.query("SELECT * FROM cls_parts WHERE id=$1", [partId])).rows[0] || fail(404, "Topshiriq topilmadi");
  const state = (await lessonStates(groupId, userId, teacher)).find((s) => s.id === part.lesson_id) || fail(404, "Topshiriq bu guruhga tegishli emas");
  if (!state.unlocked) fail(403, "Bu dars hali ochilmagan");
  const test = !teacher && (await isTestUser(userId));
  if (part.data?.previewOnly && !teacher && !test) fail(404, "Topshiriq topilmadi");
  // Keep the spoken and displayed definitions in sync, including on previously imported cards.
  if (state.source_key === "a1-09" && part.kind === "vocab") {
    for (const word of part.data.words || []) {
      if (word.def !== "حَيَوَانٌ صَغِيرٌ سَرِيعٌ") continue;
      if (word.ar === "أَرْنَبٌ") Object.assign(word,{ def:"حَيَوَانٌ لَهُ أُذُنَانِ طَوِيلَتَانِ وَ يَقْفِزُ", defUz:"Uzun quloqli, sakrab yuradigan hayvon" });
      if (word.ar === "فَأْرٌ") Object.assign(word,{ def:"حَيَوَانٌ صَغِيرٌ لَهُ ذَيْلٌ طَوِيلٌ وَ يَخَافُ مِنَ الْقِطِّ", defUz:"Dumi uzun, mushukdan qo‘rqadigan kichik jonivor" });
    }
  }
  return { part, teacher, test, state };
}

/* ---------------- Ovoz (klon) ---------------- */
/** O'zbekcha matnni ovozga tayyorlash: "aka / uka" → "aka, uka". */
const speakUz = (t: string) => t.replace(/\s*\/\s*/g, ", ");
/** Ombordan o'qish: vaqtinchalik tarmoq xatosida yana ikki marta urinadi (audio o'quvchida «yuklanmadi» bo'lib qolmasin). */
async function getWithRetry(key: string) {
  for (let i = 0; ; i++) {
    try {
      return await classStore().get(key);
    } catch (e) {
      if (i >= 2) throw e;
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
}
/** Ovoz xeshi (kesh kaliti): ovoz, model, til va matn. Video darslar ovozi tayyor-yo'qligini shu orqali bilib oladi. */
export function ttsHashOf(text: string, lang: "ar" | "uz" = "ar") {
  const voice = process.env.ELEVENLABS_VOICE_ID, model = process.env.CLASS_TTS_MODEL || "eleven_v4";
  if (lang === "uz") text = speakUz(text);
  return createHash("sha256").update(`${voice}|${model}|${lang}|${text}`).digest("hex").slice(0, 40);
}
export async function ttsUrl(text: string, lang: "ar" | "uz" = "ar", cacheOnly = false) {
  const key = process.env.ELEVENLABS_API_KEY, voice = process.env.ELEVENLABS_VOICE_ID;
  // Eng sifatli model — Eleven v4 (arabcha ham, o'zbekcha ham). Til kodi aniq beriladi: o'zbekcha so'z arabcha
  // talaffuzda o'qilmaydi. Model va til xeshga kiradi — almashsa, ovozlar qayta yaratiladi.
  const model = process.env.CLASS_TTS_MODEL || "eleven_v4";
  const hash = ttsHashOf(text, lang);
  if (lang === "uz") text = speakUz(text);
  const cached = (await pool.query("SELECT hash FROM cls_tts WHERE hash=$1", [hash])).rows[0];
  if (cached) return `${P}/tts-file/${hash}`;
  // Sinov havolasi mehmonlari faqat tayyor ovozlarni eshitadi — yangi ovoz (ElevenLabs krediti) yaratilmaydi.
  if (cacheOnly) fail(404, "Bu ovoz sinov rejimida mavjud emas");
  if (!key || !voice) fail(503, "Ovoz xizmati sozlanmagan");
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice!)}?output_format=mp3_44100_64`, {
    method: "POST",
    headers: { "xi-api-key": key!, "content-type": "application/json", accept: "audio/mpeg" },
    // Barqaror, toza ovoz va klonga yuqori o'xshashlik (v4'da faqat shu ikki sozlama bor).
    body: JSON.stringify({ text, model_id: model, language_code: lang, voice_settings: { stability: 0.7, similarity_boost: 0.9 } }),
    signal: AbortSignal.timeout(90_000),
  }).catch((e) => (console.warn("[tts] ElevenLabs ulanmadi:", String(e?.message || e).slice(0, 200)), null));
  if (r && !r.ok) {
    // Sabab loglarda: holat kodi va xato matni (kalit yozilmaydi) — masalan quota_exceeded, voice_not_found.
    const why = await r.text().catch(() => "");
    console.warn("[tts] ElevenLabs", r.status, model, lang, why.replace(/\s+/g, " ").slice(0, 300));
  }
  if (!r?.ok) fail(502, "Ovoz tayyorlanmadi, birozdan keyin urinib ko‘ring");
  const data = Buffer.from(await r!.arrayBuffer());
  const storageKey = `class/tts/${hash}.mp3`;
  await classStore().put(storageKey, data, "audio/mpeg");
  await pool.query("INSERT INTO cls_tts(hash,storage_key) VALUES($1,$2) ON CONFLICT DO NOTHING", [hash, storageKey]);
  return `${P}/tts-file/${hash}`;
}
/** Og'zaki matnni gaplarga bo'lish (shadowing uchun). Sayt ham xuddi shu qoidadan foydalanadi. */
export function splitSentences(text: string) {
  return text.split(/(?<=[.!?؟])\s+/).map((x) => x.trim()).filter(Boolean);
}

/* ---------------- Import ---------------- */
export const importSchema = z.object({
  key: z.string().trim().min(1).max(60),
  version: z.number().int().min(1).max(10000).default(1),
  position: z.number().int().min(1).max(500),
  title: z.string().trim().min(1).max(200),
  kind: z.enum(["lesson", "midterm", "final"]).default("lesson"),
  body: z.string().max(50000).default(""),
  passPercent: z.number().int().min(0).max(100).default(80),
  quiz: z.object({
    questions: z.array(questionSchema).min(1).max(400),
    maxAttempts: z.number().int().min(1).max(20).default(1).transform(() => 1),
    timeLimitMinutes: z.number().int().min(1).max(240).nullable().default(null),
    /** Oraliq nazorat: bankdan har bo'lim (savoldagi pool) bo'yicha nechta savol tanlanadi. */
    draw: z.record(z.string().max(40), z.number().int().min(0).max(100)).nullable().default(null),
    /** Imtihon rejimi: 1 urinish, mashq yo'q, yopilish vaqti, natija e'lon qilinadi. */
    exam: z.boolean().default(false),
  }).nullable().default(null),
  quick: z.object({ questions: z.array(questionSchema).min(1).max(100) }).nullable().default(null),
  parts: z.array(partSchema).max(10).default([]),
  tasks: z.array(z.object({
    title: z.string().trim().min(1).max(200),
    textAr: z.string().trim().min(1).max(5000),
    /** Savol-javob: o'quvchiga beriladigan savol; textAr — yodlanadigan javob. */
    promptAr: z.string().trim().max(1000).optional().default(""),
    /** O'zbekcha tarjimalar: savol va javobning har bir gapi (o'quvchi ma'nosini bilib yodlaydi). */
    promptUz: z.string().trim().max(1000).optional().default(""),
    textUz: z.array(z.string().trim().max(1000)).max(60).default([]),
    maxSeconds: z.number().int().min(10).max(300).default(120),
    maxScore: z.number().int().min(1).max(100).default(10),
    proctor: z.enum(["off", "warn", "required"]).default("required"),
    passPercent: z.number().int().min(10).max(100).default(80),
    shadow: z.boolean().default(true),
    /** Video bilan topshirish: o'qituvchi videoni ko'radi; AI faqat qisqa bo'laklarni tekshiradi. */
    video: z.boolean().default(false),
    /** recite — matnni yodlab aytish; speak — mavzu bo'yicha iboralar bilan erkin gapirish (textAr — ishlatilishi kerak bo'lgan iboralar). */
    mode: z.enum(["recite", "speak"]).default("recite"),
    /** Eng kam davomiylik, soniya (speak uchun, masalan 50). */
    minSeconds: z.number().int().min(0).max(300).default(0),
    /** Oraliq nazorat: savollar to'plami — o'quvchiga bittasi tasodifiy beriladi. */
    pool: z.boolean().default(false),
    /** Savol ko'rsatilgach tayyorgarlik (soniya), so'ng yozish o'zi boshlanadi. */
    prepSeconds: z.number().int().min(0).max(60).default(0),
  })).max(30).default([]),
});

type ImportLesson = z.infer<typeof importSchema>;
/** So'z rasmlarini omborga yozadi (bir xil rasm bir marta) va so'zga xeshini qo'yadi. Tranzaksiyadan oldin chaqiriladi. */
// Tinglash audiosi (mp3) — xesh bo'yicha bir marta saqlanadi; xeshni qaytaradi.
async function storeAudio(data: Buffer) {
  const mp3 = (data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0);
  if (!mp3 || data.length > 4_000_000) fail(400, "Tinglash audiosi noto‘g‘ri (mp3, 4 MB gacha)");
  const hash = createHash("sha256").update(data).digest("hex").slice(0, 40);
  if (!(await pool.query("SELECT 1 FROM cls_media WHERE hash=$1", [hash])).rowCount) {
    const key = `class/media/${hash}.mp3`;
    await classStore().put(key, data, "audio/mpeg");
    await pool.query("INSERT INTO cls_media(hash,storage_key,content_type) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [hash, key, "audio/mpeg"]);
  }
  return hash;
}

async function storeWordImages(b: ImportLesson) {
  for (const p of b.parts)
    if (p.kind === "vocab")
      for (const w of p.words) {
        if (!w.imageData) continue;
        const data = Buffer.from(w.imageData, "base64");
        const type = data[0] === 0xff && data[1] === 0xd8 ? "image/jpeg" : data[0] === 0x89 && data[1] === 0x50 ? "image/png" : data[0] === 0x52 && data[8] === 0x57 ? "image/webp" : null;
        if (!type || data.length > 300_000) fail(400, "So‘z rasmi noto‘g‘ri");
        const hash = createHash("sha256").update(data).digest("hex").slice(0, 40);
        if (!(await pool.query("SELECT 1 FROM cls_media WHERE hash=$1", [hash])).rowCount) {
          const key = `class/media/${hash}.${type!.split("/")[1]}`;
          await classStore().put(key, data, type!);
          await pool.query("INSERT INTO cls_media(hash,storage_key,content_type) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [hash, key, type]);
        }
        w.img = hash;
        delete w.imageData;
      }
  // Tinglash audiolari (mp3): bir xil audio bir marta saqlanadi.
  for (const p of b.parts)
    if (p.kind === "listening")
      for (const s of p.sections) {
        if (!s.audioData) continue;
        const hash = await storeAudio(Buffer.from(s.audioData, "base64"));
        s.audio = hash;
        delete s.audioData;
      }
  // Tayyor testdagi rasm savollari: so'z raqami → shu so'z rasmining xeshi.
  for (const p of b.parts)
    if (p.kind === "vocab")
      for (const q of p.exam as any[])
        if (q.imgWord) {
          const img = p.words[q.imgWord - 1]?.img;
          if (img) q.img = img;
          delete q.imgWord;
        }
}
type Db = { query: (sql: string, params?: unknown[]) => Promise<any> };
/** Darsni tayyor kontent bilan yaratadi yoki yangilaydi (source_key bo'yicha); tranzaksiya ichida chaqiriladi. */
async function importLesson(c: Db, courseId: string, b: ImportLesson) {
      const old = (await c.query("SELECT id FROM cls_lessons WHERE course_id=$1 AND source_key=$2", [courseId, b.key])).rows[0];
  const preserve = /^(a1|b1)-n2$/.test(b.key) && b.quiz?.exam && b.version >= 3;
  let lessonId: string;
  if (old) {
    // Keep older papers gradable even after we replace the bank. Do not rewrite marks or group dates.
    if (preserve) await c.query(
      `UPDATE cls_attempts a SET question_snapshot=COALESCE(h.questions,q.questions)
       FROM cls_quizzes q LEFT JOIN cls_previous_banks h ON h.lesson_id=q.lesson_id AND h.kind='main'
       WHERE q.lesson_id=$1 AND a.lesson_id=q.lesson_id AND a.question_snapshot IS NULL`, [old.id]);
    lessonId = old.id;
    await c.query("UPDATE cls_lessons SET title=$2,kind=$3,body=$4,pass_percent=$5,position=$6,source_version=$7 WHERE id=$1", [lessonId, b.title, b.kind, b.body, b.passPercent, b.position, b.version]);
  } else {
    lessonId = (await c.query(
      "INSERT INTO cls_lessons(course_id,position,kind,title,body,pass_percent,source_key,source_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
      [courseId, b.position, b.kind, b.title, b.body, b.passPercent, b.key, b.version],
    )).rows[0].id;
  }
  if (b.quiz) {
    await c.query(
      `INSERT INTO cls_quizzes(lesson_id,questions,time_limit_minutes,max_attempts,draw,exam) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(lesson_id) DO UPDATE SET questions=EXCLUDED.questions,time_limit_minutes=EXCLUDED.time_limit_minutes,max_attempts=EXCLUDED.max_attempts,draw=EXCLUDED.draw,exam=EXCLUDED.exam,updated_at=now()`,
      [lessonId, JSON.stringify(b.quiz.questions), b.quiz.timeLimitMinutes, b.quiz.maxAttempts, b.quiz.draw ? JSON.stringify(b.quiz.draw) : null, b.quiz.exam],
    );
  }
  if (b.quick) {
    await c.query(
      `INSERT INTO cls_quick_quizzes(lesson_id,questions) VALUES($1,$2) ON CONFLICT(lesson_id) DO UPDATE SET questions=EXCLUDED.questions, updated_at=now()`,
      [lessonId, JSON.stringify(b.quick.questions)],
    );
  }
  // Qismlar va og'zaki vazifalar sarlavha bo'yicha yangilanadi (bor natijalar saqlanib qoladi).
  const keepParts: string[] = [];
  for (const [i, p] of b.parts.entries()) {
    const extra = { ...(p.section ? { section: p.section } : {}), ...(p.intro ? { intro: p.intro } : {}) };
    const data = p.kind === "vocab"
      ? { words: p.words.map(({ imageData: _drop, ...w }) => w), videos: p.videos, exam: p.exam, ...extra, ...(p.seconds ? { seconds: p.seconds } : {}) }
      : p.kind === "listening"
        ? {
            sections: p.sections.map((s) => ({ title: s.title, audio: s.audio || null, count: s.questions.length })),
            questions: p.sections.flatMap((s) => s.questions),
            plays: p.plays,
            previewOnly: p.previewOnly,
            ...extra,
          }
        : { questions: p.questions, ...extra, ...(p.text ? { text: p.text, textTitle: p.textTitle || "" } : {}) };
    const ex = (await c.query("SELECT id FROM cls_parts WHERE lesson_id=$1 AND title=$2", [lessonId, p.title])).rows[0];
    const id = ex
      ? (await c.query("UPDATE cls_parts SET kind=$2,position=$3,data=$4,pass_percent=$5,max_attempts=$6 WHERE id=$1 RETURNING id", [ex.id, p.kind, i, JSON.stringify(data), p.passPercent, p.maxAttempts])).rows[0].id
      : (await c.query("INSERT INTO cls_parts(lesson_id,kind,position,title,data,pass_percent,max_attempts) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id", [lessonId, p.kind, i, p.title, JSON.stringify(data), p.passPercent, p.maxAttempts])).rows[0].id;
    keepParts.push(id);
  }
  if (!preserve) await c.query("DELETE FROM cls_parts WHERE lesson_id=$1 AND NOT (id = ANY($2::uuid[]))", [lessonId, keepParts]);
  // Og'zaki vazifalar sarlavha bo'yicha yangilanadi; kontentda yo'q bo'lganlari o'chiriladi.
  const keepTasks: string[] = [];
  for (const t of b.tasks) {
    // Sarlavha qavs ichidagi izohi bilan o'zgargan bo'lsa (masalan «(60 soniya)» → «(30–60 soniya)»), o'sha vazifa yangilanadi —
    // aks holda eski vazifa o'chib, o'quvchilarning topshirgan javoblari yo'qolardi.
    const base = t.title.replace(/\s*\([^)]*\)\s*$/, "");
    const ex =
      (await c.query("SELECT id FROM cls_tasks WHERE lesson_id=$1 AND title=$2", [lessonId, t.title])).rows[0] ||
      (
        await c.query(
          "SELECT id FROM cls_tasks WHERE lesson_id=$1 AND mode=$2 AND regexp_replace(title, '\\s*\\([^)]*\\)\\s*$', '')=$3 AND NOT (id = ANY($4::uuid[])) ORDER BY created_at LIMIT 1",
          [lessonId, t.mode, base, keepTasks],
        )
      ).rows[0];
    if (ex) {
      await c.query("UPDATE cls_tasks SET title=$14,text_ar=$2,max_seconds=$3,max_score=$4,proctor=$5,pass_percent=$6,shadow=$7,prompt_ar=$8,prompt_uz=$9,text_uz=$10,video=$11,mode=$12,min_seconds=$13,pool=$15,prep_seconds=$16 WHERE id=$1", [ex.id, t.textAr, t.maxSeconds, t.maxScore, t.proctor, t.passPercent, t.shadow, t.promptAr || null, t.promptUz || null, JSON.stringify(t.textUz), t.video, t.mode, t.minSeconds, t.title, t.pool, t.prepSeconds]);
      keepTasks.push(ex.id);
    } else
      keepTasks.push((await c.query(
        "INSERT INTO cls_tasks(lesson_id,kind,title,text_ar,max_seconds,max_score,proctor,pass_percent,shadow,prompt_ar,prompt_uz,text_uz,video,mode,min_seconds,pool,prep_seconds) VALUES($1,'recitation',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id",
        [lessonId, t.title, t.textAr, t.maxSeconds, t.maxScore, t.proctor, t.passPercent, t.shadow, t.promptAr || null, t.promptUz || null, JSON.stringify(t.textUz), t.video, t.mode, t.minSeconds, t.pool, t.prepSeconds],
      )).rows[0].id);
  }
  if (!preserve) await c.query("DELETE FROM cls_tasks WHERE lesson_id=$1 AND NOT (id = ANY($2::uuid[]))", [lessonId, keepTasks]);
  return { lessonId, created: !old };
}

/** Kontentdagi barcha ovozlarni (so'zlar, namunaviy gaplar, og'zaki gaplar) oldindan tayyorlaydi; tayyorlari keshdan olinadi. */
export async function warmLessonVoices(lessonId: string) {
  const texts: string[] = [], uzTexts: string[] = [];
  // B1 bo'limli qismlar (matn so'zlari, iboralar) ovozlanmaydi — faqat og'zaki vazifalar.
  for (const p of (await pool.query("SELECT data FROM cls_parts WHERE lesson_id=$1 AND kind='vocab' AND NOT (data ? 'section')", [lessonId])).rows)
    for (const w of p.data.words || []) {
      texts.push(w.ar, ...[w.plural, w.def, w.exAr].filter(Boolean));
      uzTexts.push(...[w.uz, w.defUz, w.exUz].filter(Boolean));
    }
  for (const t of (await pool.query("SELECT text_ar,prompt_ar FROM cls_tasks WHERE lesson_id=$1 AND shadow", [lessonId])).rows)
    texts.push(...(t.prompt_ar ? [t.prompt_ar] : []), ...splitSentences(t.text_ar));
  let ok = 0, failed = 0;
  for (const [t, lang] of [...texts.map((t) => [t, "ar"] as const), ...uzTexts.map((t) => [t, "uz"] as const)]) {
    try {
      await ttsUrl(t, lang);
      ok++;
    } catch {
      failed++;
    }
  }
  return { total: texts.length + uzTexts.length, ok, failed };
}

export function registerClassroomA1(app: Express) {
  // Tinglash bo'yicha ilgari yozilgan jarima ballari bekor qilinadi (bir marta, takror ishlasa ham zarari yo'q).
  setTimeout(() => {
    pool.query(
      `UPDATE cls_penalties SET cancelled=true WHERE kind='failed' AND NOT cancelled
         AND ref IN (SELECT 'part-' || p.id::text FROM cls_parts p WHERE p.kind='listening')`,
    ).then((r) => r.rowCount && console.log(`[tinglash] ${r.rowCount} ta jarima bekor qilindi`)).catch(() => undefined);
  }, 5000).unref?.();
  // Qism: so'zlar ro'yxati (yodlash uchun — o'quv materiali, maxfiy emas).
  app.get(P + "/groups/:id/parts/:partId/words", requireAuth, route(async (req) => {
    const { part } = await partContext(uuid.parse(req.params.id), uuid.parse(req.params.partId), userOf(req));
    if (part.kind !== "vocab") fail(400, "Bu so‘z topshirig‘i emas");
    return { title: part.title, words: part.data.words, videos: part.data.videos || [], seconds: vocabBase(part.data.seconds), section: part.data.section || null };
  }));
  // So'zlar yodlandi: imtihon ochiladi.
  app.post(P + "/groups/:id/parts/:partId/learned", requireAuth, route(async (req) => {
    const groupId = uuid.parse(req.params.id), uid = userOf(req);
    const { part } = await partContext(groupId, uuid.parse(req.params.partId), uid);
    if (part.kind !== "vocab") fail(400, "Bu so‘z topshirig‘i emas");
    await pool.query("INSERT INTO cls_vocab_progress(part_id,group_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [part.id, groupId, uid]);
    return { learned: true };
  }));
  // Urinishni boshlash.
  app.post(P + "/groups/:id/parts/:partId/attempts", requireAuth, route(async (req) => {
    const groupId = uuid.parse(req.params.id), uid = userOf(req);
    const { part, teacher, test } = await partContext(groupId, uuid.parse(req.params.partId), uid);
    const why = (msg: string): never => {
      console.log(`[part-403] ${part.kind} "${part.title}" lesson=${part.lesson_id} user=${uid}: ${msg}`);
      return fail(403, msg);
    };
    if ((part.kind === "quiz" || part.kind === "listening") && !teacher && !test) {
      const gate = await mainGate(groupId, part.lesson_id, uid);
      if (!gate.ok) why(gate.reason === "video" ? "Avval video darsni oxirigacha ko‘ring" : gate.reason === "absent" ? "Avval dars yozuvini oxirigacha ko‘ring" : `Avval dars yozuvini ko‘ring yoki tezkor testdan ${QUICK_PASS}% oling`);
    }
    const blocked = await chainGate(groupId, part.lesson_id, uid, `part:${part.id}`, teacher);
    if (blocked) why(blocked);
    if (part.kind === "vocab" && !teacher && !test) {
      const learned = (await pool.query("SELECT 1 FROM cls_vocab_progress WHERE part_id=$1 AND group_id=$2 AND user_id=$3", [part.id, groupId, uid])).rowCount;
      if (!learned && !(await isOpenLesson(groupId, part.lesson_id))) why("Avval so‘zlarni yodlash bo‘limidan o‘ting");
    }
    const timing = (q: any[], l: any[]) => ({
      ...(part.kind === "vocab" ? { perQuestion: l.map((x: any) => questionSeconds(q[x.q], vocabBase(part.data.seconds))) } : {}),
      ...(part.data.text ? { text: part.data.text, textTitle: part.data.textTitle || "" } : {}),
      ...(part.data.intro && part.kind !== "vocab" ? { intro: part.data.intro } : {}),
      // Tinglash: savollar audio tartibida, bo'limlar bo'yicha (dialog — 1..5, monolog — 6..10).
      ...(part.kind === "listening"
        ? { plays: part.data.plays || 2, sections: part.data.sections.map((s: any) => ({ title: s.title, count: s.count, audio: s.audio ? `${P}/media/${s.audio}` : null })) }
        : {}),
    });
    const listening = part.kind==="listening";
    const raw = part.kind==="vocab" ? vocabExam(part.data) : part.data.questions;
    const {row:a,questions,layout,counted,best} = await startPaper("part",groupId,part.id,uid,raw,(_,seen,bank,source)=>{
      const questions = choosePaper(bank,null,seen,source,listening ? part.data.sections : undefined);
      const layout = makeLayout(questions);
      if (listening) layout.sort((x,y)=>x.q-y.q);
      const media = timing(questions,layout);
      if (media.sections) media.sections = media.sections.map((s:any)=>({...s,count:paperSize(s.count,source)}));
      return {questions,layout,media};
    });
    return { attemptId:a.id,title:part.title,kind:part.kind,questions:present(questions,layout), startedAt:a.started_at, draft:a.draft,
      practice:a.practice,attemptsMax:1,counted,bestPassed:(best ?? -1)>=part.pass_percent, ...(a.layout.media ?? timing(questions,layout)) };
  }));
  app.post(P + "/part-attempts/:id/progress", requireAuth, route(async req => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const {answers} = answersSchema.parse(req.body);
    const a = (await pool.query("SELECT a.layout,p.kind FROM cls_part_attempts a JOIN cls_parts p ON p.id=a.part_id WHERE a.id=$1 AND a.user_id=$2 AND a.submitted_at IS NULL",[id,uid])).rows[0];
    if (!a) return {saved:false};
    const seconds = a.kind === "vocab" ? a.layout.l.reduce((n:number,x:any)=>n+questionSeconds(a.layout.q[x.q]),0) : null;
    const r = await pool.query(`UPDATE cls_part_attempts SET draft=$3 WHERE id=$1 AND user_id=$2 AND submitted_at IS NULL
      AND ($4::int IS NULL OR clock_timestamp() <= started_at + $4::int * interval '1 second')`,[id,uid,JSON.stringify(answers),seconds]);
    return {saved:!!r.rowCount};
  }));
  app.post(P + "/part-attempts/:id/submit", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), uid = userOf(req);
    const answers = answersSchema.parse(req.body).answers;
    const a = (await pool.query("SELECT a.*, p.pass_percent, p.kind, p.max_attempts, p.lesson_id, p.title FROM cls_part_attempts a JOIN cls_parts p ON p.id=a.part_id WHERE a.id=$1 AND a.user_id=$2", [id, uid])).rows[0] || fail(404, "Urinish topilmadi");
    if (a.submitted_at) fail(409, "Bu urinish allaqachon yuborilgan");
    // So'z testi: umumiy vaqt (savollar vaqti yig'indisi + 30 soniya) o'tib yuborilsa — muddat ichida saqlangan javoblar olinadi.
    const base = a.kind === "vocab" ? vocabBase((await pool.query("SELECT data->>'seconds' AS s FROM cls_parts WHERE id=$1", [a.part_id])).rows[0]?.s) : VOCAB_SECONDS;
    const limit = a.kind === "vocab" ? a.layout.l.reduce((t: number, x: any) => t + questionSeconds(a.layout.q[x.q], base) * 1000, 0) + GRACE_MS : null;
    const overtime = limit !== null && Date.now() - new Date(a.started_at).getTime() > limit;
    const given = overtime ? (a.draft ?? []) : answers;
    const g = grade(a.layout.q, a.layout.l, a.layout.l.map((_: unknown, i: number) => given[i] ?? null));
    const percent = Math.round((g.score / Math.max(1, g.max)) * 100);
    const prev = (await pool.query("SELECT count(*)::int AS n, max(percent)::int AS best FROM cls_part_attempts WHERE part_id=$1 AND group_id=$2 AND user_id=$3 AND submitted_at IS NOT NULL AND NOT practice", [a.part_id, a.group_id, uid])).rows[0];
    // Mashq urinishi: natija ko'rsatiladi, lekin percent bo'sh — eng yaxshi natija va reytingga kirmaydi.
    const r = a.practice
      ? await pool.query("UPDATE cls_part_attempts SET answers=$2,score=$3,practice_percent=$4,submitted_at=now() WHERE id=$1 AND submitted_at IS NULL", [id, JSON.stringify(given), g.score, percent])
      : await pool.query("UPDATE cls_part_attempts SET answers=$2,score=$3,percent=$4,submitted_at=now() WHERE id=$1 AND submitted_at IS NULL", [id, JSON.stringify(given), g.score, percent]);
    if (!r.rowCount) fail(409, "Bu urinish allaqachon yuborilgan");
    if (a.practice) return { score: g.score, max: g.max, percent, passed: percent >= a.pass_percent, passPercent: a.pass_percent, review: g.review, overtime, practice: true, nextOpen: true };
    const max = Math.min(COUNTED, a.max_attempts || COUNTED);
    const info = attemptInfo(prev.n + 1, Math.max(prev.best ?? -1, percent), a.pass_percent, max, stepState(prev.n, prev.best, a.pass_percent, max).done);
    // Hisobli urinishda to'g'ri javoblar ko'rsatilmaydi — faqat ball.
    return { score: g.score, max: g.max, percent, passed: percent >= a.pass_percent, passPercent: a.pass_percent, review: null, revise: reviewTopics(g.review), overtime, practice: false, ...info };
  }));

  // Ovoz: faqat bazadagi matnlar uchun (ixtiyoriy matn qabul qilinmaydi).
  app.post(P + "/groups/:id/tts", requireAuth, route(async (req) => {
    const groupId = uuid.parse(req.params.id), uid = userOf(req);
    const b = z.object({ source: z.enum(["word", "plural", "def", "example", "task", "prompt", "uz", "defUz", "exUz", "text"]), id: uuid, index: z.number().int().min(0).max(200) }).parse(req.body);
    let text = "", lang: "ar" | "uz" = "ar";
    if (b.source === "task" || b.source === "prompt") {
      const t = (await pool.query("SELECT lesson_id,text_ar,prompt_ar FROM cls_tasks WHERE id=$1", [b.id])).rows[0] || fail(404, "Matn topilmadi");
      const { teacher } = await membership(groupId, uid);
      const state = (await lessonStates(groupId, uid, teacher)).find((s) => s.id === t.lesson_id) || fail(404, "Matn topilmadi");
      if (!state.unlocked) fail(403, "Bu dars hali ochilmagan");
      text = (b.source === "prompt" ? t.prompt_ar : splitSentences(t.text_ar)[b.index]) || fail(404, "Gap topilmadi");
    } else {
      const { part } = await partContext(groupId, b.id, uid);
      // B1 (bo'limli qismlar): matn, matn so'zlari va iboralar ovozlanmaydi — faqat og'zaki matnlar (vazifalar).
      if (b.source === "text" || part.data.section) fail(404, "Bu qism ovozlanmaydi");
      const w = part.kind === "vocab" ? part.data.words[b.index] : null;
      const field = { word: "ar", plural: "plural", def: "def", example: "exAr", uz: "uz", defUz: "defUz", exUz: "exUz" }[b.source as string]!;
      if (["uz", "defUz", "exUz"].includes(b.source)) lang = "uz";
      text = (w as any)?.[field] || fail(404, "So‘z topilmadi");
    }
    return { url: await ttsUrl(text, lang, await isGuest(uid)) };
  }));
  app.get(P + "/media/:hash", requireAuth, async (req, res, next) => {
    try {
      const hash = z.string().regex(/^[a-f0-9]{40}$/).parse(req.params.hash);
      const row = (await pool.query("SELECT storage_key,content_type FROM cls_media WHERE hash=$1", [hash])).rows[0];
      const file = row ? await getWithRetry(row.storage_key) : null;
      if (!file) return res.status(404).json({ message: "Topilmadi" });
      res.set({ "Content-Type": row.content_type, "Cache-Control": "private, max-age=2592000, immutable", "Content-Length": String(file.data.length) });
      res.end(file.data);
    } catch (e) {
      next(e);
    }
  });
  app.get(P + "/tts-file/:hash", requireAuth, async (req, res, next) => {
    try {
      const hash = z.string().regex(/^[a-f0-9]{40}$/).parse(req.params.hash);
      const row = (await pool.query("SELECT storage_key FROM cls_tts WHERE hash=$1", [hash])).rows[0];
      const file = row ? await getWithRetry(row.storage_key) : null;
      if (!file) return res.status(404).json({ message: "Topilmadi" });
      res.set({ "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=2592000, immutable", "Content-Length": String(file.data.length) });
      res.end(file.data);
    } catch (e) {
      next(e);
    }
  });

  // Sinov hisobi: shu guruhdagi barcha natijalarini tozalash (darsni boshidan sinash uchun).
  app.post(P + "/groups/:id/test-reset", requireAuth, route(async (req) => {
    const groupId = uuid.parse(req.params.id), uid = userOf(req);
    if (!(await isTestUser(uid))) fail(403, "Faqat sinov hisobi uchun");
    await membership(groupId, uid);
    // Faqat bitta dars (masalan, oraliq nazoratni qayta sinash) — shu darsning natijalari va og'zaki savol tanlovi.
    const lessonId = req.body?.lessonId ? uuid.parse(req.body.lessonId) : null;
    if (lessonId) {
      for (const sql of [
        "DELETE FROM cls_attempts WHERE group_id=$1 AND user_id=$2 AND lesson_id=$3",
        "DELETE FROM cls_quick_attempts WHERE group_id=$1 AND user_id=$2 AND lesson_id=$3",
        "DELETE FROM cls_submissions WHERE group_id=$1 AND user_id=$2 AND task_id IN (SELECT id FROM cls_tasks WHERE lesson_id=$3)",
        "DELETE FROM cls_task_picks WHERE group_id=$1 AND user_id=$2 AND lesson_id=$3",
      ]) await pool.query(sql, [groupId, uid, lessonId]);
      return { reset: true };
    }
    for (const sql of [
      "DELETE FROM cls_task_picks WHERE group_id=$1 AND user_id=$2",
      "DELETE FROM cls_attempts WHERE group_id=$1 AND user_id=$2",
      "DELETE FROM cls_quick_attempts WHERE group_id=$1 AND user_id=$2",
      "DELETE FROM cls_part_attempts WHERE group_id=$1 AND user_id=$2",
      "DELETE FROM cls_vocab_progress WHERE group_id=$1 AND user_id=$2",
      "DELETE FROM cls_submissions WHERE group_id=$1 AND user_id=$2",
      "DELETE FROM cls_penalties WHERE group_id=$1 AND user_id=$2",
      "DELETE FROM cls_watch WHERE user_id=$2 AND session_id IN (SELECT id FROM cls_live_sessions WHERE group_id=$1)",
    ]) await pool.query(sql, [groupId, uid]);
    return { reset: true };
  }));

  // Sinov kursi (sayt serveri yuboradi, faqat xizmat kaliti bilan): kurs, guruh va darslar YO'Q bo'lsa yaratiladi —
  // o'qituvchi keyin o'zgartirgan narsa qayta yozilmaydi. Adminning sinov o'quvchisi guruhga qo'shiladi, ovozlar tayyorlanadi.
  app.post(P + "/service/a1-pilot", async (req, res, next) => {
    try {
      if (!platformKeyMatches(req.get("x-platform-key"))) return res.status(403).json({ message: "Xizmat ruxsati yo‘q" });
      const lessons = z.array(importSchema).min(1).max(40).parse(req.body?.lessons);
      // Kurs: a1 (standart) yoki b1 — har biri o'z sinov kursi va sinov guruhi bilan.
      const level = z.enum(["a1", "b1"]).default("a1").parse(req.body?.course ?? undefined);
      const src = `${level}-pilot`, L = level.toUpperCase();
      const desc = level === "b1" ? "«Bosqichli arab tili B1» va «Arab tilida iboralar B1» asosida" : "«Bosqichli arab tili A1» va «Arab tilida CEFR so‘z boyligi» asosida";
      for (const l of lessons) await storeWordImages(l);
      const owner = (await pool.query("SELECT id FROM users WHERE role='admin' AND NOT is_test ORDER BY created_at LIMIT 1")).rows[0];
      if (!owner) return res.status(409).json({ message: "Admin topilmadi" });
      const c = await pool.connect();
      let out: any;
      try {
        await c.query("BEGIN");
        await c.query("SELECT pg_advisory_xact_lock(7711001)");
        let course = (await c.query("SELECT id FROM cls_courses WHERE source_key=$1", [src])).rows[0];
        if (!course) course = (await c.query("INSERT INTO cls_courses(title,description,level,source_key) VALUES($1,$2,$3,$4) RETURNING id", [`${L} kursi (sinov)`, desc, L, src])).rows[0];
        const created: string[] = [];
        for (const l of lessons) {
          // Yangi dars yaratiladi; kontent versiyasi oshgan bo'lsa (masalan, kitob almashdi) dars yangilanadi.
          const has = (await c.query("SELECT id,source_version FROM cls_lessons WHERE course_id=$1 AND source_key=$2", [course.id, l.key])).rows[0];
          if (!has || has.source_version < l.version) created.push((await importLesson(c, course.id, l)).lessonId);
        }
        let group = (await c.query("SELECT id,invite_code FROM cls_groups WHERE source_key=$1", [src])).rows[0];
        if (!group) {
          group = (await c.query(
            "INSERT INTO cls_groups(course_id,name,invite_code,teacher_id,auto_approve,offer_required,discipline,source_key) VALUES($1,$2,$3,$4,true,false,false,$5) RETURNING id,invite_code",
            [course.id, `${L} sinov guruhi`, inviteCode(), owner.id, src],
          )).rows[0];
          await c.query("INSERT INTO cls_group_staff(group_id,user_id,role) VALUES($1,$2,'teacher') ON CONFLICT DO NOTHING", [group.id, owner.id]);
        }
        let tester = (await c.query("SELECT id FROM users WHERE test_owner_id=$1", [owner.id])).rows[0];
        if (!tester)
          tester = (await c.query(
            "INSERT INTO users(full_name,username,email_verified,password_hash,role,is_test,test_owner_id) VALUES('Sinov o‘quvchi',$1,false,$2,'student',true,$3) RETURNING id",
            ["test_" + String(owner.id).replace(/-/g, "").slice(0, 24), hashPassword(randomBytes(32).toString("hex")), owner.id],
          )).rows[0];
        await c.query("INSERT INTO cls_members(group_id,user_id,status,display_name) VALUES($1,$2,'active','Sinov o‘quvchi') ON CONFLICT (group_id,user_id) DO UPDATE SET status='active'", [group.id, tester.id]);
        await c.query("COMMIT");
        out = { courseId: course.id, groupId: group.id, inviteCode: group.invite_code, createdLessons: created.length };
      } catch (e) {
        await c.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
      // Verify the committed bank and schedule without logging prompts, keys or learner data.
      if (lessons.some(l => l.key === level + "-n2" && l.version >= 3)) {
        const summary = await pool.query(
          `SELECT l.source_key,l.source_version,q.exam,q.time_limit_minutes,q.max_attempts,
                  jsonb_array_length(q.questions) AS bank,
                  (SELECT sum(d.value::int) FROM jsonb_each_text(q.draw) d)::int AS paper,
                  (SELECT count(*)::int FROM cls_tasks t WHERE t.lesson_id=l.id AND t.pool AND t.max_score=20) AS oral,
                  count(g.id)::int AS groups,
                  count(gl.due_at)::int AS deadlines,
                  count(*) FILTER (WHERE gl.opens_at<=now() AND gl.due_at>now())::int AS live,
                  count(*) FILTER (WHERE gl.opens_at>now() AND gl.due_at>gl.opens_at)::int AS scheduled
             FROM cls_lessons l JOIN cls_quizzes q ON q.lesson_id=l.id
             LEFT JOIN cls_groups g ON g.course_id=l.course_id AND NOT g.archived AND g.demo_of IS NULL AND g.source_key IS DISTINCT FROM $3
             LEFT JOIN cls_group_lessons gl ON gl.group_id=COALESCE(g.video_of,g.id) AND gl.lesson_id=l.id
            WHERE l.course_id=$1 AND l.source_key=$2
            GROUP BY l.id,q.lesson_id,q.exam,q.time_limit_minutes,q.max_attempts,q.questions,q.draw`,
          [out.courseId, level + "-n2", src]);
        console.log("[classroom-midterm]", JSON.stringify(summary.rows));
      }
      const ids = (await pool.query("SELECT id FROM cls_lessons WHERE course_id=$1 AND source_key IS NOT NULL ORDER BY position", [out.courseId])).rows.map((r: any) => r.id);
      // Ovozlar fonda tayyorlanadi (keshdagilari qayta yaratilmaydi).
      void (async () => {
        for (const id of ids) console.log("[a1-pilot] ovozlar", id, JSON.stringify(await warmLessonVoices(id).catch((e) => ({ error: String(e?.message || e) }))));
      })();
      res.json(out);
    } catch (e) {
      next(e);
    }
  });
  // Haqiqiy kurs guruhlari (sayt serveri yuboradi, faqat xizmat kaliti bilan): sinov kursining darslari ulanadi,
  // jadval hafta kunlari bo'yicha qo'yiladi, to'lov va yagona sinov sanasi yoqiladi. Guruh BOR bo'lsa — hech narsa
  // qayta yozilmaydi (o'qituvchi keyin o'zgartirganlari saqlanadi).
  app.post(P + "/service/course-groups", async (req, res, next) => {
    try {
      if (!platformKeyMatches(req.get("x-platform-key"))) return res.status(403).json({ message: "Xizmat ruxsati yo‘q" });
      const groups = z.array(z.object({
        key: z.string().regex(/^[a-z0-9-]{3,40}$/),
        name: z.string().trim().min(2).max(80),
        course: z.enum(["a1", "b1"]),
        courseTitle: z.string().trim().min(2).max(120),
        inviteCode: z.string().regex(/^[a-z0-9-]{4,40}$/),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
        time: z.string().regex(/^\d{2}:\d{2}$/),
        trialUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      })).min(1).max(10).parse(req.body?.groups);
      const owner = (await pool.query("SELECT id FROM users WHERE role='admin' AND NOT is_test ORDER BY created_at LIMIT 1")).rows[0];
      if (!owner) return res.status(409).json({ message: "Admin topilmadi" });
      const out: any[] = [];
      for (const g of groups) {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          await c.query("SELECT pg_advisory_xact_lock(7711002)");
          const course = (await c.query("SELECT id,title FROM cls_courses WHERE source_key=$1", [`${g.course}-pilot`])).rows[0];
          if (!course) { await c.query("ROLLBACK"); out.push({ key: g.key, error: "kurs hali yo‘q" }); continue; }
          // Kurs nomi o'quvchiga ko'rinadi: «(sinov)» yorlig'i bo'lsa, haqiqiy nom qo'yiladi.
          if (/\(sinov\)/.test(course.title)) await c.query("UPDATE cls_courses SET title=$2 WHERE id=$1", [course.id, g.courseTitle]);
          let group = (await c.query("SELECT id,invite_code FROM cls_groups WHERE source_key=$1", [g.key])).rows[0];
          let created = false;
          if (!group) {
            group = (await c.query(
              `INSERT INTO cls_groups(course_id,name,invite_code,teacher_id,auto_approve,offer_required,discipline,source_key,
                                      billing_enabled,trial_days,grace_days,trial_until)
               VALUES($1,$2,$3,$4,true,true,true,$5,true,7,0,$6) RETURNING id,invite_code`,
              [course.id, g.name, g.inviteCode, owner.id, g.key, new Date(Date.parse(g.trialUntil + "T23:59:59+05:00"))],
            )).rows[0];
            await c.query("INSERT INTO cls_group_staff(group_id,user_id,role) VALUES($1,$2,'teacher') ON CONFLICT DO NOTHING", [group.id, owner.id]);
            // Jadval: darslar (nazoratlar ham) tartib bo'yicha tanlangan hafta kunlariga, Toshkent vaqti bilan.
            const lessons = (await c.query("SELECT id FROM cls_lessons WHERE course_id=$1 ORDER BY position", [course.id])).rows;
            const d = new Date(g.startDate + "T" + g.time + ":00+05:00");
            const weekday = () => ((new Date(d.getTime() + 5 * 3600e3).getUTCDay() + 6) % 7) + 1;
            for (const l of lessons) {
              while (!g.weekdays.includes(weekday())) d.setTime(d.getTime() + 86400e3);
              await c.query(
                "INSERT INTO cls_group_lessons(group_id,lesson_id,opens_at,due_at) VALUES($1,$2,$3,$4) ON CONFLICT(group_id,lesson_id) DO NOTHING",
                [group.id, l.id, d.toISOString(), new Date(d.getTime() + 48 * 3600e3).toISOString()],
              );
              d.setTime(d.getTime() + 86400e3);
            }
            created = true;
          }
          await c.query("COMMIT");
          out.push({ key: g.key, groupId: group.id, inviteCode: group.invite_code, created });
        } catch (e) {
          await c.query("ROLLBACK").catch(() => undefined);
          throw e;
        } finally {
          c.release();
        }
      }
      res.json({ groups: out });
    } catch (e) {
      next(e);
    }
  });
  // Sayt qaysi media (audio) allaqachon saqlanganini so'raydi: bor bo'lsa faylni qayta yubormaydi, faqat xeshini yuboradi.
  // Sayt yangi audioni darslardan oldin bittadan yuboradi (bitta import so'rovi katta bo'lib ketmasin).
  app.post(P + "/service/media-audio", async (req, res, next) => {
    try {
      if (!platformKeyMatches(req.get("x-platform-key"))) return res.status(403).json({ message: "Xizmat ruxsati yo‘q" });
      const b64 = z.string().min(8).max(6_000_000).parse(req.body?.audioData);
      res.json({ hash: await storeAudio(Buffer.from(b64, "base64")) });
    } catch (e) {
      next(e);
    }
  });
  app.post(P + "/service/media-known", async (req, res, next) => {
    try {
      if (!platformKeyMatches(req.get("x-platform-key"))) return res.status(403).json({ message: "Xizmat ruxsati yo‘q" });
      const hashes = z.array(z.string().regex(/^[a-f0-9]{40}$/)).max(2000).parse(req.body?.hashes ?? []);
      const known = hashes.length ? (await pool.query("SELECT hash FROM cls_media WHERE hash = ANY($1::text[])", [hashes])).rows.map((r: any) => r.hash) : [];
      res.json({ known });
    } catch (e) {
      next(e);
    }
  });
  app.get(P + "/service/a1-pilot", async (req, res, next) => {
    try {
      if (!platformKeyMatches(req.get("x-platform-key"))) return res.status(403).json({ message: "Xizmat ruxsati yo‘q" });
      const voices = (await pool.query("SELECT count(*)::int AS n FROM cls_tts")).rows[0].n;
      const g = (await pool.query("SELECT g.id, g.invite_code, (SELECT count(*)::int FROM cls_lessons l WHERE l.course_id=g.course_id) AS lessons FROM cls_groups g WHERE g.source_key='a1-pilot'")).rows[0];
      res.json({ group: g || null, voices, voiceConfigured: !!(process.env.ELEVENLABS_API_KEY && process.env.ELEVENLABS_VOICE_ID) });
    } catch (e) {
      next(e);
    }
  });

  // Import: kurs darsini tayyor kontent bilan yaratish yoki yangilash.
  app.post(P + "/admin/courses/:id/import-lesson", requireStaff, route(async (req) => {
    const courseId = uuid.parse(req.params.id), uid = userOf(req);
    await needCourse(courseId, uid);
    const b = importSchema.parse(req.body);
    await storeWordImages(b);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const result = await importLesson(c, courseId, b);
      await c.query("COMMIT");
      return result;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }));
}
