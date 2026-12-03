-- A'zolar uchun ko'rish havolasi: boshqa guruh o'quvchilari shu guruhning ochiq darslarini ko'radi (to'lovsiz, ro'yxatsiz).
ALTER TABLE cls_groups ADD COLUMN IF NOT EXISTS preview_code text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS cls_groups_preview_code ON cls_groups(preview_code) WHERE preview_code IS NOT NULL;
