-- Oraliq nazorat (imtihon rejimi): test savollar bankidan har o'quvchiga bo'limlar bo'yicha tanlab beriladi (draw),
-- 1 ta urinish, mashq yo'q; og'zaki — bir nechta savoldan bittasi tasodifiy (pool), urinish bitta.
ALTER TABLE cls_quizzes ADD COLUMN IF NOT EXISTS draw jsonb;
--> statement-breakpoint
ALTER TABLE cls_quizzes ADD COLUMN IF NOT EXISTS exam boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- Test davomida javoblar serverga ham yozib boriladi (internet uzilsa, vaqt tugagach shu javoblar hisoblanadi).
ALTER TABLE cls_attempts ADD COLUMN IF NOT EXISTS draft jsonb;
--> statement-breakpoint
ALTER TABLE cls_tasks ADD COLUMN IF NOT EXISTS pool boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE cls_tasks ADD COLUMN IF NOT EXISTS prep_seconds integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_task_picks (
 lesson_id uuid NOT NULL REFERENCES cls_lessons(id) ON DELETE CASCADE,
 group_id uuid NOT NULL REFERENCES cls_groups(id) ON DELETE CASCADE,
 user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 task_id uuid NOT NULL REFERENCES cls_tasks(id) ON DELETE CASCADE,
 starts integer NOT NULL DEFAULT 0,
 started_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(lesson_id, group_id, user_id)
);
--> statement-breakpoint
-- 1-oraliq nazorat (1–5-darslar), A1/A2 va B1/B2 jonli guruhlari: chorshanba 16-dekabr 18:00 — 23:59 (Toshkent).
-- Eski (60 savollik) nazorat savollari almashtiriladi — unga oid eski urinishlar yangi savollarga mos kelmaydi.
DELETE FROM cls_attempts a USING cls_lessons l
 WHERE a.lesson_id=l.id AND l.source_key IN ('a1-n1','b1-n1') AND a.started_at < '2026-12-16T00:00:00+05:00';
--> statement-breakpoint
INSERT INTO cls_group_lessons(group_id,lesson_id,opens_at,due_at,tasks_due_at)
SELECT g.id, l.id, '2026-12-16T18:00:00+05:00', '2026-12-16T23:59:00+05:00', '2026-12-16T23:59:00+05:00'
  FROM cls_groups g JOIN cls_lessons l ON l.course_id=g.course_id AND l.source_key IN ('a1-n1','b1-n1')
 WHERE g.id IN ('a46168f2-51d0-4dbf-93c1-3fab2ecc8929'::uuid,'b1b22972-1919-46f3-9ac7-65f913b26b05'::uuid)
ON CONFLICT (group_id,lesson_id) DO UPDATE SET opens_at=EXCLUDED.opens_at, due_at=EXCLUDED.due_at, tasks_due_at=EXCLUDED.tasks_due_at, notified_at=NULL;
