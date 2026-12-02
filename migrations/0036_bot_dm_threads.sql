-- Telegram orqali yuborilgan shaxsiy xabar bildirishnomalari: shu xabarga «Reply» qilinsa, javob saytdagi yozishmaga tushadi.
CREATE TABLE IF NOT EXISTS cls_bot_threads (
 chat_id text NOT NULL,
 message_id bigint NOT NULL,
 group_id uuid NOT NULL REFERENCES cls_groups(id) ON DELETE CASCADE,
 recipient_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 peer_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(chat_id, message_id)
);
