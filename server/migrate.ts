import { readFile } from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { pool } from "./db";

/** Additive, versioned migrations; the existing 14-table installation is the baseline. */
export async function migrateDatabase() {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(872641)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS tube_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    for (const name of [
      "0000_baseline.sql",
      "0001_mobile_learning.sql",
      "0002_published_revision.sql",
      "0003_runtime.sql",
      "0004_telegram_login.sql",
      "0005_coin_commerce.sql",
      "0006_commerce_support.sql",
      "0007_platform_bridge.sql",
      "0008_marketplace.sql",
      "0009_platform_resources.sql",
      "0010_provider_control.sql",
      "0011_lesson_experience.sql",
      "0012_lesson_controls.sql",
      "0013_payme.sql",
      "0014_free_a0_course.sql",
      "0015_saved_guides.sql",
      "0016_mini_folders.sql",
      "0017_classroom.sql",
      "0018_ustoz.sql",
      "0019_phone_login.sql",
      "0020_class_enroll.sql",
      "0021_class_flow.sql",
      "0022_a1_course.sql",
      "0023_a1_cefr.sql",
      "0024_guide_access.sql",
      "0025_teacher_groups.sql",
      "0026_class_billing.sql",
      "0027_offer_v2.sql",
      "0028_recitation_video.sql",
      "0029_task_hours.sql",
      "0030_recording_access.sql",
      "0031_b1_course.sql",
      "0032_course_groups.sql",
      "0033_chat_reactions.sql",
      "0034_live_reminders.sql",
      "0035_camera_soft.sql",
      "0036_bot_dm_threads.sql",
      "0037_class_demo.sql",
      "0038_oral_review.sql",
      "0039_join_requests.sql",
      "0040_member_preview.sql",
      "0041_bot_staff.sql",
      "0042_practice_grants.sql",
      "0043_comment_presets.sql",
      "0044_manual_payments.sql",
      "0045_profile.sql",
      "0046_discipline_reset.sql",
      "0047_task_chain.sql",
      "0048_payment_deadline.sql",
      "0049_payment_discount.sql",
      "0050_restore_late_scores.sql",
      "0051_video_lessons.sql",
      "0052_video_files.sql",
      "0053_video_watch.sql",
      "0054_member_archive.sql",
      "0055_video_course.sql",
      "0056_assist.sql",
      "0057_teacher_classes.sql",
      "0058_news.sql",
      "0059_view_as.sql",
      "0060_view_as_group.sql",
      "0061_recording_mobile.sql",
      "0062_news_ack.sql",
      "0063_student_notices.sql",
      "0064_juho_series.sql",
      "0065_task_due_override.sql",
      "0066_midterm_exam.sql",
      "0067_tg_login.sql",
      "0068_test_midterm_reset.sql",
      "0069_first_attempt.sql",
      "0070_submission_review_copy.sql",
      "0071_grading_v2.sql",
      "0072_guide_game.sql",
      "0073_code_series.sql",
      "0074_code_series_cleanup.sql",
      "0075_discipline_december_amnesty.sql",
      "0076_debts_campaign.sql",
      "0077_midterm1_until_jan3.sql",
      "0078_ai_provider.sql",
    ]) {
      const exists = await client.query(
        "SELECT 1 FROM tube_migrations WHERE name=$1",
        [name],
      );
      if (exists.rowCount) continue;
      await client.query("BEGIN");
      try {
        const baseline = name === "0000_baseline.sql";
        const tables = baseline
          ? await client.query("SELECT to_regclass('public.users') AS existing")
          : null;
        if (!baseline || !tables?.rows[0]?.existing) {
          const directory = existsSync(path.join(process.cwd(), "migrations"))
            ? path.join(process.cwd(), "migrations")
            : path.join(process.cwd(), "dist", "migrations");
          const sql = await readFile(path.join(directory, name), "utf8");
          for (const statement of sql
            .split("--> statement-breakpoint")
            .filter((s) => s.trim())) {
            await client.query(statement);
          }
        }
        await client.query("INSERT INTO tube_migrations(name) VALUES($1)", [
          name,
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(872641)").catch(() => {});
    client.release();
  }
}
