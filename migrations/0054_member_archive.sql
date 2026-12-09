ALTER TABLE cls_members ADD COLUMN IF NOT EXISTS removed_at timestamptz;
--> statement-breakpoint
ALTER TABLE cls_members ADD COLUMN IF NOT EXISTS removed_reason text;
--> statement-breakpoint
ALTER TABLE cls_members ADD COLUMN IF NOT EXISTS removed_by varchar;
