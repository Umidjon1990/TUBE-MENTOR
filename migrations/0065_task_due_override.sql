-- O'qituvchi bitta dars uchun topshiriqlar muddatini (tezkor va asosiy) o'zi belgilashi. Bo'sh bo'lsa — odatdagi muddat (dars tugagach task_hours).
ALTER TABLE cls_group_lessons ADD COLUMN IF NOT EXISTS tasks_due_at timestamptz;
--> statement-breakpoint
-- 6-dars (A1/A2 va B1/B2 jonli guruhlari): topshiriqlar muddati 18-dekabr, juma 23:59 gacha uzaytirildi.
UPDATE cls_group_lessons SET tasks_due_at='2026-12-18T23:59:00+05:00'
 WHERE (group_id,lesson_id) IN (('a46168f2-51d0-4dbf-93c1-3fab2ecc8929'::uuid,'1c8437e4-b96b-4aea-85f5-25478d77d2c1'::uuid),
                                ('b1b22972-1919-46f3-9ac7-65f913b26b05'::uuid,'0b97dcfe-4afa-4a6a-ad53-208bd9693ff5'::uuid));
