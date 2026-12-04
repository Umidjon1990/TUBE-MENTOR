-- Qo'lda kiritilgan to'lovlar (naqd/karta, cheksiz), qisman to'lov belgisi va o'qituvchi bloki.
ALTER TABLE cls_payments ALTER COLUMN file_key DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE cls_payments ALTER COLUMN file_mime DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE cls_payments ALTER COLUMN file_name DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE cls_payments ALTER COLUMN file_size DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE cls_payments ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'check';
--> statement-breakpoint
ALTER TABLE cls_payments ADD COLUMN IF NOT EXISTS method text;
--> statement-breakpoint
-- To'lov paytidagi to'liq summa (oylik narx yoki kech qo'shilganning qolgan darslari): amount < full_amount — qisman.
ALTER TABLE cls_payments ADD COLUMN IF NOT EXISTS full_amount integer;
--> statement-breakpoint
ALTER TABLE cls_members ADD COLUMN IF NOT EXISTS billing_blocked boolean NOT NULL DEFAULT false;
