-- E'lonni «Xabar oldim» bilan tasdiqlash: o'qituvchi kim olganini/olmaganini ko'radi va eslatadi. «Muhim» e'lon tinch soatni kutmaydi.
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS important boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE cls_announcements ADD COLUMN IF NOT EXISTS reminded_at timestamptz;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_announcement_acks (
 announcement_id uuid NOT NULL REFERENCES cls_announcements(id) ON DELETE CASCADE,
 user_id varchar NOT NULL,
 acked_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (announcement_id, user_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cls_announcement_acks_user_idx ON cls_announcement_acks(user_id);
