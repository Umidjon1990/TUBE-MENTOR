// Ochiq oy: dekabr 2026 da o'tilgan darslarda hech qanday to'siq yo'q — o'quvchi yozuvni ko'rmasdan ham, tartibsiz ham,
// istalgan topshiriqdan boshlab bajaradi (qarzlarni yopish uchun). Keyingi oylar darslari odatdagi tartibda.
import { pool } from "./db";

const FROM = "2026-12-01T00:00:00+05:00", TO = "2027-01-01T00:00:00+05:00";
/** Guruhda to'siqsiz ochiq darslar (asosiy, to'lovli o'quvchilar guruhlari; sinov nusxasi va video darslik kirmaydi). */
export async function openLessons(groupId: string): Promise<Set<string>> {
  if (process.env.CLASS_OPEN_MONTH === "0") return new Set();
  return new Set((await pool.query(
    `SELECT gl.lesson_id FROM cls_group_lessons gl JOIN cls_groups g ON g.id=gl.group_id
      WHERE gl.group_id=$1 AND g.audience='students' AND g.billing_enabled AND g.video_of IS NULL AND g.demo_of IS NULL
        AND gl.opens_at >= $2 AND gl.opens_at < $3 AND gl.opens_at <= now()`,
    [groupId, FROM, TO],
  )).rows.map((r: any) => String(r.lesson_id)));
}
export const isOpenLesson = async (groupId: string, lessonId: string) => (await openLessons(groupId)).has(String(lessonId));
