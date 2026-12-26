import { z } from "zod";

/** So'm summasini matndan o'qiydi. Minglik ajratgich — bo'sh joy, nuqta, vergul yoki apostrof:
 *  "500000", "500 000", "500.000", "500,000", "500 000 so‘m" → 500000.
 *  Oxiridagi 1–2 xonali tiyin qismi tashlanadi: "250 000.00" → 250000, "220 000,00 UZS" → 220000, "500.000.00" → 500000.
 *  O'qib bo'lmasa — NaN. */
export function parseSum(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v) : NaN;
  if (typeof v !== "string") return NaN;
  const s = v
    .replace(/[\s\u00a0\u202f'’‘`ʼ]/g, "")
    .replace(/[^\d.,]/g, "")
    .replace(/[.,]\d{1,2}$/, "");
  const d = s.replace(/\D/g, "");
  return d ? Number(d) : NaN;
}

/** API'dagi summa maydoni: son yoki matn ("250 000", "250.000", "250 000.00") — butun so'mga aylanadi. */
export const sumField = (min = 1000, max = 100_000_000) =>
  z.preprocess(
    (v) => (v === null || v === undefined || v === "" ? v : parseSum(v)),
    z.number({ invalid_type_error: "Summani so‘mda yozing" }).int().min(min, "Summani so‘mda yozing").max(max, "Summa juda katta"),
  );
