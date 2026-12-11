-- Admin «o'quvchi nomidan ko'rish»: alohida qisqa sessiya, faqat o'qish; kim kimni qachon ko'rgani jurnalda.
ALTER TABLE platform_sessions ADD COLUMN IF NOT EXISTS viewed_by varchar REFERENCES users(id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS platform_view_log (
 id bigserial PRIMARY KEY,
 admin_id varchar NOT NULL REFERENCES users(id),
 user_id varchar NOT NULL REFERENCES users(id),
 group_id text,
 created_at timestamptz NOT NULL DEFAULT now()
);
