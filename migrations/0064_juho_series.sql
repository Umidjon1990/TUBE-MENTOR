-- «Juho bilan arab tili» haftalik interaktiv darslar seriyasi: har dars — lessons qatori (YouTube multik + mashqlar paketi).
-- publish_at kelganda saytdagi mundarijada chiqadi va Ob-havo bot kanalga post qiladi. test_* — sinov kanaliga bir martalik post so'rovi.
CREATE TABLE IF NOT EXISTS juho_series (
 n integer PRIMARY KEY,
 lesson_id integer NOT NULL UNIQUE REFERENCES lessons(id) ON DELETE CASCADE,
 youtube_id text NOT NULL,
 title text NOT NULL,
 topic_ar text NOT NULL,
 level text NOT NULL DEFAULT 'A1',
 summary text NOT NULL DEFAULT '',
 publish_at timestamptz NOT NULL,
 test_chat text,
 test_request text,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- Darslar uchun rasmlar (so'z kartochkalari, savollar): /learning-assets/<name> sayt orqali shu yerdan beriladi.
CREATE TABLE IF NOT EXISTS learning_assets (
 name text PRIMARY KEY,
 mime text NOT NULL,
 data bytea NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
