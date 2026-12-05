-- Intizom: barcha jarima ballari nolga tushiriladi (10-dekabrgacha sinov haftasi),
-- 12 ballda avtomatik vaqtincha blok, sinov haftasidagi "ehtimoliy" ogohlantirishlar.
ALTER TABLE cls_members ADD COLUMN IF NOT EXISTS discipline_blocked boolean NOT NULL DEFAULT false;
UPDATE cls_penalties SET cancelled = true WHERE NOT cancelled;
DELETE FROM cls_warnings;
CREATE TABLE IF NOT EXISTS cls_penalty_previews (
  group_id uuid NOT NULL REFERENCES cls_groups(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  ref text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id, kind, ref)
);
