-- Kitob o'yini: bir vaqtda bitta qurilma va yulduzlar (natija) hisob bo'yicha saqlanadi.
CREATE TABLE IF NOT EXISTS guide_game (
 user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 guide_id text NOT NULL,
 device_hash text,
 device_at timestamptz,
 progress jsonb NOT NULL DEFAULT '{}'::jsonb,
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,guide_id)
);
