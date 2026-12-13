-- O'quvchiga bir martalik xabar: og'zaki vazifasi tekshirildi / qaytarildi. Ko'rilgach o'chiriladi, ochilmaganlari 30 kunda.
CREATE TABLE IF NOT EXISTS cls_student_notices (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id varchar NOT NULL,
 group_id uuid NOT NULL REFERENCES cls_groups(id) ON DELETE CASCADE,
 task_id uuid NOT NULL REFERENCES cls_tasks(id) ON DELETE CASCADE,
 submission_id uuid NOT NULL REFERENCES cls_submissions(id) ON DELETE CASCADE,
 kind text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (user_id, group_id, task_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cls_student_notices_user_idx ON cls_student_notices(user_id, group_id);
