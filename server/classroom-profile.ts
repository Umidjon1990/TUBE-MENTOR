// O'quvchi profili: rasm (avatar) va sinfxona ko'rinish sozlamalari.
// Muhim: shaxs users.id orqali taniladi — rasm va sozlamalar faqat ko'rinish; ballar, reyting va to'lovlarga ta'sir qilmaydi.
import type { Express, Request } from "express";
import { z } from "zod";
import { pool } from "./db";
import { requireAuth } from "./auth";
import { ClassError, membership, requireStaff, route, uuid } from "./classroom";
import { checkAttachment } from "./classroom-chat";
import { classStore } from "./class-storage";
import { myGroups } from "./classroom-staff";

const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
const userOf = (req: Request) => String(req.session.userId);

export const PREFS = z.object({
  bg: z.enum(["white", "lavender", "sky", "mint", "peach", "sand", "dots", "dawn"]).default("white"),
  accent: z.enum(["violet", "blue", "teal", "green", "orange", "pink"]).default("violet"),
  font: z.enum(["normal", "large", "xl"]).default("normal"),
  arabic: z.enum(["normal", "large", "xl"]).default("normal"),
  contrast: z.boolean().default(false),
  /** Qishki fon (1-dekabr – 1-mart): kun vaqtiga mos manzara va qor. Standart — yoqilgan. */
  winter: z.boolean().default(true),
});

/** Rasmlar xaritasi: userId → versiya (rasm manzilidagi ?v=, yangilansa kesh yangilanadi). */
async function avatarMap(ids: string[]) {
  if (!ids.length) return {};
  const rows = (
    await pool.query("SELECT id, (extract(epoch from avatar_at)*1000)::bigint AS v FROM users WHERE id = ANY($1::varchar[]) AND avatar_key IS NOT NULL", [ids])
  ).rows;
  return Object.fromEntries(rows.map((r: any) => [r.id, String(r.v)]));
}

export function registerClassProfile(app: Express) {
  const P = "/api/platform/class";

  app.get(P + "/me/profile", requireAuth, route(async (req) => {
    const u = (await pool.query("SELECT id, full_name, avatar_key, (extract(epoch from avatar_at)*1000)::bigint AS v, class_prefs FROM users WHERE id=$1", [userOf(req)])).rows[0];
    if (!u) fail(404, "Topilmadi");
    return { id: u.id, name: u.full_name, avatar: u.avatar_key ? String(u.v) : null, prefs: PREFS.parse(u.class_prefs || {}) };
  }));

  app.put(P + "/me/prefs", requireAuth, route(async (req) => {
    const prefs = PREFS.parse(req.body || {});
    await pool.query("UPDATE users SET class_prefs=$2 WHERE id=$1", [userOf(req), JSON.stringify(prefs)]);
    return { prefs };
  }));

  /** Rasm: brauzerda kvadrat qilib kesilib, kichraytirib yuboriladi (JPEG/PNG/WebP, 2 MB gacha). */
  app.post(P + "/me/avatar", requireAuth, route(async (req) => {
    const b = z.object({ data: z.string().min(10).max(3_000_000), mime: z.string().max(60) }).parse(req.body);
    const file = checkAttachment(Buffer.from(b.data, "base64"), b.mime, "avatar");
    if (file.kind !== "image") fail(415, "Rasm (JPG, PNG yoki WebP) yuboring");
    if (file.data.length > 2 * 1024 * 1024) fail(413, "Rasm 2 MB dan oshmasin");
    const me = userOf(req);
    const old = (await pool.query("SELECT avatar_key FROM users WHERE id=$1", [me])).rows[0]?.avatar_key;
    const key = `class/avatars/${me}-${Date.now()}.${file.ext}`;
    await classStore().put(key, file.data, file.mime);
    const v = (await pool.query("UPDATE users SET avatar_key=$2, avatar_at=now() WHERE id=$1 RETURNING (extract(epoch from avatar_at)*1000)::bigint AS v", [me, key])).rows[0].v;
    if (old) classStore().remove(old).catch(() => undefined);
    return { avatar: String(v) };
  }));

  app.delete(P + "/me/avatar", requireAuth, route(async (req) => {
    const me = userOf(req);
    const old = (await pool.query("SELECT avatar_key FROM users WHERE id=$1", [me])).rows[0]?.avatar_key;
    await pool.query("UPDATE users SET avatar_key=NULL, avatar_at=NULL WHERE id=$1", [me]);
    if (old) classStore().remove(old).catch(() => undefined);
    return { avatar: null };
  }));

  /** O'qituvchi noo'rin rasmni olib tashlaydi (o'z guruhlaridagi o'quvchi). */
  app.delete(P + "/staff/avatar/:userId", requireStaff, route(async (req) => {
    const userId = z.string().min(1).max(100).parse(req.params.userId);
    const groups = (await myGroups(userOf(req))).map((g: any) => g.id);
    const ok = (await pool.query("SELECT 1 FROM cls_members WHERE user_id=$1 AND group_id = ANY($2::uuid[])", [userId, groups])).rowCount;
    if (!ok) fail(404, "O‘quvchi topilmadi");
    await pool.query("UPDATE users SET avatar_key=NULL, avatar_at=NULL WHERE id=$1", [userId]);
    return { ok: true };
  }));

  /** Guruh a'zolari va o'qituvchilarining rasmlari (chat, reyting uchun). */
  app.get(P + "/groups/:id/avatars", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id);
    await membership(id, userOf(req));
    const ids = (
      await pool.query(
        `SELECT user_id FROM cls_members WHERE group_id=$1 AND status='active'
         UNION SELECT user_id FROM cls_group_staff WHERE group_id=$1
         UNION SELECT teacher_id FROM cls_groups WHERE id=$1 AND teacher_id IS NOT NULL`,
        [id],
      )
    ).rows.map((r: any) => r.user_id);
    return { avatars: await avatarMap(ids) };
  }));

  /** O'qituvchi xonasi uchun: barcha guruhlaridagi o'quvchilar rasmlari. */
  app.get(P + "/staff/avatars", requireStaff, route(async (req) => {
    const groups = (await myGroups(userOf(req))).map((g: any) => g.id);
    if (!groups.length) return { avatars: {} };
    const ids = (await pool.query("SELECT DISTINCT user_id FROM cls_members WHERE group_id = ANY($1::uuid[]) AND status='active'", [groups])).rows.map((r: any) => r.user_id);
    return { avatars: await avatarMap(ids) };
  }));

  /** Rasm fayli. Manzil versiyali (?v=) — uzoq keshlanadi. */
  app.get(P + "/avatar/:userId", requireAuth, async (req, res, next) => {
    try {
      const userId = z.string().min(1).max(100).parse(req.params.userId);
      const u = (await pool.query("SELECT avatar_key FROM users WHERE id=$1", [userId])).rows[0];
      const file = u?.avatar_key ? await classStore().get(u.avatar_key) : null;
      if (!file) return res.status(404).json({ message: "Rasm yo‘q" });
      res.set({ "Content-Type": file.mime || "image/jpeg", "Cache-Control": "private, max-age=2592000, immutable", "X-Content-Type-Options": "nosniff", "Content-Length": String(file.data.length) });
      res.end(file.data);
    } catch (e) {
      next(e);
    }
  });
}
