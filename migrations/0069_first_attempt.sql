-- Keep published marks, including historical best-of-three marks. Never rewrite a submitted score.
ALTER TABLE cls_attempts ADD COLUMN question_snapshot jsonb;
ALTER TABLE cls_quick_attempts ADD COLUMN question_snapshot jsonb, ADD COLUMN draft jsonb;
ALTER TABLE cls_part_attempts ADD COLUMN draft jsonb;
-- Freeze the pre-import bank only once per lesson for previous attempts. Parts already carry their questions.
CREATE TABLE cls_previous_banks (
  lesson_id uuid REFERENCES cls_lessons(id) ON DELETE CASCADE,
  kind text NOT NULL, questions jsonb NOT NULL, PRIMARY KEY(lesson_id,kind)
);
INSERT INTO cls_previous_banks SELECT lesson_id,'main',questions FROM cls_quizzes
 UNION ALL SELECT lesson_id,'quick',questions FROM cls_quick_quizzes;
--> statement-breakpoint
-- If more than one tab was active, only the earliest open paper can carry a new mark.
-- A partial unique index also enforces this for concurrent starts and future imports.
DO $migration$
DECLARE t text; target text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cls_attempts','cls_quick_attempts','cls_part_attempts'] LOOP
    target := CASE WHEN t='cls_part_attempts' THEN 'part_id' ELSE 'lesson_id' END;
    EXECUTE format('ALTER TABLE %I ADD COLUMN single_mark boolean NOT NULL DEFAULT false',t);
    EXECUTE format('WITH ranked AS (
        SELECT id, row_number() OVER (PARTITION BY group_id,user_id,%I ORDER BY submitted_at NULLS LAST, started_at,id) AS n
        FROM %I WHERE NOT practice)
      UPDATE %I a SET single_mark=r.n=1, practice=r.n>1
       FROM ranked r WHERE a.id=r.id AND a.submitted_at IS NULL',target,t,t);
    EXECUTE format('CREATE UNIQUE INDEX %I ON %I(group_id,user_id,%I) WHERE single_mark AND NOT practice',t||'_one_mark',t,target);
  END LOOP;
END $migration$;
--> statement-breakpoint
CREATE TABLE cls_question_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES cls_groups(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES cls_lessons(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('main','quick','part')), attempt_id uuid NOT NULL,
  position integer NOT NULL, question_id text NOT NULL, version text NOT NULL,
  shown jsonb NOT NULL, reason text NOT NULL, comment text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  decision text, reply text, handled_by varchar REFERENCES users(id) ON DELETE SET NULL, handled_at timestamptz,
  UNIQUE (kind,attempt_id,position)
);
CREATE INDEX cls_question_reports_group ON cls_question_reports(group_id,lesson_id,version);
--> statement-breakpoint
-- Corrections never overwrite the course, an open paper or a historical answer key.
CREATE TABLE cls_question_edits (
  fingerprint text PRIMARY KEY, replacement jsonb NOT NULL, revision integer NOT NULL
);
