-- To'lov muddati: A1/A2 va B1/B2 guruhlarida to'lanmaganlar uchun 2026-yil 7-dekabr (dushanba) 18:00 (Toshkent).
-- Shu vaqtdan keyin to'lamaganlarning darslari yopiladi (imtiyoz kuni yo'q).
UPDATE cls_groups
   SET billing_enabled = true, grace_days = 0, trial_until = '2026-12-07 18:00:00+05'
 WHERE id IN ('a46168f2-51d0-4dbf-93c1-3fab2ecc8929', 'b1b22972-1919-46f3-9ac7-65f913b26b05');

UPDATE cls_members
   SET trial_until = '2026-12-07 18:00:00+05'
 WHERE group_id IN ('a46168f2-51d0-4dbf-93c1-3fab2ecc8929', 'b1b22972-1919-46f3-9ac7-65f913b26b05')
   AND status = 'active'
   AND paid_until IS NULL;
