// Admin: jonli guruh uchun «Video darslik» guruhini ochish (bor bo'lsa — o'shani qaytaradi).
import type { Express, Request } from "express";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { pool } from "./db";
import { ClassError, requireStaff, route, staffRole, uuid } from "./classroom";

const P = "/api/platform/class";

export function registerVideoCourse(app: Express) {
  app.get(P + "/admin/groups/:id/video-group", requireStaff, route(async (req: Request) => {
    const id = uuid.parse(req.params.id);
    const g = (await pool.query("SELECT id,name,invite_code,monthly_price FROM cls_groups WHERE video_of=$1 AND NOT archived ORDER BY created_at LIMIT 1", [id])).rows[0];
    const src = (await pool.query("SELECT video_of FROM cls_groups WHERE id=$1", [id])).rows[0];
    return { videoGroup: g || null, videoOf: src?.video_of || null };
  }));
  app.post(P + "/admin/groups/:id/video-group", requireStaff, route(async (req: Request) => {
    if ((await staffRole(String(req.session.userId))) !== "admin") throw new ClassError(403, "Faqat admin uchun");
    const id = uuid.parse(req.params.id);
    const b = z.object({ price: z.number().int().min(0).max(100_000_000).default(300000), name: z.string().trim().min(2).max(120).optional() }).parse(req.body || {});
    const src = (await pool.query("SELECT * FROM cls_groups WHERE id=$1 AND video_of IS NULL AND demo_of IS NULL", [id])).rows[0];
    if (!src) throw new ClassError(404, "Jonli guruh topilmadi");
    const found = (await pool.query("SELECT id,name,invite_code,monthly_price FROM cls_groups WHERE video_of=$1 AND NOT archived ORDER BY created_at LIMIT 1", [id])).rows[0];
    if (found) return { group: found, created: false };
    const code = Array.from(randomBytes(10), (x) => "abcdefghjkmnpqrstuvwxyz23456789"[x % 31]).join("");
    const g = (
      await pool.query(
        `INSERT INTO cls_groups(course_id,name,invite_code,invite_active,auto_approve,allow_peer_dm,leaderboard_mode,late_penalty,teacher_id,
                               discipline,audience,offer_required,task_hours,billing_enabled,trial_days,grace_days,monthly_price,free_recording,video_of)
         SELECT course_id,$2,$3,true,false,false,leaderboard_mode,0,teacher_id,false,audience,offer_required,task_hours,true,0,grace_days,$4,true,id
           FROM cls_groups WHERE id=$1 RETURNING id,name,invite_code,monthly_price`,
        [id, b.name || `${src.name} · Video darslik`, code, b.price],
      )
    ).rows[0];
    await pool.query("INSERT INTO cls_group_staff(group_id,user_id,role) SELECT $2,user_id,role FROM cls_group_staff WHERE group_id=$1 ON CONFLICT DO NOTHING", [id, g.id]);
    return { group: g, created: true };
  }));
}
