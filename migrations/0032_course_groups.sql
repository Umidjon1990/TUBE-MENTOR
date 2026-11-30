-- Guruh uchun yagona sinov tugash sanasi: to'ldirilsa, guruhdagi barcha o'quvchilarning sinovi shu kuni tugaydi
-- (qachon qo'shilganidan qat'i nazar). Bo'sh bo'lsa — eskicha: qo'shilgan kundan trial_days kun.
ALTER TABLE cls_groups ADD COLUMN IF NOT EXISTS trial_until timestamptz;
