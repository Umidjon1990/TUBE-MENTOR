-- O'quvchi profili: rasm (avatar) va sinfxona ko'rinish sozlamalari (fon, rang, yozuv o'lchami). Shaxsni tanish ID orqali — bular faqat ko'rinish.
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_key text;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_at timestamptz;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN IF NOT EXISTS class_prefs jsonb;
