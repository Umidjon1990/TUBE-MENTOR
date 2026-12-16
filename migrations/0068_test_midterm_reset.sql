-- Sinov hisoblari (O'quvchi rejimi): oraliq nazoratni qayta sinash uchun natijalari tozalanadi.
DELETE FROM cls_submissions s USING cls_tasks t, cls_lessons l, users u
 WHERE s.task_id=t.id AND t.lesson_id=l.id AND l.kind='midterm' AND s.user_id=u.id AND u.is_test;
--> statement-breakpoint
DELETE FROM cls_attempts a USING cls_lessons l, users u
 WHERE a.lesson_id=l.id AND l.kind='midterm' AND a.user_id=u.id AND u.is_test;
--> statement-breakpoint
DELETE FROM cls_task_picks p USING users u WHERE p.user_id=u.id AND u.is_test;
