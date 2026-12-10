ALTER TABLE cls_messages ADD COLUMN IF NOT EXISTS ai boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_assist_state (
  message_id bigint PRIMARY KEY,
  status text NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_assist_log (
  id bigserial PRIMARY KEY,
  group_id uuid,
  user_id varchar,
  action text NOT NULL,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_assist_tickets (
  id bigserial PRIMARY KEY,
  group_id uuid,
  user_id varchar,
  message_id bigint,
  category text NOT NULL,
  summary text NOT NULL,
  diag jsonb,
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now()
);
