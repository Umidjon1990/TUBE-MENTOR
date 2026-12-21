// O'quvchiga ustoz nomidan boradigan og'zaki vazifa izohi: ballga mos maqtov (har safar boshqacha) + AI maslahati
// (ikkinchi shaxsda, sodda tilda) + kamera eslatmasi. Maqtov va kamera jumlalari o'quvchining oldingi izohlarida
// ishlatilgan bo'lsa, boshqasi tanlanadi.
import { pool } from "./db";

export type Band = "a10" | "a9" | "a8" | "a7" | "a6" | "low";
export const BANDS: Band[] = ["a10", "a9", "a8", "a7", "a6", "low"];

/** Ball oralig'i: to'liq ball, 90%+, 80%+, 70%+, 60%+ va undan past (10 ballikda — 10, 9, 8, 7, 6, ≤5). */
export function bandOf(score: number, max: number): Band {
  if (!(max > 0)) return "low";
  const p = (100 * score) / max;
  return score >= max ? "a10" : p >= 90 ? "a9" : p >= 80 ? "a8" : p >= 70 ? "a7" : p >= 60 ? "a6" : "low";
}

export const PRAISE: Record<Band, string[]> = {
  a10: [
    "Zo‘r! Bitta ham xatosiz aytdingiz — shunday davom eting.",
    "Ajoyib natija! Javobingiz to‘liq va ravon chiqdi.",
    "Barakalla, a’lo! Mehnatingiz yaqqol ko‘rinib turibdi.",
    "Mukammal javob! Har bir gapni o‘z o‘rnida aytdingiz.",
    "Ofarin! Shu darajani keyingi darslarda ham ushlab turing.",
    "Ana bu haqiqiy natija! To‘liq ballga to‘liq loyiqsiz.",
    "Juda chiroyli gapirdingiz! Tinglashning o‘zi yoqimli bo‘ldi.",
    "Bekami-ko‘st javob! Tayyorgarligingiz zo‘r ekan.",
    "Tahsinga loyiq! Ravon, aniq va ishonch bilan aytdingiz.",
    "Qoyilmaqom! Mana shunday javoblar meni juda xursand qiladi.",
  ],
  a9: [
    "Juda yaxshi! A’loga juda yaqin qoldingiz.",
    "Barakalla! Bir-ikki mayda narsani tuzatsangiz, javobingiz mukammal bo‘ladi.",
    "Yaxshi natija! Yaxshi tayyorlanganingiz ko‘rinib turibdi.",
    "Zo‘r harakat! To‘liq ballga ozgina qoldi.",
    "Ofarin, deyarli xatosiz! Endi oxirgi qadamni ham bosamiz.",
    "Juda ravon aytdingiz! Ozgina e’tibor — va to‘liq ball sizniki.",
    "Chiroyli javob! Mehnatingiz o‘z samarasini beryapti.",
    "Yaxshi ketyapsiz! Shu sur’atda tez orada mukammal natijaga chiqasiz.",
    "Barakalla, ishonch bilan gapirdingiz! Mayda xatolarni ham yo‘qotamiz.",
  ],
  a8: [
    "Yaxshi! Asosiy qismini to‘g‘ri aytdingiz.",
    "Durust natija! Yana ozgina mashq qilsangiz, a’loga chiqasiz.",
    "To‘g‘ri yo‘ldasiz! Faqat bir-ikki joyiga e’tibor bering.",
    "Yaxshi harakat! Javobingizning katta qismi joyida.",
    "Yaxshi tayyorlanibsiz! Kamchiliklarni tuzatsak, natija yanada yaxshi bo‘ladi.",
    "Yaxshi chiqdi! Ozgina takrorlasangiz, bundan ham zo‘r bo‘ladi.",
    "Mehnatingiz ko‘rinib turibdi! Endi mayda xatolar ustida ishlaymiz.",
    "Yaxshi javob! Yana bir marta takrorlab olsangiz, ancha ravon bo‘ladi.",
  ],
  a7: [
    "Yomon emas! Lekin hali ishlash kerak bo‘lgan joylar bor.",
    "Harakatingiz yaxshi, endi biroz ko‘proq mashq qilamiz.",
    "Siz bundan ham yaxshisini qila olasiz!",
    "Asosini aytdingiz, lekin ba’zi joylari chiqmay qoldi.",
    "To‘g‘ri yo‘ldasiz, faqat tayyorgarlikka ko‘proq vaqt ajrating.",
    "Yaxshi boshladingiz! Endi kamchiliklarni birma-bir tuzatamiz.",
    "Ancha yo‘lni bosib o‘tdingiz — endi oxirigacha yetkazamiz.",
    "Ishonchim komil, keyingi safar ancha yaxshi chiqadi.",
  ],
  a6: [
    "Harakat qilibsiz, rahmat! Lekin bu safar ko‘p joyi chiqmadi.",
    "Biroz qiynalganingiz sezildi — xavotir olmang, mashq bilan o‘tib ketadi.",
    "Asos bor, endi ustida jiddiyroq ishlashimiz kerak.",
    "Bu safar natija kutganimdan pastroq — keyingisiga ko‘proq tayyorlaning.",
    "Hali tayyorgarlik yetarli emas, lekin siz uddalaysiz!",
    "Taslim bo‘lmang! Har bir mashq sizni oldinga olib boradi.",
    "Biroz shoshilibsiz shekilli — keyingi safar oldin yaxshilab takrorlab oling.",
    "Yaxshi urinish, lekin hali ko‘p ishlashimiz kerak.",
  ],
  low: [
    "Bu safar qiyin bo‘ldi, lekin to‘xtamang — birga o‘rganamiz.",
    "Natija hozircha past, ammo buni tuzatsa bo‘ladi.",
    "Tayyorgarlik yetmagani sezildi. Yana bir bor yaxshilab takrorlab chiqing.",
    "Hafsalangiz pir bo‘lmasin — bu yo‘ldan hamma o‘tadi.",
    "Bu safar chiqmadi, lekin keyingisida albatta yaxshiroq bo‘ladi.",
    "Ko‘proq vaqt ajratib mashq qilsangiz, natija tez ko‘tariladi.",
    "Harakatingiz uchun rahmat. Endi mavzuni qayta takrorlab chiqing.",
    "Qiynalgan joyingiz bo‘lsa, savolingizni yozing — yordam beraman.",
  ],
};

/** {t} — kameradan ko'z uzilgan paytlar (0:01, 0:13). */
export const CAMERA: string[] = [
  "Gapirayotganda bir necha marta ko‘zingiz kameradan uzildi ({t}) — keyingi safar ekranga qarab gapiring.",
  "{t} paytlarida kameraga qaramay qoldingiz. Imkon qadar diqqatli bo‘ling.",
  "Kameraga qarab gapirishga harakat qiling: {t} da ko‘zingiz boshqa tomonda edi.",
  "Ba’zi paytlarda ({t}) ko‘zingiz chetga ketdi — javob paytida diqqatingizni jamlang.",
  "Yozuvda {t} lahzalarida kameradan ko‘z uzdingiz. Keyingi safar shunga e’tibor bering.",
  "{t} da diqqatingiz chalg‘idi — gapirayotganda kameradan ko‘z uzmang.",
];

/** Kamera jumlasini tanib olish uchun uning eng uzun o'zgarmas bo'lagi. */
const cameraKey = (c: string) => c.split("{t}").map((x) => x.trim()).sort((a, b) => b.length - a.length)[0];
const mmss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
/** Kamera eslatmasi uchun paytlar: kamida 2 ta hodisa bo'lsa, 4 tagacha. Yozuvning birinchi 2 soniyasi (tayyorlanish) hisobga olinmaydi. */
export function cameraTimes(proctor: any): string | null {
  const ev = Array.isArray(proctor?.events) ? proctor.events.filter((e: any) => Number.isFinite(Number(e?.t)) && Number(e.t) >= 2) : [];
  if (ev.length < 2) return null;
  return ev.slice(0, 4).map((e: any) => mmss(Number(e.t))).join(", ");
}

/** O'quvchining oldingi izohlarida ishlatilgan jumlalar (eng yangisi birinchi). */
export async function recentPhrases(userIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!userIds.length) return out;
  const rows = (
    await pool.query(
      `SELECT user_id, comment FROM (
         SELECT user_id, comment, row_number() OVER (PARTITION BY user_id ORDER BY graded_at DESC NULLS LAST) AS n
           FROM cls_submissions WHERE user_id = ANY($1::text[]) AND comment IS NOT NULL AND comment <> '' AND status IN ('graded','returned')
       ) x WHERE n <= 60`,
      [userIds],
    )
  ).rows;
  for (const r of rows) {
    const used = phrasesIn(r.comment);
    if (used.length) out.set(r.user_id, [...(out.get(r.user_id) || []), ...used]);
  }
  return out;
}
/** Izoh matnidagi bankdan olingan maqtov va kamera jumlalari. */
export function phrasesIn(comment: string): string[] {
  const text = String(comment || "");
  return [...BANDS.flatMap((b) => PRAISE[b]), ...CAMERA.map(cameraKey)].filter((p) => p.length > 8 && text.includes(p.trim()));
}

/** Ro'yxatdan oldin ishlatilmaganini tanlaydi; hammasi ishlatilgan bo'lsa — eng uzoq vaqt oldin ishlatilganini. */
export function pickFresh(list: string[], used: string[], seed: string, key = (s: string) => s) {
  const fresh = list.filter((p) => !used.includes(key(p)));
  if (fresh.length) {
    let h = 0;
    for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return fresh[h % fresh.length];
  }
  // used — eng yangisi birinchi: eng oxirida turgani (yoki umuman yo'qi) eng eskisi.
  return [...list].sort((a, b) => used.indexOf(key(b)) - used.indexOf(key(a)))[0];
}

export type AutoFeedback = { tips: string; camera: string | null; praise: Record<Band, string> };

/**
 * Bir o'quvchining tasdiqlanmagan ishlari uchun: har ball oralig'iga bittadan maqtov va kamera jumlasi.
 * Oldingi izohlarda ham, shu ro'yxatdagi boshqa ishlarida ham takrorlanmaydi.
 */
export function assignFeedback(items: { id: string; user_id: string; ai_judge: any; proctor: any }[], recent: Map<string, string[]>) {
  const out = new Map<string, AutoFeedback>();
  const taken = new Map<string, string[]>(); // user → shu ro'yxatda berilganlar
  for (const it of items) {
    const used = [...(taken.get(it.user_id) || []), ...(recent.get(it.user_id) || [])];
    const praise = {} as Record<Band, string>;
    for (const b of BANDS) praise[b] = pickFresh(PRAISE[b], used, it.id + b);
    const t = cameraTimes(it.proctor);
    const cam = t ? pickFresh(CAMERA, used, it.id + "cam", cameraKey) : null;
    taken.set(it.user_id, [...Object.values(praise), ...(cam ? [cameraKey(cam)] : []), ...(taken.get(it.user_id) || [])]);
    out.set(it.id, { tips: String(it.ai_judge?.feedback || "").trim(), camera: cam && t ? cam.replace("{t}", t) : null, praise });
  }
  return out;
}

/** Yakuniy izoh: maqtov (yakuniy ballga qarab) + to'liq ball bo'lmasa maslahat + kamera eslatmasi. */
export function composeComment(f: AutoFeedback, score: number, max: number) {
  const parts = [f.praise[bandOf(score, max)], score < max ? f.tips : "", f.camera || ""].map((s) => s.trim()).filter(Boolean);
  return parts.join(" ").slice(0, 1000);
}
