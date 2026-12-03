-- Sinov havolasidan guruhga qo'shilish arizasi: chek + rozilik, o'qituvchi tasdiqlaydi.
CREATE TABLE IF NOT EXISTS cls_join_requests (
 id bigserial PRIMARY KEY,
 group_id uuid NOT NULL REFERENCES cls_groups(id) ON DELETE CASCADE,
 user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 full_name text NOT NULL,
 phone text NOT NULL,
 amount integer NOT NULL CHECK (amount > 0),
 remaining integer NOT NULL,
 cycle_end timestamptz NOT NULL,
 file_key text NOT NULL,
 file_mime text NOT NULL,
 file_name text NOT NULL,
 file_size integer NOT NULL,
 agreed_at timestamptz NOT NULL DEFAULT now(),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
 reason text,
 payment_id bigint REFERENCES cls_payments(id) ON DELETE SET NULL,
 decided_by varchar REFERENCES users(id) ON DELETE SET NULL,
 decided_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS cls_join_requests_one_pending ON cls_join_requests(group_id, user_id) WHERE status='pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cls_join_requests_group ON cls_join_requests(group_id, status, created_at);
--> statement-breakpoint
-- Telegram: «sababini yozing» kabi so'rov xabarlari — unga Reply qilingan javob shu yozuv bo'yicha ishlanadi.
CREATE TABLE IF NOT EXISTS cls_bot_prompts (
 chat_id text NOT NULL,
 message_id integer NOT NULL,
 kind text NOT NULL,
 ref text NOT NULL,
 user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(chat_id, message_id)
);
