// «Juho bilan arab tili» — sodda dars formati (Ko'r → Qoida → O'yin → Natija).
// Experience paketidagi gaplar (subtitr) va so'zlar ustiga qisqa qatlam: 1 ta qoida kartasi, 2–4 ta multik ichidagi savol,
// 6–12 ta tez o'yin va darsning 4–12 ta tayanch so'zi. Javoblar ochiq: bu bepul darslar, tekshiruv brauzerda bo'ladi.
import { z } from "zod";
import type { Experience } from "./experience";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/);
const text = (max: number) => z.string().trim().min(1).max(max);
const options = z.array(text(160)).min(2).max(4);
const answer = z.number().int().min(0).max(3);
const base = { id, prompt: text(200), explain: text(300).optional() };

export const playGameSchema = z.discriminatedUnion("kind", [
  /** Multikdagi gap chalinadi, ma'nosi tanlanadi. */
  z.object({ ...base, kind: z.literal("listen"), lineId: id, options, answer }),
  /** Oddiy tanlov; ar — katta arabcha matn (bo'sh joy «___» bo'lishi mumkin), lineId — javobdan keyin gap chalinadi. */
  z.object({ ...base, kind: z.literal("choice"), ar: text(200).optional(), lineId: id.optional(), options, answer }),
  /** Rasm (so'zning rasmi) va arabcha variantlar. */
  z.object({ ...base, kind: z.literal("image"), wordId: id, options, answer }),
  /** So'zlardan gap tuzish (tokens — to'g'ri tartib, extra — ortiqcha so'zlar). */
  z.object({ ...base, kind: z.literal("order"), lineId: id.optional(), uz: text(200), tokens: z.array(text(40)).min(2).max(7), extra: z.array(text(40)).max(2).default([]) }),
]);

export const playSchema = z.object({
  version: z.literal(1),
  words: z.array(id).min(4).max(12),
  rule: z.object({
    title: text(80),
    titleAr: text(80),
    text: text(400),
    cards: z.array(z.object({ name: text(40), hint: text(120), ar: text(60), uz: text(80) })).min(1).max(3),
    examples: z.array(z.object({ lineId: id, note: text(160).optional() })).min(1).max(4),
  }),
  checkpoints: z.array(z.object({ id, after: id, prompt: text(200), options, answer, explain: text(300).optional() })).min(1).max(4),
  games: z.array(playGameSchema).min(6).max(12),
  /** So'z boyligi (multik tartibida): asl shakli, multikdagi shakli va multikdagi gap (lineId). */
  vocab: z.array(z.object({ lemma: text(60), lemmaUz: text(120), form: text(80), formUz: text(160), lineId: id })).max(150).default([]),
});
export type Play = z.infer<typeof playSchema>;

/** Paketdagi gap/so'z ID'lariga mosligini tekshiradi; xatolar ro'yxatini qaytaradi. */
export function playIssues(p: Play, x: Experience): string[] {
  const out: string[] = [];
  const lines = new Map(x.segments.map((s, i) => [s.id, i]));
  const words = new Map(x.words.map((w) => [w.id, w]));
  const ids = [...p.checkpoints.map((c) => c.id), ...p.games.map((g) => g.id)];
  if (new Set(ids).size !== ids.length) out.push("Takroriy savol ID");
  if (new Set(p.words).size !== p.words.length) out.push("Takroriy so‘z");
  for (const w of p.words) if (!words.has(w)) out.push(`So‘z topilmadi: ${w}`);
  for (const e of p.rule.examples) if (!lines.has(e.lineId)) out.push(`Gap topilmadi: ${e.lineId}`);
  for (const v of p.vocab) if (!lines.has(v.lineId)) out.push(`So‘z boyligi — gap topilmadi: ${v.lineId}`);
  let last = -1;
  for (const c of p.checkpoints) {
    const i = lines.get(c.after);
    if (i === undefined) out.push(`Gap topilmadi: ${c.after}`);
    else if (i <= last) out.push("Savollar multik tartibida bo‘lsin");
    else last = i;
    if (c.answer >= c.options.length) out.push(`Javob raqami noto‘g‘ri: ${c.id}`);
  }
  for (const g of p.games) {
    if ("lineId" in g && g.lineId && !lines.has(g.lineId)) out.push(`Gap topilmadi: ${g.lineId}`);
    if ("answer" in g && g.answer >= g.options.length) out.push(`Javob raqami noto‘g‘ri: ${g.id}`);
    if (g.kind === "image" && !words.get(g.wordId)?.image) out.push(`Rasmli so‘z kerak: ${g.id}`);
  }
  return out;
}

/** Sayt pleeri uchun: subtitr qatorlari, so'zlar va sodda dars qatlami. */
export function playView(p: Play, x: Experience) {
  const words = new Map(x.words.map((w) => [w.id, w]));
  return {
    duration: x.duration,
    lines: x.segments.map((s) => ({
      id: s.id,
      start: s.start,
      end: s.end,
      uz: [...s.groups].sort((a, b) => a.order - b.order).map((g) => g.uz).join(" "),
      tokens: s.groups.flatMap((g) => g.tokens.map((t) => ({ t: t.text, m: t.meaning, p: t.partOfSpeech }))),
    })),
    words: p.words.map((wid) => {
      const w = words.get(wid)!;
      return { id: w.id, ar: w.word, uz: w.meaning, pos: w.partOfSpeech, image: w.image || null, lineId: w.segmentId };
    }),
    rule: p.rule,
    checkpoints: p.checkpoints,
    games: p.games.map((g) => (g.kind === "image" ? { ...g, image: words.get(g.wordId)!.image } : g)),
    vocab: p.vocab,
  };
}
