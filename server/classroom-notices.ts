// O'quvchiga bir martalik xabar: og'zaki vazifasi tekshirildi (baho, izoh) yoki «Qayta yozing» deb qaytarildi.
// Sinfxonada oyna bo'lib chiqadi; o'quvchi ko'rgach (yopsa yoki natijaga o'tsa) yozuv o'chiriladi — saqlanmaydi.
// Baho va izohning o'zi «Natijalar»da qoladi. Ochilmay qolganlari 30 kundan keyin o'chadi.
import type { Express, Request } from "express";
import { z } from "zod";
import { pool } from "./db";
import { requireAuth } from "./auth";
import { membership, route, uuid } from "./classroom";

const userOf = (req: Request) => String(req.session.userId);

/** Vazifa tekshirilganda/qaytarilganda chaqiriladi. Bir vazifaga bitta xabar: qayta baholansa yangilanadi. */
export async function addTaskNotice(userId: string, groupId: string, submissionId: string, kind: "graded" | "returned") {
  try {
    await pool.query(
      `INSERT INTO cls_student_notices(user_id,group_id,task_id,submission_id,kind)
       SELECT $1::varchar, $2::uuid, s.task_id, s.id, $4::text FROM cls_submissions s WHERE s.id=$3::uuid
       ON CONFLICT (user_id,group_id,task_id) DO UPDATE SET submission_id=EXCLUDED.submission_id, kind=EXCLUDED.kind, created_at=now()`,
      [userId, groupId, submissionId, kind],
    );
  } catch (e) {
    // Xabar yozilmasa ham baho saqlanadi — tekshiruv to'xtamasin.
    console.error("[task-notice]", (e as Error).message);
  }
}

export function registerClassNotices(app: Express) {
  const P = "/api/platform/class";
  /** O'quvchining ko'rilmagan xabarlari (vazifa, dars, ball, izoh — har doim joriy holatda). */
  app.get(P + "/groups/:id/notices", requireAuth, route(async (req, res) => {
    const id = uuid.parse(req.params.id), me = userOf(req);
    const m = await membership(id, me);
    if (m.teacher) return { items: [] };
    await pool.query("DELETE FROM cls_student_notices WHERE user_id=$1 AND created_at < now() - interval '30 days'", [me]);
    const rows = (
      await pool.query(
        `SELECT n.id, n.kind, n.created_at, t.id AS task_id, t.title, t.max_score, l.id AS lesson_id, l.title AS lesson_title,
                s.id AS submission_id, s.score, s.final_percent, s.comment, s.status, s.integrity, s.integrity_shared, s.video_deleted_at,
                s.approved_by, a.full_name AS approver_name
           FROM cls_student_notices n
           JOIN cls_submissions s ON s.id=n.submission_id
           JOIN cls_tasks t ON t.id=n.task_id JOIN cls_lessons l ON l.id=t.lesson_id
           LEFT JOIN users a ON a.id=s.approved_by
          WHERE n.user_id=$1 AND n.group_id=$2
          ORDER BY n.created_at DESC LIMIT 20`,
        [me, id],
      )
    ).rows;
    // Keyin holati o'zgargan bo'lsa (masalan, qayta topshirildi) — xabar eskirgan: ko'rsatilmaydi va o'chiriladi.
    const live = (r: any) => (r.kind === "graded" ? r.status === "graded" : r.status === "returned");
    const stale = rows.filter((r: any) => !live(r)).map((r: any) => r.id);
    if (stale.length) await pool.query("DELETE FROM cls_student_notices WHERE id = ANY($1::uuid[])", [stale]);
    return {
      viewOnly: !!res.locals.viewAs,
      items: rows
        .filter(live)
        .map((r: any) => ({
          id: r.id,
          kind: r.kind,
          taskId: r.task_id,
          title: r.title,
          lessonId: r.lesson_id,
          lessonTitle: r.lesson_title,
          score: r.score,
          maxScore: r.max_score,
          percent: r.final_percent,
          comment: r.comment || "",
          // Izoh kimning nomidan: tasdiqlagan ustoz.
          teacher: r.approved_by ? { id: r.approved_by, name: r.approver_name || "Ustoz" } : null,
          // O'qituvchi ko'rsatishga ruxsat bergan video tekshiruvi dalillari (skrinshotlar).
          evidence:
            r.integrity_shared && r.integrity?.suspicious && !r.video_deleted_at
              ? { submissionId: r.submission_id, summary: String(r.integrity.summary || ""), frames: (r.integrity.frames || []).map((f: any) => ({ n: f.n, t: f.t, reason: f.reason })) }
              : null,
          createdAt: r.created_at,
        })),
    };
  }));
  /** Ko'rildi — xabarlar o'chiriladi (ids berilmasa — shu guruhdagi hammasi). */
  app.post(P + "/groups/:id/notices/seen", requireAuth, route(async (req) => {
    const id = uuid.parse(req.params.id), me = userOf(req);
    const b = z.object({ ids: z.array(uuid).max(50).optional() }).parse(req.body || {});
    const r = b.ids
      ? await pool.query("DELETE FROM cls_student_notices WHERE user_id=$1 AND group_id=$2 AND id = ANY($3::uuid[])", [me, id, b.ids])
      : await pool.query("DELETE FROM cls_student_notices WHERE user_id=$1 AND group_id=$2", [me, id]);
    return { removed: r.rowCount || 0 };
  }));
}
