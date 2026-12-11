-- «Yangiliklar»: e'lonlar matn, video, dumaloq video, audio yoki rasm bilan; o'quvchilar reaksiyasi; Telegram'dan yuborish.
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS title text;
--> statement-breakpoint
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'text';
--> statement-breakpoint
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS media_key text;
--> statement-breakpoint
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS media_mime text;
--> statement-breakpoint
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS media_size integer;
--> statement-breakpoint
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS duration integer;
--> statement-breakpoint
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS created_by varchar;
--> statement-breakpoint
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'site';
--> statement-breakpoint
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS batch_id uuid;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_announcement_reactions (
 announcement_id uuid NOT NULL REFERENCES cls_announcements(id) ON DELETE CASCADE,
 user_id varchar NOT NULL,
 emoji text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (announcement_id, user_id)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_news_reads (
 group_id uuid NOT NULL REFERENCES cls_groups(id) ON DELETE CASCADE,
 user_id varchar NOT NULL,
 seen_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (group_id, user_id)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_news_drafts (
 id bigserial PRIMARY KEY,
 chat_id varchar NOT NULL,
 user_id varchar NOT NULL,
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
