-- Chegirmali to'lov: summa kam bo'lsa ham to'liq oy ochiladi va «qisman» deb hisoblanmaydi.
ALTER TABLE cls_payments ADD COLUMN IF NOT EXISTS discount boolean NOT NULL DEFAULT false;
