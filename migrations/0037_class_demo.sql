-- Sinov havolasi: ro'yxatdan o'tmagan mehmon guruhning yashirin «sinov nusxasi»da ochiq darslarni ko'radi.
-- Mehmon hisobi: telefon/parol yo'q, faqat qurilmadagi sessiya. Qo'shilganda oddiy hisobga aylanadi.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_guest boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS users_guest_created ON users(created_at) WHERE is_guest;
--> statement-breakpoint
-- Haqiqiy guruhda: sinov havolasi kodi va ochiq darslar. Sinov nusxasida: demo_of = haqiqiy guruh.
ALTER TABLE cls_groups ADD COLUMN IF NOT EXISTS demo_code text;
--> statement-breakpoint
ALTER TABLE cls_groups ADD COLUMN IF NOT EXISTS demo_lessons uuid[] NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE cls_groups ADD COLUMN IF NOT EXISTS demo_of uuid REFERENCES cls_groups(id) ON DELETE CASCADE;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS cls_groups_demo_code ON cls_groups(demo_code) WHERE demo_code IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS cls_groups_demo_of ON cls_groups(demo_of) WHERE demo_of IS NOT NULL;
