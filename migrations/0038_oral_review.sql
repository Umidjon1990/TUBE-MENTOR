-- Og'zaki vazifalar: har vazifaga o'quvchidan bitta yozuv; AI faqat taklif qiladi, baho o'qituvchi tasdiqlagach ko'rinadi.
ALTER TABLE cls_submissions ADD COLUMN IF NOT EXISTS suggested_score integer;
--> statement-breakpoint
ALTER TABLE cls_submissions ADD COLUMN IF NOT EXISTS approved_by varchar REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
-- Avvalgi ko'p martalik yuborishlar: o'qituvchi baholagani bo'lsa o'sha, aks holda eng yuqori AI natijasi qoladi; qolganlari «almashtirilgan».
WITH ranked AS (
  SELECT id, row_number() OVER (PARTITION BY task_id, group_id, user_id
           ORDER BY (status='graded' AND NOT auto) DESC, COALESCE(final_percent, ai_percent, -1) DESC, created_at DESC) AS rn
    FROM cls_submissions WHERE status IN ('submitted','graded'))
UPDATE cls_submissions s SET status='replaced' FROM ranked r WHERE r.id=s.id AND r.rn > 1;
--> statement-breakpoint
-- Faqat AI qo'ygan baholar o'qituvchi tasdig'iga qaytadi (AI bahosi taklif bo'lib qoladi).
UPDATE cls_submissions SET suggested_score=score, status='submitted' WHERE status='graded' AND auto;
