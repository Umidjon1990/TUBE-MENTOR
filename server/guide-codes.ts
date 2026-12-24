// Bosma kitob kodlari: yaratish (takrorsiz, tartib raqamli) va bosmaxona fayllari.
import { randomInt } from "node:crypto";
import type { PoolClient } from "pg";
import ExcelJS from "exceljs";

/** Chalkash belgilarsiz alifbo (0/O, 1/I/L yo'q): stikerdan qo'lda terish oson. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const body = () => {
  let s = "";
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s.slice(0, 4) + "-" + s.slice(4);
};
export const serialText = (prefix: string, n: number) => prefix + "-" + String(n).padStart(5, "0");

/** Kod oxiridagi XXXX-XXXX qismi: baza bo'yicha yagona, shuning uchun qidiruv shu bilan. */
export function codeBody(raw: string) {
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const b = s.length === 10 ? s.slice(2) : s;
  return b.length === 8 ? b.slice(0, 4) + "-" + b.slice(4) : null;
}

/** Tranzaksiya ichida chaqiriladi: son to'liq chiqmasa yoki tekshiruv o'tmasa xato beradi, hech narsa saqlanmaydi. */
export async function createCodes(c: PoolClient, guide: string, batch: string, count: number, by: string | null) {
  await c.query("SELECT pg_advisory_xact_lock(hashtext('guide_codes:' || $1))", [guide]);
  const prefix: string = (await c.query("SELECT prefix FROM guide_code_series WHERE guide_id=$1", [guide])).rows[0]?.prefix || "ZT";
  const start: number = (await c.query("SELECT coalesce(max(serial),0)::int AS n FROM guide_codes WHERE guide_id=$1", [guide])).rows[0].n;
  const codes: string[] = [];
  for (let round = 0; codes.length < count; round++) {
    if (round > 50) throw new Error("Kodlar to‘liq yaratilmadi");
    const fresh = new Set<string>();
    while (fresh.size < Math.min(1000, count - codes.length)) fresh.add(prefix + "-" + body());
    const list = [...fresh];
    const r = await c.query(
      `INSERT INTO guide_codes(code,guide_id,batch,created_by,serial)
       SELECT x.code,$2,$3,$4,$5::int+x.n::int FROM unnest($1::text[]) WITH ORDINALITY AS x(code,n)
       ON CONFLICT DO NOTHING RETURNING code, serial`,
      [list, guide, batch, by, start + codes.length],
    );
    // Takror chiqqan bo'lsa raqamlar orasida bo'shliq qolmasin: shu qism tartib bilan qayta raqamlanadi.
    const kept = r.rows.sort((a, b) => a.serial - b.serial).map((x) => x.code as string);
    if (kept.length !== list.length) {
      await c.query("UPDATE guide_codes SET serial=NULL WHERE code = ANY($1::text[])", [kept]);
      await c.query("UPDATE guide_codes g SET serial=$2::int+x.n::int FROM unnest($1::text[]) WITH ORDINALITY AS x(code,n) WHERE g.code=x.code", [kept, start + codes.length]);
    }
    codes.push(...kept);
  }
  const check = (await c.query(
    `SELECT count(*)::int AS n, count(DISTINCT right(code,9))::int AS uniq, min(serial) AS a, max(serial) AS b,
            count(*) FILTER (WHERE left(code,3) <> $3)::int AS wrong
       FROM guide_codes WHERE guide_id=$1 AND serial > $2`, [guide, start, prefix + "-"])).rows[0];
  if (check.n !== count || check.uniq !== count || check.a !== start + 1 || check.b !== start + count || check.wrong) throw new Error("Kodlar tekshiruvdan o‘tmadi");
  return { codes, prefix, from: start + 1, to: start + count };
}

export async function printXlsx(rows: { serial: string; code: string }[], title: string) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Kodlar", { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = [{ header: "Raqam", key: "serial", width: 14 }, { header: "Kod", key: "code", width: 20 }];
  ws.getRow(1).font = { bold: true };
  // Matn formati: Excel kod yoki raqamni o'zgartirib yubormasin.
  ws.getColumn(1).numFmt = "@";
  ws.getColumn(2).numFmt = "@";
  ws.addRows(rows);
  ws.getColumn(2).font = { name: "Consolas", size: 12 };
  wb.title = title;
  return Buffer.from(await wb.xlsx.writeBuffer());
}
