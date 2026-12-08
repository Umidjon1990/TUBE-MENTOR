-- Interaktiv video darslar: kitob sahifalari + klon ovozdagi tushuntirish + bo'lim testlari.
-- Kontent (kitob matni) ochiq repoda emas: uni yopiq sayt serveri yuboradi.
CREATE TABLE IF NOT EXISTS cls_video_lessons (
 source_key text PRIMARY KEY,
 course text NOT NULL DEFAULT 'a1',
 title text NOT NULL,
 version integer NOT NULL DEFAULT 1,
 data jsonb NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- O'quvchi savollari: har darsga 5 ta mavzuga oid savol (mavzudan tashqari urinishlar sanalmaydi, lekin jami 12 tagacha).
CREATE TABLE IF NOT EXISTS cls_video_questions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 source_key text NOT NULL,
 user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 group_id uuid REFERENCES cls_groups(id) ON DELETE SET NULL,
 section integer,
 question text NOT NULL,
 answer text NOT NULL DEFAULT '',
 on_topic boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cls_video_questions_user ON cls_video_questions(source_key, user_id, created_at);
