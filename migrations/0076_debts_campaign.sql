-- Qarzlar va majburiy xabarlar: o'quvchi «Tushundim» bosgan xabarlar, yuborilgan eslatmalar, guruh bo'yicha yakunlash belgisi.
CREATE TABLE IF NOT EXISTS cls_campaign_log (
  group_id uuid NOT NULL,
  user_id varchar NOT NULL DEFAULT '',
  key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id, key)
);
--> statement-breakpoint
-- Qarz sababli yopilgan kabinet (jarima blokidan alohida); faqat o'qituvchi ochadi.
ALTER TABLE cls_members ADD COLUMN IF NOT EXISTS debt_locked_at timestamptz;
