-- Bosma kitob kodlari: har qo'llanmaning o'z belgisi (K1, K2 …) va tartib raqami, bekor qilish.
CREATE TABLE IF NOT EXISTS guide_code_series (
 guide_id text PRIMARY KEY,
 prefix text NOT NULL UNIQUE CHECK (prefix ~ '^[A-Z][A-Z0-9]$' AND prefix <> 'ZT')
);
--> statement-breakpoint
INSERT INTO guide_code_series(guide_id,prefix) VALUES('kids1','K1'),('kids2','K2'),('kids3','K3') ON CONFLICT DO NOTHING;
--> statement-breakpoint
ALTER TABLE guide_codes ADD COLUMN IF NOT EXISTS serial integer;
--> statement-breakpoint
ALTER TABLE guide_codes ADD COLUMN IF NOT EXISTS blocked_at timestamptz;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS guide_codes_serial ON guide_codes(guide_id,serial);
--> statement-breakpoint
-- Belgidan keyingi 8 ta belgi hamma qo'llanmalar bo'yicha takrorlanmaydi.
CREATE UNIQUE INDEX IF NOT EXISTS guide_codes_body ON guide_codes(right(code,9));
