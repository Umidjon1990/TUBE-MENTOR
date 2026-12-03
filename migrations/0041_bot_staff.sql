-- Telegram botdan saytni ochish: bir necha soatlik, faqat shu foydalanuvchi va shu bo'lim uchun kirish havolasi.
CREATE TABLE IF NOT EXISTS platform_link_tokens (
 token_hash text PRIMARY KEY,
 user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 path text NOT NULL,
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS platform_link_tokens_exp ON platform_link_tokens(expires_at);
--> statement-breakpoint
-- Botga yuborilgan kartochkalar (chek, ariza, og'zaki vazifa): qaror qilinganda har bir nusxasi yangilanadi.
CREATE TABLE IF NOT EXISTS cls_bot_cards (
 kind text NOT NULL,
 ref text NOT NULL,
 chat_id text NOT NULL,
 message_id integer NOT NULL,
 caption text NOT NULL DEFAULT '',
 media boolean NOT NULL DEFAULT false,
 done boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(kind, ref, chat_id, message_id)
);
