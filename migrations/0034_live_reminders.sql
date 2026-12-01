-- Jonli dars eslatmalari bosqichlari: ertalab, 1 soat, 30 daqiqa, 15 daqiqa oldin (har biri bir marta).
CREATE TABLE IF NOT EXISTS cls_live_reminders (
 session_id uuid NOT NULL REFERENCES cls_live_sessions(id) ON DELETE CASCADE,
 stage text NOT NULL,
 sent_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(session_id, stage)
);
