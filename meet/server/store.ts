// Ma'lumotlar: DATABASE_URL bo'lsa — alohida Postgres (faqat meet_* jadvallar), bo'lmasa — xotirada (qayta ishga tushganda o'chadi).
import pg from "pg";

type Feedback = { room: string; role: string; name: string; score: number | null; comment: string; quality: any };
type Room = { id: string; title: string; created_at: string };

const url = process.env.DATABASE_URL || "";
const pool = url ? new pg.Pool({ connectionString: url, max: 4, ssl: /sslmode=require/.test(url) ? { rejectUnauthorized: false } : undefined }) : null;
const mem = { rooms: [] as Room[], feedback: [] as (Feedback & { created_at: string })[] };

function summarize(rows: any[]) {
  const scored = rows.filter((r) => r.score != null);
  const avg = scored.length ? scored.reduce((s, r) => s + Number(r.score), 0) / scored.length : null;
  // Har bir ishtirokchi uchun oxirgi sifat hisoboti.
  const quality = rows
    .filter((r) => r.quality)
    .map((r) => ({ name: r.name, role: r.role, score: r.score, comment: r.comment, ...r.quality, at: r.created_at }));
  return {
    count: scored.length,
    average: avg == null ? null : Math.round(avg * 10) / 10,
    comments: scored.filter((r) => r.comment).map((r) => ({ name: r.name, score: r.score, comment: r.comment })),
    quality,
  };
}

export const store = {
  kind: pool ? "postgres" : "xotira",
  async init() {
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meet_rooms(id text PRIMARY KEY, title text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS meet_feedback(
        id bigserial PRIMARY KEY, room text NOT NULL REFERENCES meet_rooms(id) ON DELETE CASCADE,
        role text NOT NULL, name text NOT NULL DEFAULT '', score int, comment text NOT NULL DEFAULT '',
        quality jsonb, created_at timestamptz NOT NULL DEFAULT now());
      CREATE INDEX IF NOT EXISTS meet_feedback_room ON meet_feedback(room);`);
  },
  async createRoom(id: string, title: string) {
    if (pool) await pool.query("INSERT INTO meet_rooms(id,title) VALUES($1,$2)", [id, title]);
    else mem.rooms.unshift({ id, title, created_at: new Date().toISOString() });
  },
  async getRoom(id: string): Promise<Room | undefined> {
    if (pool) return (await pool.query("SELECT * FROM meet_rooms WHERE id=$1", [id])).rows[0];
    return mem.rooms.find((r) => r.id === id);
  },
  async listRooms(): Promise<Room[]> {
    if (pool) return (await pool.query("SELECT * FROM meet_rooms ORDER BY created_at DESC LIMIT 50")).rows;
    return mem.rooms.slice(0, 50);
  },
  async addFeedback(f: Feedback) {
    if (pool)
      await pool.query("INSERT INTO meet_feedback(room,role,name,score,comment,quality) VALUES($1,$2,$3,$4,$5,$6)", [
        f.room, f.role, f.name, f.score, f.comment, f.quality ? JSON.stringify(f.quality) : null,
      ]);
    else mem.feedback.push({ ...f, created_at: new Date().toISOString() });
  },
  async feedbackOf(room: string) {
    const rows = pool
      ? (await pool.query("SELECT * FROM meet_feedback WHERE room=$1 ORDER BY created_at", [room])).rows
      : mem.feedback.filter((f) => f.room === room);
    return summarize(rows);
  },
};
