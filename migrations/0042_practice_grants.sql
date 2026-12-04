-- Mashq uchun qayta ochish: o'qituvchi dars testlarini (urinishlari tugaganlarga) ma'lum vaqtgacha qayta ochadi.
-- Bunday urinishlar «mashq»: natija o'quvchiga ko'rsatiladi, lekin baho/reytingga qo'shilmaydi.
CREATE TABLE IF NOT EXISTS cls_practice_grants (
 group_id uuid NOT NULL REFERENCES cls_groups(id) ON DELETE CASCADE,
 lesson_id uuid NOT NULL REFERENCES cls_lessons(id) ON DELETE CASCADE,
 until timestamptz NOT NULL,
 created_by varchar REFERENCES users(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(group_id, lesson_id)
);
--> statement-breakpoint
ALTER TABLE cls_attempts ADD COLUMN IF NOT EXISTS practice boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE cls_attempts ADD COLUMN IF NOT EXISTS practice_percent integer;
--> statement-breakpoint
ALTER TABLE cls_part_attempts ADD COLUMN IF NOT EXISTS practice boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE cls_part_attempts ADD COLUMN IF NOT EXISTS practice_percent integer;
