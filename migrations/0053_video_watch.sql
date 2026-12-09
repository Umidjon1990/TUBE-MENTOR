CREATE TABLE IF NOT EXISTS cls_video_watch (
  group_id uuid NOT NULL,
  lesson_id uuid NOT NULL,
  user_id uuid NOT NULL,
  percent integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, lesson_id, user_id)
);
