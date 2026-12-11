-- Dars yozuvining telefonga mos nusxasi (720p, H.264 Main 4.0, AAC, faststart): iPhone va sekin internet uchun.
ALTER TABLE cls_live_sessions ADD COLUMN IF NOT EXISTS recording_mobile_key text;
--> statement-breakpoint
ALTER TABLE cls_live_sessions ADD COLUMN IF NOT EXISTS recording_mobile_state text NOT NULL DEFAULT 'none';
