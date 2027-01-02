-- AI xizmatini bitta tugma bilan almashtirish (Claude / ChatGPT) va sarf hisobi.
CREATE TABLE IF NOT EXISTS cls_ai_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  provider text NOT NULL CHECK (provider IN ('claude','openai')),
  updated_by varchar,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cls_ai_usage (
  day date NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  feature text NOT NULL,
  calls integer NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider, model, feature)
);
