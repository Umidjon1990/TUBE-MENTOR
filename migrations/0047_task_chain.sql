-- Topshiriqlar zanjiri: tezkor topshiriqda ham 3 ta hisobli urinish, keyin mashq (natija hisoblanmaydi).
ALTER TABLE cls_quick_attempts ADD COLUMN IF NOT EXISTS practice boolean NOT NULL DEFAULT false;
ALTER TABLE cls_quick_attempts ADD COLUMN IF NOT EXISTS practice_percent integer;
