-- Dekabr qarzlari muddati 2027-yil 3-yanvar 23:59 gacha uzaytirildi: 1-oraliq nazorat ham shu vaqtgacha ochiq turadi.
UPDATE cls_group_lessons gl SET due_at = '2027-01-03T23:59:00+05:00'
  FROM cls_lessons l, cls_groups g
 WHERE l.id = gl.lesson_id AND g.id = gl.group_id AND l.kind = 'midterm'
   AND g.audience = 'students' AND g.billing_enabled AND g.video_of IS NULL AND NOT g.archived
   AND gl.opens_at >= '2026-12-01T00:00:00+05:00' AND gl.opens_at < '2027-01-01T00:00:00+05:00'
   AND gl.due_at < '2027-01-03T23:59:00+05:00';
