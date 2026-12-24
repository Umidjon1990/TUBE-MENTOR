// Kitob o'yinlari natijasi: qurilmadan kelgan ma'lumot tozalanadi va har dars bo'yicha yaxshisi qoladi.
import { z } from "zod";

export const gameDevice = z.string().regex(/^[A-Za-z0-9_-]{32,64}$/);
type Lesson = { st: number; acc: number; err: number; t: number; date: string; code: string };
type Progress = Record<string, unknown>;

const num = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : 0);
const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\x00-\x1f<>]/g, "").slice(0, max) : "");
const lesson = (v: any): Lesson | null =>
  v && typeof v === "object" && typeof v.acc === "number"
    ? { st: Math.max(1, num(v.st, 3)), acc: num(v.acc, 100), err: num(v.err, 9999), t: num(v.t, 86400), date: str(v.date, 20), code: str(v.code, 12) }
    : null;

export function mergeProgress(before: Progress | null, next: Progress): Progress {
  const old = before || {};
  const out: Progress = {};
  for (let i = 0; i < 60; i++) {
    const a = lesson(old["l" + i]), b = lesson(next["l" + i]);
    const best = a && b ? (b.acc >= a.acc ? b : a) : a || b;
    if (best) out["l" + i] = best;
  }
  const name = str(next.name, 24) || str(old.name, 24);
  if (name) out.name = name;
  // Seriya: oxirgi kuni yangirog'i olinadi.
  const day = (p: Progress) => (/^\d{4}-\d{2}-\d{2}$/.test(String(p.lastDay || "")) ? String(p.lastDay) : "");
  const src = day(next) >= day(old) ? next : old;
  if (day(src)) {
    out.lastDay = day(src);
    out.streak = num(src.streak, 9999);
  }
  const stickers = [old.stickers, next.stickers].flatMap((s) => (Array.isArray(s) ? s : [])).filter((s) => typeof s === "string" && /^\d{2}[ab]$/.test(s));
  if (stickers.length) out.stickers = [...new Set(stickers)].slice(0, 80);
  return out;
}
