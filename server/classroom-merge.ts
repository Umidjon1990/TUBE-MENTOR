// Admin: bir o'quvchining ikki hisobini (masalan, telefon + Telegram) bittaga birlashtirish.
// Sinfxonadagi barcha ishlar (qatnashuv, topshiriqlar, ko'rish, to'lovlar, chat) asosiy hisobga ko'chadi;
// Telegram kirishi ham asosiy hisobga o'tadi, ikkinchi hisob o'chiriladi (bloklanadi).
import type { Express, Request } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "./db";
import { ClassError, requireStaff, route, staffRole } from "./classroom";

const P = "/api/platform/class";
const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
const USER_COLS = ["user_id", "student_id", "sender_id", "recipient_id", "reporter_id", "peer_id", "blocked_id", "used_by"];
const RANK: Record<string, number> = { present: 3, late: 2, excused: 1, absent: 0 };

async function moveRows(c: PoolClient, table: string, col: string, from: string, to: string) {
  const t = `"${table}"`, k = `"${col}"`;
  await c.query("SAVEPOINT mv");
  try {
    const r = await c.query(`UPDATE ${t} SET ${k}=$2 WHERE ${k}=$1`, [from, to]);
    await c.query("RELEASE SAVEPOINT mv");
    return { moved: r.rowCount || 0, dropped: 0 };
  } catch (e: any) {
    await c.query("ROLLBACK TO SAVEPOINT mv");
    if (e?.code !== "23505") throw e;
  }
  // Takrorlanish bor: qatorma-qator ko'chiramiz, to'qnashganini (asosiy hisobda allaqachon bor) tashlab ketamiz.
  let moved = 0, dropped = 0;
  for (const { ctid } of (await c.query(`SELECT ctid::text FROM ${t} WHERE ${k}=$1`, [from])).rows) {
    await c.query("SAVEPOINT row");
    try {
      await c.query(`UPDATE ${t} SET ${k}=$2 WHERE ctid=$1::tid`, [ctid, to]);
      await c.query("RELEASE SAVEPOINT row");
      moved++;
    } catch (e: any) {
      await c.query("ROLLBACK TO SAVEPOINT row");
      if (e?.code !== "23505") throw e;
      await c.query(`DELETE FROM ${t} WHERE ctid=$1::tid`, [ctid]);
      dropped++;
    }
  }
  return { moved, dropped };
}

export function registerClassMerge(app: Express) {
  // Avvalgi birlashtirishda telefon ko'chib, kirish kodi ko'chmagan hisoblar uchun: kodni bloklangan hisobdan ko'chirish.
  app.post(P + "/admin/users/merge/passcode", requireStaff, route(async (req: Request) => {
    if ((await staffRole(String(req.session.userId))) !== "admin") fail(403, "Faqat admin uchun");
    const b = z.object({ fromId: z.string().min(1).max(100), toId: z.string().min(1).max(100) }).parse(req.body || {});
    const r = await pool.query(
      `UPDATE users t SET password_hash=f.password_hash, updated_at=now() FROM users f
        WHERE t.id=$2 AND f.id=$1 AND NOT f.is_active AND f.phone IS NULL AND t.phone IS NOT NULL AND f.password_hash IS NOT NULL AND t.role='student'`,
      [b.fromId, b.toId],
    );
    return { ok: !!r.rowCount };
  }));
  app.post(P + "/admin/users/merge", requireStaff, route(async (req: Request) => {
    if ((await staffRole(String(req.session.userId))) !== "admin") fail(403, "Faqat admin uchun");
    const b = z.object({ fromId: z.string().min(1).max(100), toId: z.string().min(1).max(100), dryRun: z.boolean().default(false) }).parse(req.body || {});
    if (b.fromId === b.toId) fail(400, "Bir xil hisob");
    const users = (await pool.query("SELECT id, role, full_name, telegram_id, google_id, phone, password_hash FROM users WHERE id = ANY($1::varchar[])", [[b.fromId, b.toId]])).rows;
    const from = users.find((u) => u.id === b.fromId), to = users.find((u) => u.id === b.toId);
    if (!from || !to) fail(404, "Hisob topilmadi");
    if (from.role !== "student" || to.role !== "student") fail(403, "Faqat o‘quvchi hisoblarini birlashtirish mumkin");
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      // Darslardagi belgilar: ikkalasida bo'lsa — yaxshirog'i qoladi (qatnashdi > kechikdi > uzrli > qatnashmadi).
      const marks = (await c.query(
        `SELECT f.session_id, f.status AS fs, t.status AS ts, f.seconds AS fsec FROM cls_marks f JOIN cls_marks t ON t.session_id=f.session_id AND t.user_id=$2 WHERE f.user_id=$1`,
        [b.fromId, b.toId],
      )).rows;
      const upgraded: string[] = [];
      for (const m of marks)
        if ((RANK[m.fs] ?? -1) > (RANK[m.ts] ?? -1)) {
          await c.query("UPDATE cls_marks SET status=$3, seconds=GREATEST(seconds,$4), decided_at=now() WHERE session_id=$1 AND user_id=$2", [m.session_id, b.toId, m.fs, m.fsec || 0]);
          upgraded.push(m.session_id);
        }
      // Ko'rish: ko'proq ko'rilgan yozuv qoladi.
      await c.query(
        `UPDATE cls_watch t SET buckets=f.buckets, duration=f.duration, percent=f.percent, updated_at=now() FROM cls_watch f
          WHERE f.session_id=t.session_id AND f.user_id=$1 AND t.user_id=$2 AND f.percent > t.percent`,
        [b.fromId, b.toId],
      );
      const cols = (await c.query(
        `SELECT c.table_name, c.column_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_name=c.table_name AND t.table_schema=c.table_schema
          WHERE c.table_schema='public' AND t.table_type='BASE TABLE' AND c.column_name = ANY($1::text[])
            AND (c.table_name LIKE 'cls\\_%' OR c.table_name IN ('free_course_progress','platform_resource_progress','platform_saved_words','platform_saved_guides','guide_access','guide_game','lesson_experience_progress','lesson_experience_attempts','experience_review_answers','mini_folders'))
          ORDER BY c.table_name, c.column_name`,
        [USER_COLS],
      )).rows as { table_name: string; column_name: string }[];
      const report: Record<string, { moved: number; dropped: number }> = {};
      for (const { table_name, column_name } of cols) {
        const r = await moveRows(c, table_name, column_name, b.fromId, b.toId);
        if (r.moved || r.dropped) report[`${table_name}.${column_name}`] = r;
      }
      // Bekor qilingan jarimalar: yaxshilangan darslar uchun "qatnashmadi" jarimasi olib tashlanadi.
      if (upgraded.length)
        await c.query("UPDATE cls_penalties SET cancelled=true WHERE user_id=$1 AND kind IN ('absent','late') AND ref = ANY($2::text[])", [b.toId, upgraded]);
      // Kirish usullari: Telegram/Google ikkinchi hisobdan asosiyga o'tadi (asosiyda bo'lmasa).
      const moveLogin: string[] = [];
      if (from.telegram_id && !to.telegram_id) moveLogin.push("telegram_id");
      if (from.google_id && !to.google_id) moveLogin.push("google_id");
      if (from.phone && !to.phone) moveLogin.push("phone");
      // Telefon bilan kirish kodi telefon bilan birga ko'chadi (Google/Telegram hisobidagi kod ishlatilmagan tasodifiy qiymat).
      if (moveLogin.includes("phone") && from.password_hash) moveLogin.push("password_hash");
      if (moveLogin.length) {
        const vals = moveLogin.map((k) => from[k]);
        await c.query(`UPDATE users SET ${moveLogin.filter((k) => k !== "password_hash").map((k) => `${k}=NULL`).join(",")} WHERE id=$1`, [b.fromId]);
        await c.query(`UPDATE users SET ${moveLogin.map((k, i) => `${k}=$${i + 2}`).join(",")}, updated_at=now() WHERE id=$1`, [b.toId, ...vals]);
      }
      if (!to.telegram_id && from.telegram_id)
        await c.query("UPDATE telegram_bot_links SET user_id=$2 WHERE user_id=$1 AND NOT EXISTS (SELECT 1 FROM telegram_bot_links WHERE user_id=$2)", [b.fromId, b.toId]);
      await c.query("DELETE FROM platform_sessions WHERE user_id=$1", [b.fromId]);
      await c.query("DELETE FROM platform_link_tokens WHERE user_id=$1", [b.fromId]);
      await c.query("UPDATE users SET is_active=false, session_version=session_version+1, updated_at=now() WHERE id=$1", [b.fromId]);
      await c.query(b.dryRun ? "ROLLBACK" : "COMMIT");
      return { ok: true, dryRun: b.dryRun, upgradedSessions: upgraded.length, loginMoved: moveLogin, report };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }));
}
