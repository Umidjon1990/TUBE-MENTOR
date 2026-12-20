-- O'qituvchi ko'rishi uchun og'zaki vazifa videosining yengil nusxasi (H.264, 640px gacha, faststart) va muqova kadri.
ALTER TABLE cls_submissions ADD COLUMN IF NOT EXISTS video_review_key text;
--> statement-breakpoint
ALTER TABLE cls_submissions ADD COLUMN IF NOT EXISTS video_review_state text NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE cls_submissions ADD COLUMN IF NOT EXISTS video_poster_key text;
