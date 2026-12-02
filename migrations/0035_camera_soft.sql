-- Kamera nazorati: qat'iy rejim (qoidabuzarlikda yozuv qabul qilinmaydi) guruh bo'yicha yoqiladi.
-- Hozircha hamma guruhda yumshoq: ogohlantirish chiqadi, lekin yozuv qabul qilinadi va ball kamaytirilmaydi.
ALTER TABLE cls_groups ADD COLUMN IF NOT EXISTS camera_strict boolean NOT NULL DEFAULT false;
