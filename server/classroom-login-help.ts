// Sinfxonaga qayta kira olmayotgan o'quvchilar uchun yordam.
//
// Ko'p o'quvchi boshqa brauzerda yoki o'rnatilgan ilovada (iPhone'da ilova alohida xotira) qaytadan kirishga majbur
// bo'ladi va qanday ro'yxatdan o'tganini (Telegram / Google / telefon) eslay olmaydi. Shu sababli:
//  • O'qituvchi o'quvchi kartasida kirish usullarini ko'radi va bir bosishda shaxsiy kirish havolasi (72 soat)
//    yoki telefon + yangi kirish kodi beradi.
//  • O'quvchi kirish sahifasida «Kira olmayapman» → telefonini yozadi → so'rov o'qituvchilarga Telegram bot
//    orqali tayyor kirish havolasi bilan boradi (havola faqat o'qituvchiga yuboriladi, o'quvchiga emas).
import type { Express, Request } from "express";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { hashPassword } from "./auth";
import { ClassError, requireStaff, route } from "./classroom";
import { myGroups } from "./classroom-staff";
import { botApi, botReady } from "./payment-bot";
import { ownerChats } from "./class-bot";

const P = "/api/platform/class";
const userOf = (req: Request) => String(req.session.userId);
const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
const LINK_HOURS = 72;

function portal() {
  try {
    const url = new URL(process.env.PLATFORM_APP_URL || "");
    if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
  } catch {}
  return "https://www.zamonaviytalim.uz";
}

/** O'quvchi uchun shaxsiy kirish havolasi: bosilsa hisobiga kiradi va sinfxonasi ochiladi. */
export async function studentLoginLink(userId: string, groupId: string | null) {
  const token = randomBytes(32).toString("base64url");
  const path = groupId ? `/sinfxona/${groupId}` : "/sinfxona";
  await pool.query(
    `INSERT INTO platform_link_tokens(token_hash,user_id,path,expires_at) VALUES($1,$2,$3,now()+make_interval(hours => $4))`,
    [createHash("sha256").update(token).digest("hex"), userId, path, LINK_HOURS],
  );
  await pool.query("DELETE FROM platform_link_tokens WHERE expires_at < now()");
  return { url: `${portal()}/api/platform/open?t=${token}`, hours: LINK_HOURS };
}

const phoneKey = (raw: string) => String(raw || "").replace(/\D/g, "").slice(-9);

async function staffStudent(staffId: string, studentId: string) {
  const groups = (await myGroups(staffId)).map((g) => g.id);
  if (!groups.length) fail(404, "O‘quvchi topilmadi");
  // Guruhdan chiqarilgan (removed) o'quvchiga ham yordam berish mumkin — qaytib kirib, o'qituvchiga yozishi uchun.
  const m = (
    await pool.query(
      "SELECT group_id, phone, status FROM cls_members WHERE user_id=$1 AND group_id = ANY($2::uuid[]) ORDER BY (status='active') DESC, joined_at DESC LIMIT 1",
      [studentId, groups],
    )
  ).rows[0];
  if (!m) fail(404, "O‘quvchi topilmadi");
  return m as { group_id: string; phone: string | null; status: string };
}

export async function loginMethods(userId: string) {
  const u = (await pool.query("SELECT phone, telegram_id, google_id, email, username, is_guest FROM users WHERE id=$1", [userId])).rows[0];
  if (!u) return null;
  return {
    phone: u.phone || null,
    telegram: !!u.telegram_id,
    google: !!u.google_id,
    email: u.google_id ? u.email || null : null,
    guest: !!u.is_guest,
  };
}

// Kirish sahifasidan keladigan so'rovlar: telefon bo'yicha 1 soatda 3 ta, umumiy 1 soatda 300 ta.
const recent = new Map<string, number[]>();
function allow(key: string, max: number) {
  const now = Date.now();
  const list = (recent.get(key) || []).filter((t) => now - t < 3600e3);
  if (list.length >= max) return false;
  list.push(now);
  recent.set(key, list);
  return true;
}

export function registerClassLoginHelp(app: Express) {
  // O'qituvchi: o'quvchining kirish usullari (o'quvchi kartasida ko'rinadi).
  app.get(P + "/staff/students/:userId/login", requireStaff, route(async (req) => {
    const sid = z.string().min(1).max(100).parse(req.params.userId);
    const m = await staffStudent(userOf(req), sid);
    return { methods: await loginMethods(sid), memberPhone: m.phone || null, status: m.status };
  }));

  // O'qituvchi: shaxsiy kirish havolasi (72 soat). O'quvchiga Telegram/SMS orqali yuboriladi.
  app.post(P + "/staff/students/:userId/login-link", requireStaff, route(async (req) => {
    const sid = z.string().min(1).max(100).parse(req.params.userId);
    const m = await staffStudent(userOf(req), sid);
    const u = (await pool.query("SELECT is_active FROM users WHERE id=$1", [sid])).rows[0];
    if (!u?.is_active) fail(409, "Bu hisob bloklangan");
    return studentLoginLink(sid, m.status === "active" ? m.group_id : null);
  }));

  // O'qituvchi: telefon + yangi kirish kodi. Telefoni yo'q hisobga (Telegram/Google) guruhdagi raqami biriktiriladi,
  // shundan keyin o'quvchi istalgan qurilmada «Telefon raqam bilan kirish» orqali kira oladi.
  app.post(P + "/staff/students/:userId/passcode", requireStaff, route(async (req) => {
    const sid = z.string().min(1).max(100).parse(req.params.userId);
    const m = await staffStudent(userOf(req), sid);
    const u = (await pool.query("SELECT id, phone, is_active, role FROM users WHERE id=$1", [sid])).rows[0];
    if (!u?.is_active) fail(409, "Bu hisob bloklangan");
    if (u.role !== "student") fail(403, "Faqat o‘quvchi hisobi uchun");
    let phone: string | null = u.phone;
    if (!phone) {
      const key = phoneKey(m.phone || "");
      if (!/^[1-9]\d{8}$/.test(key)) fail(400, "O‘quvchining guruhdagi telefon raqami yo‘q. Avval kirish havolasini yuboring");
      phone = "+998" + key;
      const taken = (await pool.query("SELECT id FROM users WHERE phone=$1 AND id<>$2", [phone, sid])).rows[0];
      if (taken) fail(409, "Bu telefon raqam boshqa hisobga biriktirilgan. O‘quvchiga kirish havolasini yuboring");
    }
    const alphabet = "23456789";
    const code = Array.from(randomBytes(6), (b) => alphabet[b % alphabet.length]).join("");
    await pool.query("UPDATE users SET phone=$2, password_hash=$3, updated_at=now() WHERE id=$1", [sid, phone, hashPassword(code)]);
    await pool.query("DELETE FROM phone_login_attempts WHERE phone=$1", [phone]).catch(() => undefined);
    return { phone, code };
  }));

  // O'quvchi (kirmagan holda): «Kira olmayapman». Javob doim bir xil — kim a'zo ekanini oshkor qilmaydi.
  app.post(P + "/login-help", route(async (req) => {
    const b = z.object({ phone: z.string().min(7).max(30), name: z.string().trim().max(80).optional() }).parse(req.body || {});
    const key = phoneKey(b.phone);
    const ok = { ok: true, message: "So‘rovingiz o‘qituvchiga yuborildi. Tez orada Telegram orqali shaxsiy kirish havolasi yuboriladi." };
    if (!/^[1-9]\d{8}$/.test(key)) fail(400, "Telefon raqamni to‘liq yozing, masalan +998 90 123 45 67");
    if (!allow("all", 300) || !allow("p:" + key, 3)) return ok;
    const rows = (
      await pool.query(
        `SELECT m.user_id, m.group_id, m.status, g.name AS group_name, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name
           FROM cls_members m JOIN users u ON u.id=m.user_id JOIN cls_groups g ON g.id=m.group_id
          WHERE g.demo_of IS NULL AND (right(regexp_replace(m.phone,'\\D','','g'),9)=$1 OR right(regexp_replace(COALESCE(u.phone,''),'\\D','','g'),9)=$1)
          ORDER BY (m.status='active') DESC, m.joined_at DESC LIMIT 1`,
        [key],
      )
    ).rows[0];
    if (!botReady()) return ok;
    const chats = new Map<string, string>();
    for (const o of await ownerChats()) chats.set(o.chat_id, o.user_id);
    if (rows) {
      const t = (
        await pool.query(
          `SELECT l.chat_id, u.id AS user_id FROM cls_group_staff gs JOIN cls_staff s ON s.user_id=gs.user_id AND s.active
             JOIN users u ON u.id=gs.user_id AND u.is_active JOIN telegram_bot_links l ON l.user_id=u.id
            WHERE gs.group_id=$1 AND gs.role='teacher'`,
          [rows.group_id],
        )
      ).rows;
      for (const r of t) chats.set(r.chat_id, r.user_id);
    }
    const typed = (b.name || "").trim();
    let text: string;
    let markup: any;
    if (rows) {
      const link = await studentLoginLink(rows.user_id, rows.status === "active" ? rows.group_id : null);
      text = [
        "🔑 O‘quvchi saytga kira olmayapti",
        `O‘quvchi: ${rows.name}${typed && typed !== rows.name ? ` (yozgan ismi: ${typed})` : ""}`,
        `Telefon: +998${key}`,
        `Guruh: ${rows.group_name}${rows.status === "active" ? "" : " (hozir guruhda emas)"}`,
        "",
        `Quyidagi shaxsiy kirish havolasini o‘quvchiga yuboring (${link.hours} soat amal qiladi). Bosganda o‘z hisobiga kiradi va sinfxonasi ochiladi:`,
        link.url,
      ].join("\n");
      markup = { inline_keyboard: [[{ text: "📤 O‘quvchiga ulashish", url: `https://t.me/share/url?url=${encodeURIComponent(link.url)}&text=${encodeURIComponent("Zamonaviy Ta’lim sinfxonasiga kirish havolangiz (boshqalarga bermang):")}` }]] };
    } else {
      text = ["🔑 Kira olmayapman — so‘rov", `Ism: ${typed || "—"}`, `Telefon: +998${key}`, "", "Bu raqam sinfxona guruhlarida topilmadi. O‘quvchi bilan bog‘lanib, qaysi raqam bilan qo‘shilganini aniqlang."].join("\n");
    }
    for (const chatId of chats.keys()) await botApi("sendMessage", { chat_id: chatId, text, ...(markup ? { reply_markup: markup } : {}), link_preview_options: { is_disabled: true } }).catch(() => undefined);
    return ok;
  }));
}
