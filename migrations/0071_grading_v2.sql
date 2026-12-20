-- Og'zaki baholash 2-avlod: fondagi AI holati, video tekshiruvi (o'qib berish/ko'z olib qochish) va dalilni o'quvchiga ko'rsatish.
ALTER TABLE cls_submissions ADD COLUMN IF NOT EXISTS ai_state text NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE cls_submissions ADD COLUMN IF NOT EXISTS integrity jsonb;
--> statement-breakpoint
ALTER TABLE cls_submissions ADD COLUMN IF NOT EXISTS integrity_shared boolean NOT NULL DEFAULT false;
