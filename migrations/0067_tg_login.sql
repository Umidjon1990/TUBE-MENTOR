-- Telefon + Telegram kodi bilan kirish (mobil ilova): so'rov qurilmada ochiladi, o'quvchi botda o'z kontaktini
-- yuborib tasdiqlaydi, bot bir martalik 6 xonali kod beradi, kod shu qurilmada kiritiladi.
CREATE TABLE IF NOT EXISTS tg_login_requests (
 nonce_hash text PRIMARY KEY,
 phone text NOT NULL,
 status text NOT NULL DEFAULT 'pending',
 user_id varchar REFERENCES users(id) ON DELETE CASCADE,
 code_hash text,
 attempts integer NOT NULL DEFAULT 0,
 telegram_id text,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tg_login_requests_phone ON tg_login_requests(phone, created_at);
