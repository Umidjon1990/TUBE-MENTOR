// Qo'llanmalar (kitoblar) uchun raqamli kirish:
// - kitob ichidagi bir martalik kod (stiker) yoki admin/sotuvchi telefon raqam orqali biriktiradi;
// - admin o'qituvchiga qo'llanma biriktiradi (bepul yoki Pro);
// - o'qituvchi materiallari (ish dasturi, PDF testlar, javoblar) faqat biriktirilgan o'qituvchiga beriladi.
import express, { type Express, type Request } from "express";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { requireAdmin, requireAuth } from "./auth";
import { classStore } from "./class-storage";
import { ClassError, route } from "./classroom";
import { codeBody, createCodes, printXlsx, serialText } from "./guide-codes";
import { gameDevice, mergeProgress } from "./guide-game";
import { platformKeyMatches } from "./platform-bridge";

const fail = (status: number, message: string): never => {
  throw new ClassError(status, message);
};
const guideId = z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,39}$/);
const userOf = (req: Request) => String(req.session.userId);

export const normPhone = (raw: unknown) => {
  const d = String(raw || "").replace(/\D/g, "");
  const local = d.length === 12 && d.startsWith("998") ? d.slice(3) : d.length === 9 ? d : "";
  return /^[1-9]\d{8}$/.test(local) ? "+998" + local : null;
};

/** Kodni taxmin qilib terishga qarshi: bir foydalanuvchiga soatiga 10 ta noto'g'ri urinish. */
const misses = new Map<string, number[]>();
function tooManyMisses(user: string) {
  const now = Date.now(),
    list = (misses.get(user) || []).filter((t) => now - t < 3600_000);
  misses.set(user, list);
  return list.length >= 10;
}
function miss(user: string) {
  misses.set(user, [...(misses.get(user) || []), Date.now()]);
}

async function userByPhone(raw: unknown) {
  const phone = normPhone(raw) || fail(400, "Telefon raqamni to‘liq yozing, masalan +998 90 123 45 67");
  const u = (await pool.query("SELECT id, full_name, phone FROM users WHERE phone=$1 AND is_active", [phone])).rows[0];
  return u || fail(404, "Bu raqam bilan ro‘yxatdan o‘tgan foydalanuvchi topilmadi. Avval saytda ro‘yxatdan o‘tsin.");
}
/**
 * O'qituvchiga ochiq qo'llanmalar: admin to'g'ridan-to'g'ri biriktirganlari + a'zo bo'lgan o'qituvchilar guruhlariga
 * biriktirilganlari (Bepul; admin tanlagan a'zoga Pro). Guruhdan chiqarilsa yoki guruh yopilsa — kirish ham yopiladi.
 * Bir nechta manba bo'lsa, yuqorisi olinadi ('pro' > 'free').
 */
export async function teacherGuides(user: string): Promise<{ guideId: string; tier: string }[]> {
  const r = await pool.query(
    `SELECT x.guide_id AS "guideId", max(x.tier) AS tier, min(x.since) AS since FROM (
       SELECT t.guide_id, t.tier, t.created_at AS since FROM guide_teachers t WHERE t.user_id=$1
       UNION ALL
       SELECT gg.guide_id, CASE WHEN p.user_id IS NULL THEN 'free' ELSE 'pro' END, gg.created_at
         FROM cls_members m
         JOIN cls_groups g ON g.id=m.group_id AND g.audience='teachers' AND NOT g.archived
         JOIN cls_group_guides gg ON gg.group_id=g.id
         LEFT JOIN cls_group_pro p ON p.group_id=g.id AND p.user_id=m.user_id AND p.guide_id=gg.guide_id
        WHERE m.user_id=$1 AND m.status='active'
     ) x JOIN users u ON u.id=$1 AND u.is_active GROUP BY x.guide_id ORDER BY min(x.since)`,
    [user],
  );
  return r.rows.map((x) => ({ guideId: x.guideId, tier: x.tier }));
}
async function isTeacherOf(user: string, guide: string) {
  return (await teacherGuides(user)).find((g) => g.guideId === guide)?.tier;
}
async function isAdmin(user: string) {
  return (await pool.query("SELECT 1 FROM users WHERE id=$1 AND role='admin' AND is_active", [user])).rowCount! > 0;
}

const MATERIAL_KINDS = ["program", "test", "answers", "other"] as const;

export function registerGuideAccess(app: Express) {
  const G = "/api/platform/guides";
  const A = "/api/platform/admin/guides";

  /* ---------------- O'quvchi va o'qituvchi ---------------- */
  app.get(G + "/access", requireAuth, route(async (req) => {
    const user = userOf(req);
    const [owned, teacher] = await Promise.all([
      pool.query("SELECT guide_id AS \"guideId\", source, created_at AS \"createdAt\" FROM guide_access WHERE user_id=$1 ORDER BY created_at DESC", [user]),
      teacherGuides(user),
    ]);
    return { owned: owned.rows, teacher };
  }));

  app.post(G + "/redeem", requireAuth, route(async (req) => {
    const user = userOf(req);
    if ((await pool.query("SELECT is_guest FROM users WHERE id=$1", [user])).rows[0]?.is_guest)
      fail(403, "Avval telefon raqam va parol bilan ro‘yxatdan o‘ting: kitob shu kabinetga butunlay bog‘lanadi.");
    if (tooManyMisses(user)) fail(429, "Juda ko‘p noto‘g‘ri urinish. Bir soatdan keyin qayta urinib ko‘ring.");
    const part = codeBody(z.object({ code: z.string().max(40) }).parse(req.body).code);
    if (!part) {
      miss(user);
      fail(400, "Kodni boshidagi 2 ta belgisi bilan to‘liq yozing, masalan K1-XXXX-XXXX.");
    }
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const row = (await c.query("SELECT * FROM guide_codes WHERE right(code,9)=$1 FOR UPDATE", [part])).rows[0];
      if (!row) {
        await c.query("ROLLBACK");
        miss(user);
        fail(404, "Bunday kod topilmadi. Harflarni qayta tekshiring.");
      }
      const code: string = row.code;
      if (row.blocked_at) {
        await c.query("ROLLBACK");
        fail(409, "Bu kod bekor qilingan. Kitobni qayerdan olganingizni yozib, bizga murojaat qiling.");
      }
      // used_at: kodni ishlatgan hisob o'chirilgan bo'lsa ham kod qayta ochilmaydi.
      if ((row.used_by || row.used_at) && row.used_by !== user) {
        await c.query("ROLLBACK");
        fail(409, "Bu kod ishlatilgan: u boshqa kabinetga bog‘langan.");
      }
      if (!row.used_by && (await c.query("SELECT 1 FROM guide_access WHERE user_id=$1 AND guide_id=$2", [user, row.guide_id])).rowCount) {
        await c.query("ROLLBACK");
        fail(409, "Bu kitob kabinetingizda allaqachon ochiq. Kod ishlatilmadi — uni saqlab qo‘ying.");
      }
      if (!row.used_by) await c.query("UPDATE guide_codes SET used_by=$2, used_at=now() WHERE code=$1", [code, user]);
      await c.query(
        "INSERT INTO guide_access(user_id,guide_id,source,ref) VALUES($1,$2,'code',$3) ON CONFLICT(user_id,guide_id) DO NOTHING",
        [user, row.guide_id, code],
      );
      await c.query("INSERT INTO platform_saved_guides(user_id,guide_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [user, row.guide_id]);
      await c.query("COMMIT");
      return { guideId: row.guide_id };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }));

  /** O'qituvchi kabineti: biriktirilgan qo'llanmalar va ularning materiallari (fayl o'zi emas, ro'yxat). */
  app.get(G + "/teacher", requireAuth, route(async (req) => {
    const user = userOf(req);
    const guides = await teacherGuides(user);
    const groups = (
      await pool.query(
        `SELECT g.id, g.name,
                (SELECT json_build_object('id',l.id,'title',l.title,'startsAt',l.starts_at,'status',l.status) FROM cls_live_sessions l
                  WHERE l.group_id=g.id AND l.status<>'cancelled' AND l.starts_at+make_interval(mins=>l.duration_minutes) > now()
                  ORDER BY l.starts_at LIMIT 1) AS live
           FROM cls_members m JOIN cls_groups g ON g.id=m.group_id
          WHERE m.user_id=$1 AND m.status='active' AND g.audience='teachers' AND NOT g.archived ORDER BY m.joined_at`,
        [user],
      )
    ).rows;
    // O'qituvchi tarifi: Standart — o'qituvchilar guruhida tasdiqlangan to'lov muddati ichida.
    const plan = (
      await pool.query(
        `SELECT max(m.paid_until) AS paid_until, (array_agg(g.id ORDER BY m.joined_at))[1] AS group_id
           FROM cls_members m JOIN cls_groups g ON g.id=m.group_id AND g.audience='teachers' AND NOT g.archived
          WHERE m.user_id=$1 AND m.status='active'`,
        [user],
      )
    ).rows[0];
    const paidUntil = plan?.paid_until || null;
    const ids = guides.map((g) => g.guideId);
    const mats = ids.length
      ? (await pool.query(
          "SELECT id, guide_id, kind, title, size, content_type FROM guide_materials WHERE guide_id = ANY($1) ORDER BY position, created_at",
          [ids],
        )).rows
      : [];
    return {
      groups,
      plan: { tier: paidUntil && new Date(paidUntil).getTime() > Date.now() ? "standart" : "free", paidUntil, groupId: plan?.group_id || null },
      guides: guides.map((g) => ({
        ...g,
        materials: mats.filter((m) => m.guide_id === g.guideId).map((m) => ({ id: m.id, kind: m.kind, title: m.title, size: m.size, type: m.content_type })),
      })),
    };
  }));

  /** Material fayli: faqat shu qo'llanmaga biriktirilgan o'qituvchi yoki admin. O'quvchilar hech qachon ololmaydi. */
  app.get(G + "/:id/materials/:mid", requireAuth, async (req, res, next) => {
    try {
      const guide = guideId.parse(req.params.id), user = userOf(req);
      const m = (await pool.query("SELECT * FROM guide_materials WHERE id=$1 AND guide_id=$2", [z.string().uuid().parse(req.params.mid), guide])).rows[0];
      if (!m || !((await isTeacherOf(user, guide)) || (await isAdmin(user)))) return res.status(404).json({ message: "Material topilmadi" });
      const file = await classStore().get(m.storage_key);
      if (!file) return res.status(404).json({ message: "Fayl topilmadi" });
      const name = encodeURIComponent(m.title.replace(/[\\/:*?"<>|]+/g, " ").trim() || "material") + (m.content_type === "application/pdf" ? ".pdf" : "");
      res.set({ "Content-Type": m.content_type, "Cache-Control": "private, no-store", "Content-Disposition": `inline; filename*=UTF-8''${name}` });
      res.send(file.data);
    } catch (e) {
      if (e instanceof z.ZodError) return res.status(404).json({ message: "Material topilmadi" });
      next(e);
    }
  });

  /* ---------------- O'qituvchilar guruhi: qo'llanma biriktirish va Pro (faqat admin) ---------------- */
  const C = "/api/platform/class/admin/groups";
  const teacherGroup = async (raw: unknown) => {
    const id = z.string().uuid().parse(raw);
    const g = (await pool.query("SELECT id, audience FROM cls_groups WHERE id=$1", [id])).rows[0];
    if (!g) fail(404, "Guruh topilmadi");
    if (g.audience !== "teachers") fail(400, "Qo‘llanma faqat o‘qituvchilar guruhiga biriktiriladi");
    return id;
  };
  app.put(C + "/:id/guides", requireAdmin, route(async (req) => {
    const id = await teacherGroup(req.params.id);
    const guides = z.object({ guides: z.array(guideId).max(100) }).parse(req.body).guides;
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("DELETE FROM cls_group_guides WHERE group_id=$1 AND NOT (guide_id = ANY($2))", [id, guides]);
      await c.query("DELETE FROM cls_group_pro WHERE group_id=$1 AND NOT (guide_id = ANY($2))", [id, guides]);
      for (const g of guides) await c.query("INSERT INTO cls_group_guides(group_id,guide_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [id, g]);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    return { guides };
  }));
  app.put(C + "/:id/pro", requireAdmin, route(async (req) => {
    const id = await teacherGroup(req.params.id);
    const b = z.object({ userId: z.string().min(1).max(100), guideId, on: z.boolean() }).parse(req.body);
    if (b.on) {
      const ok = (await pool.query(
        "SELECT 1 FROM cls_members m JOIN cls_group_guides gg ON gg.group_id=m.group_id AND gg.guide_id=$3 WHERE m.group_id=$1 AND m.user_id=$2 AND m.status='active'",
        [id, b.userId, b.guideId],
      )).rowCount;
      if (!ok) fail(400, "Pro faqat guruhning faol a’zosiga va guruhga biriktirilgan qo‘llanma bo‘yicha beriladi");
      await pool.query("INSERT INTO cls_group_pro(group_id,user_id,guide_id,granted_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [id, b.userId, b.guideId, userOf(req)]);
    } else await pool.query("DELETE FROM cls_group_pro WHERE group_id=$1 AND user_id=$2 AND guide_id=$3", [id, b.userId, b.guideId]);
    return { ok: true };
  }));

  /* ---------------- Kitob o'yini: 1 qurilma va yulduzlar ---------------- */
  async function owns(user: string, guide: string) {
    return (await pool.query("SELECT 1 FROM guide_access WHERE user_id=$1 AND guide_id=$2", [user, guide])).rowCount! > 0 || (await isAdmin(user));
  }
  const noBook = () => fail(403, "Bu kitob kabinetingizga qo‘shilmagan. Kitobdagi kodni kiriting.");
  const deviceHash = (d: string) => createHash("sha256").update(d).digest("hex");
  /** O'yin ochildi: shu qurilma faol bo'ladi, avvalgisi keyingi tekshiruvda yopiladi. */
  app.post(G + "/:id/game/open", requireAuth, route(async (req) => {
    const user = userOf(req), guide = guideId.parse(req.params.id), device = gameDevice.parse(req.body?.device);
    if (!(await owns(user, guide))) noBook();
    const r = await pool.query(
      `INSERT INTO guide_game(user_id,guide_id,device_hash,device_at) VALUES($1,$2,$3,now())
       ON CONFLICT(user_id,guide_id) DO UPDATE SET device_hash=excluded.device_hash, device_at=now() RETURNING progress`,
      [user, guide, deviceHash(device)],
    );
    return { userId: user, progress: r.rows[0].progress };
  }));
  /** Tekshiruv va saqlash: faqat faol qurilmadan. */
  app.post(G + "/:id/game/save", requireAuth, route(async (req) => {
    const user = userOf(req), guide = guideId.parse(req.params.id), device = gameDevice.parse(req.body?.device);
    if (!(await owns(user, guide))) noBook();
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const row = (await c.query("SELECT device_hash, progress FROM guide_game WHERE user_id=$1 AND guide_id=$2 FOR UPDATE", [user, guide])).rows[0];
      if (!row || row.device_hash !== deviceHash(device)) fail(409, "O‘yin boshqa qurilmada ochildi. Kitob bir vaqtda bitta qurilmada ishlaydi.");
      if (req.body?.progress && typeof req.body.progress === "object")
        await c.query("UPDATE guide_game SET progress=$3::jsonb, updated_at=now() WHERE user_id=$1 AND guide_id=$2", [user, guide, JSON.stringify(mergeProgress(row.progress, req.body.progress))]);
      await c.query("COMMIT");
      return { userId: user };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }));
  /** Sinov kodlari: ro'yxat faqat saytning yopiq omborida turadi, bu yerga xizmat kaliti bilan keladi. Bor kodga tegilmaydi. */
  app.post(G + "/service/test-codes", route(async (req) => {
    // Brauzerdan proksi orqali kelgan so'rovda mijoz sarlavhasi bo'ladi: unga ruxsat yo'q.
    if (!platformKeyMatches(req.get("x-platform-key")) || req.get("x-platform-user-agent") !== undefined || req.get("x-platform-client-ip") !== undefined) fail(403, "Xizmat ruxsati yo‘q");
    const b = z.object({ guideId, codes: z.array(z.string().regex(/^ZT-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/)).min(1).max(20) }).parse(req.body);
    const r = await pool.query(
      "INSERT INTO guide_codes(code,guide_id,batch) SELECT unnest($1::text[]),$2,'Sinov kodlari' ON CONFLICT DO NOTHING",
      [b.codes, b.guideId],
    );
    return { added: r.rowCount };
  }));

  /** Kelishilgan nashr partiyasi: bor bo'lsa tegilmaydi, kodlar javobda qaytmaydi (faqat admin yuklab oladi). */
  app.post(G + "/service/batch", route(async (req) => {
    // Brauzerdan proksi orqali kelgan so'rovda mijoz sarlavhasi bo'ladi: unga ruxsat yo'q.
    if (!platformKeyMatches(req.get("x-platform-key")) || req.get("x-platform-user-agent") !== undefined || req.get("x-platform-client-ip") !== undefined) fail(403, "Xizmat ruxsati yo‘q");
    const b = z.object({ guideId, batch: z.string().trim().min(3).max(60), count: z.number().int().min(1).max(10000) }).parse(req.body);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock(hashtext('guide_codes:' || $1))", [b.guideId]);
      const n = (await c.query("SELECT count(*)::int AS n FROM guide_codes WHERE guide_id=$1 AND batch=$2", [b.guideId, b.batch])).rows[0].n;
      const made = n ? null : await createCodes(c, b.guideId, b.batch, b.count, null);
      await c.query("COMMIT");
      return { created: made ? made.codes.length : 0, total: n || b.count };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }));

  /* ---------------- Admin ---------------- */
  /** Kod kimga bog'langan: xaridorga yordam berishdan oldin egasini tekshirish uchun. */
  app.get(A + "/codes/lookup", requireAdmin, route(async (req) => {
    const raw = String(req.query.code || "").slice(0, 40).toUpperCase().trim();
    // Qatlam ustidagi tartib raqami (K1-00001) yoki kodning o'zi.
    const num = /^([A-Z][A-Z0-9])[- ]?(\d{5})$/.exec(raw);
    const part = num ? null : codeBody(raw) || fail(400, "Kodni K1-XXXX-XXXX yoki tartib raqamini K1-00001 ko‘rinishida yozing");
    const r = (await pool.query(
      `SELECT g.code, g.guide_id AS "guideId", g.batch, g.serial, g.used_at AS "usedAt", g.blocked_at AS "blockedAt", u.id AS "userId", u.full_name AS "fullName", u.phone
         FROM guide_codes g LEFT JOIN users u ON u.id=g.used_by LEFT JOIN guide_code_series s ON s.guide_id=g.guide_id
        WHERE ` + (num ? "coalesce(s.prefix,'ZT')=$1 AND g.serial=$2" : "right(g.code,9)=$1"), num ? [num[1], Number(num[2])] : [part])).rows[0];
    return r || fail(404, "Bunday kod yaratilmagan");
  }));
  app.get(A + "/summary", requireAdmin, route(async () => {
    const q = (sql: string) => pool.query(sql).then((r) => r.rows);
    const [codes, access, teachers, materials] = await Promise.all([
      q("SELECT guide_id, count(*)::int AS total, count(used_by)::int AS used FROM guide_codes GROUP BY guide_id"),
      q("SELECT guide_id, count(*)::int AS n FROM guide_access GROUP BY guide_id"),
      q("SELECT guide_id, count(*)::int AS n FROM guide_teachers GROUP BY guide_id"),
      q("SELECT guide_id, count(*)::int AS n FROM guide_materials GROUP BY guide_id"),
    ]);
    const out: Record<string, { codes: number; used: number; learners: number; teachers: number; materials: number }> = {};
    const at = (id: string) => (out[id] ??= { codes: 0, used: 0, learners: 0, teachers: 0, materials: 0 });
    for (const r of codes) Object.assign(at(r.guide_id), { codes: r.total, used: r.used });
    for (const r of access) at(r.guide_id).learners = r.n;
    for (const r of teachers) at(r.guide_id).teachers = r.n;
    for (const r of materials) at(r.guide_id).materials = r.n;
    return { guides: out };
  }));

  app.get(A + "/:id", requireAdmin, route(async (req) => {
    const guide = guideId.parse(req.params.id);
    const [series, batches, access, teachers, materials] = await Promise.all([
      pool.query("SELECT prefix FROM guide_code_series WHERE guide_id=$1", [guide]),
      pool.query("SELECT batch, count(*)::int AS total, count(used_at)::int AS used, count(blocked_at)::int AS blocked, min(serial) AS \"from\", max(serial) AS \"to\", min(created_at) AS created_at FROM guide_codes WHERE guide_id=$1 GROUP BY batch ORDER BY min(created_at) DESC", [guide]),
      pool.query("SELECT a.user_id, u.full_name, u.phone, a.source, a.created_at FROM guide_access a JOIN users u ON u.id=a.user_id WHERE a.guide_id=$1 ORDER BY a.created_at DESC LIMIT 300", [guide]),
      pool.query("SELECT t.user_id, u.full_name, u.phone, t.tier, t.created_at FROM guide_teachers t JOIN users u ON u.id=t.user_id WHERE t.guide_id=$1 ORDER BY t.created_at", [guide]),
      pool.query("SELECT id, kind, title, size, content_type, created_at FROM guide_materials WHERE guide_id=$1 ORDER BY position, created_at", [guide]),
    ]);
    return { prefix: series.rows[0]?.prefix || null, batches: batches.rows, access: access.rows, teachers: teachers.rows, materials: materials.rows };
  }));

  app.post(A + "/:id/codes", requireAdmin, route(async (req) => {
    const guide = guideId.parse(req.params.id);
    const b = z.object({ count: z.number().int().min(1).max(10000), batch: z.string().trim().max(60).optional() }).parse(req.body);
    const batch = b.batch || new Date().toISOString().slice(0, 10) + " · " + b.count + " ta";
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const made = await createCodes(c, guide, batch, b.count, userOf(req));
      await c.query("COMMIT");
      return { batch, ...made };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }));

  /** Yangi qo'llanmaning kod belgisi (masalan Juho uchun JH). Kod yaratilgach o'zgarmaydi. */
  app.post(A + "/:id/series", requireAdmin, route(async (req) => {
    const guide = guideId.parse(req.params.id);
    const prefix = z.object({ prefix: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]$/, "Belgi 2 ta: harf, keyin harf yoki raqam") }).parse(req.body).prefix;
    if (prefix === "ZT") fail(400, "ZT belgisi band");
    if ((await pool.query("SELECT 1 FROM guide_code_series WHERE prefix=$1 AND guide_id<>$2", [prefix, guide])).rowCount) fail(409, `${prefix} belgisi boshqa qo‘llanmaga berilgan`);
    if ((await pool.query("SELECT 1 FROM guide_codes WHERE guide_id=$1 AND serial IS NOT NULL LIMIT 1", [guide])).rowCount) fail(409, "Bu qo‘llanmaga kod yaratilgan, belgisini o‘zgartirib bo‘lmaydi");
    await pool.query("INSERT INTO guide_code_series(guide_id,prefix) VALUES($1,$2) ON CONFLICT(guide_id) DO UPDATE SET prefix=excluded.prefix", [guide, prefix]);
    return { prefix };
  }));

  /** Yo'qolgan partiya: raqam oralig'ini bekor qilish yoki qaytarish. Ishlatilganlarga tegilmaydi. */
  app.post(A + "/:id/codes/block", requireAdmin, route(async (req) => {
    const guide = guideId.parse(req.params.id);
    const b = z.object({ from: z.number().int().min(1), to: z.number().int().min(1), on: z.boolean() }).refine((v) => v.to >= v.from, "Oraliq noto‘g‘ri").parse(req.body);
    const r = await pool.query(
      `UPDATE guide_codes SET blocked_at=${b.on ? "now()" : "NULL"} WHERE guide_id=$1 AND serial BETWEEN $2 AND $3 AND used_at IS NULL AND blocked_at IS ${b.on ? "" : "NOT "}NULL`,
      [guide, b.from, b.to],
    );
    return { changed: r.rowCount };
  }));

  /** Bosmaxona fayli: faqat raqam va kod, tartib bilan. xlsx — jadval, csv — InDesign Data Merge, txt — faqat kodlar. */
  app.get(A + "/:id/print.:kind", requireAdmin, route(async (req, res) => {
    const guide = guideId.parse(req.params.id), kind = z.enum(["xlsx", "csv", "txt"]).parse(req.params.kind);
    const batch = z.string().min(1).max(60).parse(req.query.batch);
    const rows = (await pool.query("SELECT code, serial, used_at, blocked_at FROM guide_codes WHERE guide_id=$1 AND batch=$2 AND serial IS NOT NULL ORDER BY serial", [guide, batch])).rows;
    if (!rows.length) fail(404, "Bu partiyada bosma kod yo‘q");
    if (new Set(rows.map((r) => r.code.slice(-9))).size !== rows.length) fail(500, "Faylda takror kod topildi, yuklash to‘xtatildi");
    const list = rows.filter((r) => !r.used_at && !r.blocked_at).map((r) => ({ serial: serialText(r.code.slice(0, 2), r.serial), code: r.code as string }));
    const name = `${guide}-${list.length}-kod.${kind}`;
    res.set({ "Cache-Control": "private, no-store", "Content-Disposition": `attachment; filename="${name}"` });
    if (kind === "xlsx") res.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").send(await printXlsx(list, name));
    else if (kind === "csv") res.type("text/csv; charset=utf-8").send(["raqam,kod", ...list.map((x) => x.serial + "," + x.code)].join("\r\n") + "\r\n");
    else res.type("text/plain; charset=utf-8").send(list.map((x) => x.code).join("\r\n") + "\r\n");
  }));

  /** Bosmaxona/stiker uchun ro'yxat (CSV). Ishlatilganlar ham belgilanadi. */
  app.get(A + "/:id/codes.csv", requireAdmin, route(async (req, res) => {
    const guide = guideId.parse(req.params.id);
    const batch = typeof req.query.batch === "string" ? req.query.batch : null;
    const rows = (await pool.query(
      "SELECT code, batch, used_at FROM guide_codes WHERE guide_id=$1 AND ($2::text IS NULL OR batch=$2) ORDER BY created_at, code",
      [guide, batch],
    )).rows;
    const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const csv = ["kod,qo'llanma,partiya,ishlatilgan", ...rows.map((r) => [r.code, guide, esc(r.batch), r.used_at ? "ha" : ""].join(","))].join("\n");
    res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${guide}-kodlar.csv"` });
    res.send("﻿" + csv);
  }));

  app.post(A + "/:id/grant", requireAdmin, route(async (req) => {
    const guide = guideId.parse(req.params.id);
    const u = await userByPhone(req.body?.phone);
    await pool.query("INSERT INTO guide_access(user_id,guide_id,source,ref) VALUES($1,$2,'admin',$3) ON CONFLICT(user_id,guide_id) DO NOTHING", [u.id, guide, userOf(req)]);
    await pool.query("INSERT INTO platform_saved_guides(user_id,guide_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [u.id, guide]);
    return { userId: u.id, name: u.full_name };
  }));
  app.delete(A + "/:id/access/:userId", requireAdmin, route(async (req) => {
    await pool.query("DELETE FROM guide_access WHERE guide_id=$1 AND user_id=$2", [guideId.parse(req.params.id), String(req.params.userId)]);
  }));

  app.post(A + "/:id/teachers", requireAdmin, route(async (req) => {
    const guide = guideId.parse(req.params.id);
    const tier = z.enum(["free", "pro"]).default("free").parse(req.body?.tier);
    const u = await userByPhone(req.body?.phone);
    await pool.query(
      "INSERT INTO guide_teachers(user_id,guide_id,tier,assigned_by) VALUES($1,$2,$3,$4) ON CONFLICT(user_id,guide_id) DO UPDATE SET tier=excluded.tier",
      [u.id, guide, tier, userOf(req)],
    );
    return { userId: u.id, name: u.full_name, tier };
  }));
  app.delete(A + "/:id/teachers/:userId", requireAdmin, route(async (req) => {
    await pool.query("DELETE FROM guide_teachers WHERE guide_id=$1 AND user_id=$2", [guideId.parse(req.params.id), String(req.params.userId)]);
  }));

  /** Material yuklash: tana — faylning o'zi (PDF), nomi va turi so'rov qatorida. */
  app.post(
    A + "/:id/materials",
    requireAdmin,
    express.raw({ type: ["application/pdf", "application/octet-stream"], limit: "20mb" }),
    route(async (req) => {
      const guide = guideId.parse(req.params.id);
      const q = z.object({ title: z.string().trim().min(2).max(160), kind: z.enum(MATERIAL_KINDS) }).parse(req.query);
      const data = req.body as Buffer;
      if (!Buffer.isBuffer(data) || data.length < 5 || data.subarray(0, 5).toString() !== "%PDF-") fail(400, "Faqat PDF fayl yuklang");
      const id = randomUUID(), key = `guides/${guide}/${id}.pdf`;
      await classStore().put(key, data, "application/pdf");
      const pos = (await pool.query("SELECT coalesce(max(position),0)+1 AS p FROM guide_materials WHERE guide_id=$1", [guide])).rows[0].p;
      await pool.query(
        "INSERT INTO guide_materials(id,guide_id,kind,title,storage_key,content_type,size,position) VALUES($1,$2,$3,$4,$5,'application/pdf',$6,$7)",
        [id, guide, q.kind, q.title, key, data.length, pos],
      );
      return { id };
    }),
  );
  app.delete(A + "/:id/materials/:mid", requireAdmin, route(async (req) => {
    const m = (await pool.query("DELETE FROM guide_materials WHERE id=$1 AND guide_id=$2 RETURNING storage_key", [z.string().uuid().parse(req.params.mid), guideId.parse(req.params.id)])).rows[0];
    if (m) await classStore().remove(m.storage_key).catch(() => {});
  }));
}
