-- Kechikkan ish uchun ball endi kamaytirilmaydi. Ilgari kamaytirilgan natijalar haqiqiy foizga qaytariladi.
-- Zaxira nusxa: cls_attempts_late_backup (id, eski effective_percent) va cls_penalties_late_backup — kerak bo'lsa qaytarish mumkin.
CREATE TABLE IF NOT EXISTS cls_attempts_late_backup (attempt_id uuid PRIMARY KEY, old_effective_percent integer, percent integer, saved_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_penalties_late_backup (penalty_id uuid PRIMARY KEY, saved_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
INSERT INTO cls_attempts_late_backup(attempt_id, old_effective_percent, percent)
SELECT id, effective_percent, percent FROM cls_attempts
 WHERE NOT practice AND submitted_at IS NOT NULL AND percent IS NOT NULL AND effective_percent IS DISTINCT FROM percent
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE cls_attempts SET effective_percent = percent
 WHERE NOT practice AND submitted_at IS NOT NULL AND percent IS NOT NULL AND effective_percent IS DISTINCT FROM percent;
--> statement-breakpoint
-- «3 urinishda o'tmadi» jarima balli: haqiqiy foiz o'tish balidan yuqori bo'lsa, shu topshiriq uchun ball bekor qilinadi (har topshiriq alohida).
INSERT INTO cls_penalties_late_backup(penalty_id)
SELECT p.id FROM cls_penalties p JOIN cls_lessons l ON p.ref = 'main-' || l.id::text
 WHERE p.kind = 'failed' AND NOT p.cancelled
   AND EXISTS (SELECT 1 FROM cls_attempts a WHERE a.group_id = p.group_id AND a.user_id = p.user_id AND a.lesson_id = l.id
                AND NOT a.practice AND a.submitted_at IS NOT NULL AND a.percent >= l.pass_percent)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE cls_penalties SET cancelled = true WHERE id IN (SELECT penalty_id FROM cls_penalties_late_backup);
--> statement-breakpoint
UPDATE cls_groups SET late_penalty = 0 WHERE late_penalty <> 0;
--> statement-breakpoint
ALTER TABLE cls_groups ALTER COLUMN late_penalty SET DEFAULT 0;
