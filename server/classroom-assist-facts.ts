// «Ustoz yordamchisi» uchun aniq faktlar: o'quvchi holati bo'yicha hukmni DASTUR chiqaradi, AI faqat matnni yozadi.
// 1) classify — AI xabarni (va skrinshotni) belgilangan turlardan biriga ajratadi (talqin yo'q, faqat tur).
// 2) buildFacts — dastur o'quvchi holatidan tayyor, to'g'ri gaplarni tuzadi (shu gaplar o'zi ham yuborilsa bo'ladi).
// 3) checkReply — AI yozgan javob faktlarga zid bo'lsa (dars raqami, foiz, vaqt, «yopiq» degan da'vo) rad etiladi
//    va o'rniga faktlarning o'zi yuboriladi.
import { billingInfo } from "./classroom-billing";
import { lessonChain, type ChainStep } from "./classroom-chain";
import { lessonFlow } from "./classroom-flow";

const TZ = "Asia/Tashkent";
export const when = (ms: number | string | Date | null | undefined) =>
  ms ? new Date(ms as any).toLocaleString("uz-UZ", { timeZone: TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : null;

/** AI faqat o'quvchining USTOZGA shaxsiy xabariga javob beradi. Guruh chati (recipient_id yo'q) — o'quvchilar
 *  suhbati, u yerda savol bo'lsa ham AI aralashmaydi; o'quvchidan o'quvchiga xabar ham, ustozning xabari ham — yo'q. */
export function assistEligible(m: { recipient_id?: string | null; ai?: boolean; deleted_at?: unknown }, recipientIsStaff: boolean, senderIsStaff: boolean): boolean {
  if (!m.recipient_id || m.ai || m.deleted_at) return false;
  return recipientIsStaff && !senderIsStaff;
}

export const INTENTS = [
  "holat", // nega yopiq / nima qilay / topshiriq ko'rinmayapti / qaysi topshiriq qoldi
  "kamera", // kamera, mikrofon, video yozib bo'lmayapti, ruxsat
  "video", // video dars / dars yozuvi qotyapti, ochilmayapti, foiz hisoblanmayapti
  "yuborish", // og'zaki video yuborilmayapti, yuklanmayapti
  "muddat", // muddat, kechikish, jarima bali, uzaytirish
  "tolov", // to'lov, chek, darslar to'lov sababli yopiq
  "dars_mazmuni", // grammatika, so'z, tarjima, mashq mazmuni bo'yicha savol
  "taklif", // yangi imkoniyat / taklif
  "rahmat", // rahmat, salom, «xop», tushundim — javob talab qilmaydigan xabar
  "boshqa", // boshqa hamma narsa yoki tushunarsiz
] as const;
export type Intent = (typeof INTENTS)[number];

export type Classified = { intent: Intent; lesson_number: number | null; screenshot_text: string | null; emotional: boolean; summary: string };

export const CLASSIFY_SCHEMA = {
  type: "json_schema",
  json_schema: {
    name: "turi",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        intent: { type: "string", enum: [...INTENTS] },
        lesson_number: { type: ["integer", "null"], description: "Xabar yoki skrinshotda aniq ko'rsatilgan dars raqami (masalan «3 / 12 dars» → 3). Aniq bo'lmasa null." },
        screenshot_text: { type: ["string", "null"], description: "Skrinshotdagi xato/ogohlantirish matni so'zma-so'z (qizil yozuv, «Avval oldingi topshiriqni bajaring» va h.k.). Rasm bo'lmasa null." },
        emotional: { type: "boolean", description: "O'quvchi xafa, g'azabda yoki qattiq shikoyat qilyaptimi" },
        summary: { type: "string", description: "Muammo bir gapda (o'zbekcha)" },
      },
      required: ["intent", "lesson_number", "screenshot_text", "emotional", "summary"],
    },
  },
} as const;

export const CLASSIFY_PROMPT = `Sen o'quvchi xabarini TURLARGA AJRATUVCHIsan. Javob yozma, faqat JSON qaytar.
Turlar:
- holat: topshiriq yopiq/ochilmayapti/ko'rinmayapti, nima qilishim kerak, qaysi topshiriq qoldi, «Avval oldingi topshiriqni bajaring» chiqyapti.
- kamera: kamera yoki mikrofon ishlamayapti, «Kamera va mikrofonga ruxsat bering» chiqyapti, video yozib bo'lmayapti.
- video: video dars yoki dars yozuvi qotyapti, qora ekran, ochilmayapti, ko'rish foizi oshmayapti.
- yuborish: yozilgan og'zaki video yuborilmayapti/yuklanmayapti/xato beryapti.
- muddat: muddat, kechikish, jarima bali, muddatni uzaytirish.
- tolov: to'lov, chek, karta, darslar to'lov sababli yopilgan.
- dars_mazmuni: grammatika, so'z, tarjima, mashq javobi, dars mazmuni bo'yicha savol.
- taklif: yangi imkoniyat so'rash, taklif.
- rahmat: rahmat, salom, «xop», «tushundim» — savol yo'q.
- boshqa: boshqa yoki tushunarsiz.
Skrinshot bo'lsa, AVVAL undagi xato yozuviga qarab turni aniqla (masalan, ekranda «Kamera va mikrofonga ruxsat bering» bo'lsa → kamera, ekrandagi dars sarlavhasidan dars raqamini ol). Oxirgi xabarga e'tibor ber; oldingi xabarlar faqat kontekst. Oxirgi xabar faqat rahmat/salom bo'lsa — oldingi skrinshotdan qat'i nazar «rahmat». «Kameradan ko'z olib qochdingiz» — ruxsat xatosi emas, kamera nazorati ogohlantirishi. «Tinglash/savol-javob ochilmayapti» → holat (video emas). Darsga sababli kira olmaslik (kasallik, aza) → boshqa.`;

/* ---------------- Turni dastur bilan aniqlashtirish ---------------- */
// Kirill yozuvidagi xabarlarni (o'zbek kirill) lotinga o'tkazib, kalit so'zlarni bir xil qidiramiz.
const CYR: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "j", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "s", т: "t", у: "u", ф: "f", х: "x", ц: "ts", ч: "ch", ш: "sh", щ: "sh", ъ: "'", ы: "i", ь: "", э: "e", ю: "yu", я: "ya", ў: "o'", қ: "q", ғ: "g'", ҳ: "h",
};
export const latinize = (t: string) =>
  t
    .toLowerCase()
    .replace(/[а-яёўқғҳ]/g, (ch) => CYR[ch] ?? ch)
    .replace(/[‘’ʻʼ`´]/g, "'")
    .replace(/\s+/g, " ");

const THANKS_RE = /(rahmat|raxmat|rahmad|tashakkur|jazak|barakallo|rozi bo'?lsin|xo'?p|tushundim|hammasi (un|uchun|joyida|yaxshi|bo'ldi|ochildi))/;
const PROBLEM_RE = /(ochilma|ishlama|ko'rinma|yuborilma|yuklanma|chiqyapti|chiqmayapti|bo'lmayapti|qilolma|qila olma|muammo|xato|yordam|qanday|nega|nimaga|\?)/;
const EXCUSE_RE = /(sabab|uzr|kasal|bemor|balnitsa|bolnitsa|kasalxona|shifoxona|kira olma|kirolma|qatnasha olma|kelolma|azali|aza bo'l|ta'ziya)/;
const AUDIO_ONLY_RE = /(ovozli|ovoz bilan|faqat ovoz|o'zimni ko'rsatmas|ozimni kursatmas|yuzimni ko'rsatmas|kamerasiz)/;
const PROCTOR_RE = /(ko'z olib qoch|kameraga qaral|chetga qara|yuz kadrdan|kadrda boshqa)/;
const PAY_LOCK_RE = /to'lov qilinmagani uchun|to'lov sababli|billing/;
/** Talaba javob topshirgan deb aytyaptimi («jo'natdim», «yubordim», «topshirdim»). */
export const SAYS_SENT_RE = /(jo'natdim|jonatdim|yubordim|topshirdim|yuborgan edim|jo'natgandim)/;

/** AI ajratgan turni dastur qoidalari bilan tuzatish (o'tgan haftalardagi xatolar asosida). */
export function refineIntent(c: Classified, text: string): Classified {
  const t = latinize(text || "");
  const shot = latinize(c.screenshot_text || "");
  const out: Classified = { ...c };
  // Sababli qoldirish so'rovi («kasalxonadamiz», «sababli qilib qo'ying», «aza») — «rahmat» emas, ustozga.
  if (EXCUSE_RE.test(t) && ["rahmat", "boshqa", "holat", "muddat"].includes(out.intent)) {
    if (out.intent === "rahmat") out.intent = "boshqa";
    if (!/^SABABLI/.test(out.summary)) out.summary = "SABABLI: " + out.summary;
    return out;
  }
  // Faqat minnatdorchilik («Hammasi uchun sizga rahmat») — oldingi skrinshot qanday bo'lmasin, javob kerak emas.
  if (t && THANKS_RE.test(t) && !PROBLEM_RE.test(t)) {
    out.intent = "rahmat";
    return out;
  }
  // «Ovozli topshirsam bo'ladimi / o'zimni ko'rsatmasdan» — qoida bo'yicha savol, ustoz hal qiladi.
  if (AUDIO_ONLY_RE.test(t) && ["yuborish", "kamera", "boshqa", "holat"].includes(out.intent)) {
    out.intent = "taklif";
    return out;
  }
  // Ekranda to'lov qulfi yozuvi — bu to'lov masalasi, video emas.
  if (PAY_LOCK_RE.test(shot) && out.intent !== "tolov") {
    out.intent = "tolov";
    return out;
  }
  // «Tinglash / savol-javob / test ochilmayapti» — zanjir holati, video dars muammosi emas.
  if (out.intent === "video" && /(tingla|savol-javob|savol javob|iboralar|mustahkam|tarjima|so'zlar|test|topshiriq)/.test(t + " " + shot) && !/(video ?dars|yozuv|qotyap|qora ekran|foiz)/.test(t)) {
    out.intent = "holat";
  }
  return out;
}

/* ---------------- Faktlar ---------------- */
export type Facts = {
  intent: Intent;
  lines: string[]; // o'quvchiga aytiladigan aniq gaplar (tartib bilan)
  lessons: Set<number>; // javobda tilga olinishi mumkin bo'lgan darslar
  must: string[]; // javobda albatta bo'lishi kerak bo'lgan iboralar (navbatdagi topshiriq nomi)
  closed: Set<number>; // haqiqatan yopiq (bajarib bo'lmaydigan) narsasi bor darslar
  escalate: null | { category: string; summary: string };
  restore?: number | null; // video ko'rishni tiklash kerak bo'lgan dars
};

const short = (t: string) => {
  const s = t.split(":")[0].trim();
  return s.length > 3 ? s : t.trim();
};
const quoteTitle = (t: string) => `«${t.trim()}»`;

const CAMERA_HELP = [
  "Kamera/mikrofon xatosi brauzer saytga ruxsat bermaganidan chiqadi. Quyidagicha yoqing:",
  "Android (Chrome): manzil satrining chap tomonidagi belgini (qulf yoki sozlamalar) bosing → «Ruxsatlar» → Kamera va Mikrofon → «Ruxsat berish».",
  "iPhone (Safari): manzil satridagi «aA» → «Veb-sayt sozlamalari» → Kamera va Mikrofon → «Ruxsat berish».",
  "Keyin sahifani yangilang. Sayt Telegram ichida ochilgan bo'lsa — uni Chrome yoki Safari'da oching.",
];

const PROCTOR_HELP =
  "«Kameradan ko'z olib qochdingiz» — bu ruxsat xatosi emas, kamera nazorati ogohlantirishi: javob paytida kameraga qarab turing. 3 va undan ko'p marta ko'z olib qochilsa, vaqtning to'rtdan biridan ko'pi chetga qaralsa yoki kadrda boshqa odam ko'rinsa, video qayta yozishga qaytariladi; har bir ogohlantirish natijadan 5% kamaytiradi.";

type LessonView = {
  pos: number;
  title: string;
  next: ChainStep | null;
  after: string | null; // navbatdagidan keyin yopiq turgan topshiriq (u bajarilgach ochiladi)
  allDone: boolean;
  doneTitles: string[];
  blocked: string | null; // nega hech narsa ochiq emas
  overdue: boolean;
  due: number | null;
  video: { pct: number } | null;
};

async function lessonViews(groupId: string, userId: string) {
  const flow = await lessonFlow(groupId, userId, false);
  const open = flow.filter((l: any) => l.unlocked);
  const views: LessonView[] = [];
  for (const l of open) {
    const chain = await lessonChain(groupId, l.id, userId);
    const steps = l.steps as any[];
    const next = chain.find((c) => c.open && !c.done) || null;
    const allDone = chain.length > 0 && chain.every((c) => c.done);
    const after = next ? chain.slice(chain.indexOf(next) + 1).find((c) => !c.open && !c.done)?.title ?? null : null;
    const vid = steps.find((s) => s.key === "watch" && s.video);
    const rec = steps.find((s) => s.key === "watch" && !s.video);
    const quick = steps.find((s) => s.key === "quick");
    const live = steps.find((s) => s.key === "live");
    const main = steps.find((s) => s.key === "main");
    let blocked: string | null = null;
    if (!next && !allDone) {
      if (vid && (vid.percent ?? 0) < 90) blocked = `Avval video darsni kamida 90% ko'ring (hozir ${vid.percent ?? 0}%). Shundan keyin asosiy topshiriqlar ochiladi.`;
      else if (rec && rec.state !== "done" && rec.state !== "locked" && !rec.attended && (rec.percent ?? 0) < 90) blocked = `Siz jonli darsda qatnashmagansiz, shuning uchun avval dars yozuvini kamida 90% ko'ring (hozir ${rec.percent ?? 0}%).`;
      else if (rec && rec.state === "locked") blocked = "Dars yozuvi hali tayyor emas — tayyor bo'lgach topshiriqlar ochiladi.";
      else if (live && live.state === "locked") blocked = "Bu dars hali o'tilmagan — topshiriqlar dars tugagach ochiladi.";
      else if (quick && quick.state === "locked") blocked = "Tezkor topshiriq dars tugagach ochiladi.";
      else blocked = "Hozircha ochiq topshiriq yo'q.";
    }
    const due = (main?.dueAt as number) || (quick?.dueAt as number) || null;
    views.push({
      pos: l.position,
      title: l.title,
      next,
      after,
      allDone,
      doneTitles: chain.filter((c) => c.done).map((c) => short(c.title)),
      blocked,
      overdue: steps.some((s) => s.state === "overdue"),
      due,
      video: vid ? { pct: vid.percent ?? 0 } : null,
    });
  }
  return views;
}

function lessonLine(v: LessonView): string {
  if (v.allDone) return `${v.pos}-dars: barcha topshiriqlar bajarilgan.`;
  if (v.next) {
    let s = `${v.pos}-dars: hozir navbatda ${quoteTitle(v.next.title)} — u OCHIQ, bajarishingiz mumkin.`;
    if (v.next.kind === "task" && /^Savol-javob/i.test(v.next.title)) s += " Uni yuborganingizdan keyin keyingi savol-javob o'zi ochiladi.";
    else if (v.after) s += ` Undan keyingi ${quoteTitle(v.after)} shu topshiriq bajarilgach o'zi ochiladi.`;
    if (v.next.counted > 0 && v.next.max > 1) s += ` (Urinishlar: ${v.next.counted}/${v.next.max}.)`;
    if (v.overdue && v.due) s += ` Muddati ${when(v.due)} da o'tgan, lekin topshiriq yopilmaydi — hozir ham bajarsa bo'ladi (kechikkani uchun jarima bali bo'lishi mumkin).`;
    else if (v.due && v.due > Date.now()) s += ` Muddat: ${when(v.due)}.`;
    return s;
  }
  return `${v.pos}-dars: ${v.blocked}`;
}

/** Faktlarni tuzish: hukmni dastur chiqaradi. */
export async function buildFacts(groupId: string, userId: string, c: Classified, kind: "dm" | "group", text = ""): Promise<Facts> {
  const f: Facts = { intent: c.intent, lines: [], lessons: new Set(), must: [], closed: new Set(), escalate: null, restore: null };
  if (kind === "group") {
    // Guruh chatida shaxsiy holat aytilmaydi — faqat umumiy qoida.
    if (c.intent === "kamera") f.lines.push(...CAMERA_HELP);
    else if (["holat", "video", "yuborish", "muddat", "tolov"].includes(c.intent))
      f.lines.push("Aniq holatingizni tekshirib berishim uchun ustozga shaxsiy yozishmada yozing (skrinshot bilan).");
    return f;
  }
  const b: any = await billingInfo(groupId, userId).catch(() => null);
  if (b?.locked) {
    f.lines.push(`To'lov muddati o'tgani uchun darslar vaqtincha yopilgan. «Kurs to'lovi» bo'limida chekni yuboring — tasdiqlangach darslar yana ochiladi.`);
    if (c.intent === "tolov") f.escalate = { category: "payment", summary: c.summary };
    return f;
  }
  if (c.intent === "tolov" && PAY_LOCK_RE.test(latinize(c.screenshot_text || ""))) {
    // Ekranda qulf, tizimda esa to'lov tasdiqlangan — eski sahifa yoki xato: ustoz tekshirsin.
    f.lines.push("Tizimda to'lovingiz tasdiqlangan, darslaringiz hozir ochiq ko'rinadi. Sahifani yangilang (ilovani yopib qayta oching).");
    f.lines.push("Shunda ham «To'lov qilinmagani uchun darslar yopildi» chiqsa — ekran rasmini yuboring.");
    f.escalate = { category: "payment", summary: `Ekranda to'lov qulfi, tizimda to'lov ochiq: ${c.summary}` };
    return f;
  }
  const views = await lessonViews(groupId, userId);
  views.forEach((v) => {
    if (!v.next && !v.allDone) f.closed.add(v.pos);
  });
  const pick = (): LessonView[] => {
    if (c.lesson_number && views.some((v) => v.pos === c.lesson_number)) return views.filter((v) => v.pos === c.lesson_number);
    const pending = views.filter((v) => !v.allDone);
    return (pending.length ? pending : views).slice(-3);
  };
  const add = (vs: LessonView[]) =>
    vs.forEach((v) => {
      f.lessons.add(v.pos);
      f.lines.push(lessonLine(v));
      if (v.next) f.must.push(short(v.next.title));
    });

  switch (c.intent) {
    case "holat": {
      if (c.screenshot_text && /oldingi topshiriq/i.test(c.screenshot_text))
        f.lines.push("«Avval oldingi topshiriqni bajaring» — bu xato emas: topshiriqlar navbat bilan ochiladi, oldingisi bajarilgach keyingisi o'zi ochiladi.");
      const vs = pick();
      add(vs);
      // «Jo'natdim» deydi, tizimda esa og'zaki topshiriq qabul qilinmagan — saqlangan videoni qayta yuborish yo'li.
      const oral = vs.find((v) => v.next?.kind === "task");
      if (oral?.next && SAYS_SENT_RE.test(latinize(text + " " + c.summary))) {
        f.lines.push(`Tizimda ${quoteTitle(oral.next.title)} hali qabul qilinmagan. Yozilgan video telefoningizda saqlanadi — topshiriqni qayta oching va «Saqlangan videoni yuborish» tugmasini bosing.`);
        f.escalate = { category: "bug", summary: `Og'zaki topshiriq yuborilmagan (${oral.pos}-dars, ${oral.next.title}): ${c.summary}` };
      }
      break;
    }
    case "kamera":
      if (PROCTOR_RE.test(latinize(c.screenshot_text || "")) && !/(ruxsat|ochilma|ishlama)/.test(latinize(text))) {
        f.lines.push(PROCTOR_HELP);
        add(pick().slice(-1));
        break;
      }
      f.lines.push(...CAMERA_HELP);
      add(pick().slice(-1));
      f.lines.push("Shunda ham ishlamasa, qaysi telefon va brauzerdan kirayotganingizni yozing — ustozga yetkazaman.");
      break;
    case "video": {
      const vs = pick();
      const v = vs.find((x) => x.video) || views.filter((x) => x.video && !x.allDone).slice(-1)[0];
      if (v?.video) {
        f.lessons.add(v.pos);
        if (v.video.pct >= 90) {
          f.lines.push(`${v.pos}-dars video darsi ${v.video.pct}% ko'rilgan — shart bajarilgan.`);
          if (!v.allDone) add([v]); // video emas, keyingi topshiriq muammo bo'lishi mumkin — navbatdagisini ayt
        }
        else if (v.video.pct >= 50) {
          f.restore = v.pos;
          f.lines.push(`${v.pos}-dars video darsini ${v.video.pct}% ko'rgansiz. Video muammosi sababli ko'rishingizni to'liq deb belgiladim — asosiy topshiriqlar ochildi.`);
        } else f.lines.push(`${v.pos}-dars video darsi hozircha ${v.video.pct}% ko'rilgan. Sahifani yangilab, videoni qayta oching — ko'rgan joyingizdan davom etadi. Kamida 90% ko'rilgach asosiy topshiriqlar ochiladi. Oldinga o'tkazib yuborilgan qism hisoblanmaydi.`);
      } else {
        f.lines.push("Sahifani yangilab, videoni qayta oching — ko'rgan joyingizdan davom etadi.");
        add(vs.slice(-1));
      }
      f.lines.push("Muammo takrorlansa, qaysi qurilmadan kirayotganingizni yozing — ustozga yetkazaman.");
      break;
    }
    case "yuborish":
      f.lines.push("Yozilgan video telefoningizda saqlanib turadi — qayta yozish shart emas. Internet barqaror joyda topshiriqni qayta oching va «Saqlangan videoni yuborish» tugmasini bosing.");
      f.escalate = { category: "bug", summary: `Video yuborilmayapti: ${c.summary}` };
      add(pick().slice(-1));
      break;
    case "muddat":
      f.lines.push("Muddat o'tishi topshiriqni yopmaydi — hozir ham bajarsa bo'ladi; o'z vaqtida topshirilmagani uchun faqat 1 jarima bali yoziladi.");
      add(pick());
      if (/uzaytir|kechir|olib tashla|bekor|jarima/i.test(c.summary)) f.escalate = { category: "deadline", summary: c.summary };
      break;
    case "tolov":
      f.lines.push(b?.dueAt ? `To'lov holatingiz: keyingi to'lov sanasi ${when(b.dueAt)}.` : "To'lov bo'yicha ma'lumotni ustoz tekshiradi.");
      f.escalate = { category: "payment", summary: c.summary };
      break;
    case "taklif":
      f.lines.push("Taklifingiz uchun rahmat — ustozga yetkazdim.");
      f.escalate = { category: "unknown", summary: "TAKLIF: " + c.summary };
      break;
    case "rahmat":
      break;
    default:
      f.escalate = { category: c.emotional || /^SABABLI/.test(c.summary) ? "personal" : "unknown", summary: c.summary };
  }
  if (/^SABABLI/.test(c.summary) && !f.escalate) f.escalate = { category: "personal", summary: c.summary };
  if (c.emotional && !f.escalate) f.escalate = { category: "personal", summary: c.summary };
  return f;
}

/** Faktlarning o'zidan javob (AI ishlatilmaydi). */
export function factsText(f: Facts, escalated: boolean): string {
  const out = [...f.lines];
  if (escalated) out.push("Masalani ustozga ham yetkazdim — tez orada ko'rib chiqadi.");
  if (!out.length) return "";
  if (out.length === 1) return out[0];
  return out.map((l, i) => (i === 0 && !/^\d/.test(l) ? l : `• ${l}`)).join("\n");
}

const norm = (s: string) => s.toLowerCase().replace(/[‘’ʻʼ`´]/g, "'").replace(/\s+/g, " ");

/** AI javobini faktlarga solishtirish. Bo'sh massiv — javob to'g'ri. */
export function checkReply(reply: string, f: Facts, factText: string): string[] {
  const bad: string[] = [];
  const r = norm(reply), ft = norm(factText);
  for (const m of r.matchAll(/(\d{1,2})\s*-\s*dars/g)) if (!f.lessons.has(Number(m[1]))) bad.push(`faktlarda yo'q dars: ${m[1]}`);
  for (const m of r.matchAll(/(\d{1,3})\s*%/g)) if (!new RegExp(`(^|\\D)${m[1]}\\s*%`).test(ft) && !["80", "90"].includes(m[1])) bad.push(`faktlarda yo'q foiz: ${m[1]}%`);
  for (const m of r.matchAll(/\b(\d{1,2}[.:]\d{2})\b/g)) if (!ft.includes(m[1])) bad.push(`faktlarda yo'q vaqt/sana: ${m[1]}`);
  // «yopiq» da'vosi: faqat haqiqatan yopiq darsga aytilishi mumkin.
  for (const sent of r.split(/[.!?\n]+/)) {
    if (!/(yopiq|yopilgan|ochilmaydi|ochilmagan)/.test(sent)) continue;
    for (const m of sent.matchAll(/(\d{1,2})\s*-\s*dars/g)) {
      const n = Number(m[1]);
      if (f.lessons.has(n) && !f.closed.has(n) && !/(keyingi|oldingi|navbat|o'zi ochiladi|bajarilgach|yuborganingizdan)/.test(sent)) bad.push(`${n}-dars yopiq deyilgan, aslida ochiq`);
    }
  }
  for (const m of f.must) if (!r.includes(norm(m))) bad.push(`navbatdagi topshiriq aytilmagan: ${m}`);
  return bad;
}

export const WRITE_PROMPT = `Sen «Ustoz yordamchisi»san. Quyidagi FAKTLAR asosida o'quvchiga o'zbek tilida (lotin) qisqa, iliq va aniq javob yoz.
QAT'IY QOIDALAR:
- Faqat FAKTLARdagi ma'lumotni ayt. Yangi dars raqami, foiz, sana, vaqt yoki qoida qo'shma. Hech narsani o'zgartirma va talqin qilma.
- Topshiriq nomlarini FAKTLARdagidek yoz («Savol-javob 1» kabi).
- Markdown belgilarini (**, #, _) ishlatma. Har qatorni o'zbekcha so'z bilan boshla; arabcha so'z/iborani «» ichida yoz (masalan: «ذَهَبَ» so'zi — ketdi).
- «Siz» deb murojaat qil, 40-110 so'z, kerak bo'lsa 1-2-3 ro'yxat. Imzo yozma.
- Agar FAKTLAR bo'sh bo'lsa (o'quvchi rahmat aytgan yoki salomlashgan) — bir-ikki iliq gap yoz va yangi savol bo'lsa yozishini ayt.`;
