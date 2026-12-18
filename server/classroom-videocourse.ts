// Video darslik guruhi: jonli darssiz, o'z sur'atida o'qiladigan guruh.
//
// cls_groups.video_of = jonli guruh. Kurs, darslar, ochilish sanalari va Zoom yozuvlari o'sha jonli guruhdan olinadi:
// jonli guruhda dars o'tib, yozuvi tayyor bo'lsa (yoki tayyor video dars sanasi kelsa) video guruhda ham paydo bo'ladi.
// Video o'quvchida jonli dars, Zoom, qatnashuv, muddat va jarima yo'q. Har dars: yozuv (≥90%) → tezkor topshiriq →
// asosiy vazifalar; hammasi topshirilgach keyingi dars ochiladi. To'lov — oddiy guruh kabi (oylik, chek, chegirma).
import { pool } from "./db";

/** Video darslik guruhi bo'lsa — manba (jonli) guruh id, aks holda null. */
export async function videoSourceOf(groupId: string): Promise<string | null> {
  return ((await pool.query("SELECT video_of FROM cls_groups WHERE id=$1", [groupId])).rows[0]?.video_of as string) || null;
}

/** Video o'quvchi bu darsning hamma bosqichini topshirganmi (yozuv ≥90%, tezkor, test, vazifalar, qismlar). */
export async function videoCompleted(groupId: string, sourceId: string, userId: string): Promise<Set<string>> {
  const rows = (
    await pool.query(
      `SELECT l.id,
              COALESCE((SELECT jsonb_array_length(q.questions) FROM cls_quick_quizzes q WHERE q.lesson_id=l.id),0) AS quick_n,
              EXISTS(SELECT 1 FROM cls_quick_attempts a WHERE a.group_id=$1::uuid AND a.lesson_id=l.id AND a.user_id=$3::text AND a.submitted_at IS NOT NULL AND NOT a.practice) AS quick_done,
              EXISTS(SELECT 1 FROM cls_quizzes z WHERE z.lesson_id=l.id) AS has_quiz,
              EXISTS(SELECT 1 FROM cls_attempts a WHERE a.group_id=$1::uuid AND a.lesson_id=l.id AND a.user_id=$3::text AND a.submitted_at IS NOT NULL AND NOT a.practice) AS quiz_done,
              (SELECT count(*) FROM cls_tasks t WHERE t.lesson_id=l.id
                 AND NOT EXISTS(SELECT 1 FROM cls_submissions s WHERE s.task_id=t.id AND s.group_id=$1::uuid AND s.user_id=$3::text AND s.status IN ('submitted','graded')))::int AS tasks_left,
              (SELECT count(*) FROM cls_parts p WHERE p.lesson_id=l.id AND NOT COALESCE((p.data->>'previewOnly')::boolean,false)
                 AND NOT EXISTS(SELECT 1 FROM cls_part_attempts pa WHERE pa.part_id=p.id AND pa.group_id=$1::uuid AND pa.user_id=$3::text::text AND pa.submitted_at IS NOT NULL AND NOT pa.practice))::int AS parts_left,
              (SELECT w.percent FROM cls_live_sessions s JOIN cls_watch w ON w.session_id=s.id AND w.user_id=$3::text
                 WHERE s.group_id=$2::uuid AND s.lesson_id=l.id AND s.status<>'cancelled' ORDER BY s.starts_at DESC LIMIT 1) AS rec_pct,
              EXISTS(SELECT 1 FROM cls_live_sessions s WHERE s.group_id=$2::uuid AND s.lesson_id=l.id AND s.status<>'cancelled') AS has_session,
              (SELECT v.percent FROM cls_video_watch v WHERE v.group_id=$1::uuid AND v.lesson_id=l.id AND v.user_id::text=$3::text) AS vid_pct,
              EXISTS(SELECT 1 FROM cls_video_files f WHERE f.source_key=l.source_key) AS has_video
         FROM cls_groups g JOIN cls_lessons l ON l.course_id=g.course_id WHERE g.id=$1::uuid`,
      [groupId, sourceId, userId],
    )
  ).rows;
  const done = new Set<string>();
  for (const r of rows) {
    const watched = r.has_video ? (r.vid_pct || 0) >= 90 : r.has_session ? (r.rec_pct || 0) >= 90 : true;
    if (watched && (r.quick_n === 0 || r.quick_done) && (!r.has_quiz || r.quiz_done) && r.tasks_left === 0 && r.parts_left === 0) done.add(r.id);
  }
  return done;
}

/** Video o'quvchi manba guruhning shu darsi yozuvini ko'ra oladimi (a'zo va dars unga ochiq). */
export async function videoWatchOk(session: { group_id: string; lesson_id: string | null }, userId: string) {
  if (!session.lesson_id) return false;
  const groups = (
    await pool.query(
      `SELECT g.id FROM cls_groups g JOIN cls_members m ON m.group_id=g.id AND m.user_id=$1 AND m.status='active'
        WHERE g.video_of=$2 AND NOT g.archived`,
      [userId, session.group_id],
    )
  ).rows;
  if (!groups.length) return false;
  const { lessonStates } = await import("./classroom");
  for (const g of groups) if ((await lessonStates(g.id, userId)).some((s) => s.id === session.lesson_id && s.unlocked)) return true;
  return false;
}


/** Video darslik shartlari (taklif havolasida ko'rsatiladi; hammasiga rozilik bo'lmasa qo'shilib bo'lmaydi). */
export const VIDEO_TERMS = [
  "Bu video darslik: jonli darslar va Zoom yo‘q. Darslar jonli guruh darslarining yozuvlari va tayyor video darslardan iborat.",
  "Darslar jonli guruh bilan birga navbatma-navbat qo‘shilib boradi (oyiga 12 ta dars). Har bir darsning yozuvi va barcha vazifalari topshirilgach keyingi dars ochiladi.",
  "To‘lov oylik; to‘lov qilinmasa darslar yopiladi. To‘langan summa qaytarilmaydi.",
  "Vazifalarni o‘qituvchi tekshiradi. Dars materiallari va yozuvlarini boshqalarga tarqatmayman, hisobimni boshqalarga bermayman.",
];
