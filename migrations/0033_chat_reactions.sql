-- Chat: tahrirlash, reaksiyalar va o'zgarishlarni boshqalarga yetkazish (changed_at bo'yicha).
ALTER TABLE cls_messages ADD COLUMN IF NOT EXISTS edited_at timestamptz;
--> statement-breakpoint
ALTER TABLE cls_messages ADD COLUMN IF NOT EXISTS changed_at timestamptz;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cls_messages_changed ON cls_messages(group_id, changed_at) WHERE changed_at IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_message_reactions (
 message_id bigint NOT NULL REFERENCES cls_messages(id) ON DELETE CASCADE,
 user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 emoji text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(message_id, user_id)
);
