-- Dekabr 2026 — sinov oyi: shu oyda yozilgan jarima ballari hisobga olinmaydi, intizom bo'yicha yopilgan darslar ochiladi.
-- Intizom (jarima ballari va 12 balldagi blok) 2027-yil 1-yanvardan to'liq ishlaydi (classroom-flow.ts: GRACE_DEFAULT).
UPDATE cls_penalties SET cancelled = true WHERE NOT cancelled AND created_at < '2027-01-01T00:00:00+05:00';
--> statement-breakpoint
UPDATE cls_members SET discipline_blocked = false WHERE discipline_blocked;
