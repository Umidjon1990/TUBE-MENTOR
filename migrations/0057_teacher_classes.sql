-- O'qituvchining o'z sinflari (Bepul/Standart/... tarif chegaralari bilan), online test sessiyalari, AI testlar.
CREATE TABLE IF NOT EXISTS tc_classes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teacher_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  invite_code text NOT NULL UNIQUE,
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tc_classes_teacher ON tc_classes(teacher_id);
CREATE TABLE IF NOT EXISTS tc_members (
  class_id uuid NOT NULL REFERENCES tc_classes(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name text NOT NULL DEFAULT '',
  joined_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  PRIMARY KEY (class_id, user_id)
);
CREATE TABLE IF NOT EXISTS tc_tests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teacher_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  source text NOT NULL DEFAULT 'ai',
  questions jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tc_tests_teacher ON tc_tests(teacher_id, created_at);
CREATE TABLE IF NOT EXISTS tc_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id uuid NOT NULL REFERENCES tc_classes(id) ON DELETE CASCADE,
  teacher_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  source_ref text NOT NULL DEFAULT '',
  questions jsonb NOT NULL,
  minutes integer NOT NULL DEFAULT 20,
  code text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'open',
  opened_at timestamptz NOT NULL DEFAULT now(),
  closes_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS tc_sessions_teacher ON tc_sessions(teacher_id, opened_at);
CREATE TABLE IF NOT EXISTS tc_answers (
  session_id uuid NOT NULL REFERENCES tc_sessions(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  answers jsonb NOT NULL DEFAULT '[]',
  correct integer NOT NULL DEFAULT 0,
  total integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  PRIMARY KEY (session_id, user_id)
);
