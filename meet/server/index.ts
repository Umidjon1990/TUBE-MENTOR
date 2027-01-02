// U-Meet (avvalgi nomi: Zamonaviy Meet) — sinov (beta) serveri.
// Mavjud sinfxonadan (TUBE-MENTOR) butunlay alohida ishlaydi: o'z bazasi, o'z kalitlari, o'z domeni.
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { AccessToken, DataPacket_Kind, RoomServiceClient, TrackSource, TrackType } from "livekit-server-sdk";
import { store } from "./store.ts";

const env = process.env;
const LK_URL = env.LIVEKIT_URL || "";
const LK_KEY = env.LIVEKIT_API_KEY || "";
const LK_SECRET = env.LIVEKIT_API_SECRET || "";
const ADMIN_PASSWORD = env.ADMIN_PASSWORD || "";
const LINK_SECRET = env.LINK_SECRET || LK_SECRET || randomBytes(32).toString("hex");
const PORT = Number(env.PORT || 3000);
const ready = Boolean(LK_URL && LK_KEY && LK_SECRET);
const httpUrl = LK_URL.replace(/^ws/, "http");
const rooms = ready ? new RoomServiceClient(httpUrl, LK_KEY, LK_SECRET) : null;

type Role = "t" | "s";
const sign = (room: string, role: Role) => createHmac("sha256", LINK_SECRET).update(`${room}:${role}`).digest("base64url").slice(0, 24);
function roleOf(room: string, key: unknown): Role | null {
  if (typeof key !== "string" || !key) return null;
  for (const role of ["t", "s"] as Role[]) {
    const a = Buffer.from(sign(room, role));
    const b = Buffer.from(key);
    if (a.length === b.length && timingSafeEqual(a, b)) return role;
  }
  return null;
}
const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const fail = (status: number, message: string): never => {
  throw new HttpError(status, message);
};
const wrap = (fn: (req: express.Request, res: express.Response) => Promise<unknown>) =>
  async (req: express.Request, res: express.Response) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) res.json(out ?? { ok: true });
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error("[meet]", e?.message || e);
      if (!res.headersSent) res.status(status).json({ message: status === 500 ? "Serverda xato" : e.message });
    }
  };
const needReady = () => (ready ? rooms! : fail(503, "LiveKit kalitlari hali kiritilmagan (LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET)"));
const needAdmin = (req: express.Request) => {
  if (!ADMIN_PASSWORD) fail(503, "ADMIN_PASSWORD o‘rnatilmagan");
  if (!safeEq(String(req.get("x-admin-key") || ""), ADMIN_PASSWORD)) fail(401, "Parol noto‘g‘ri");
};
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
/** Zaxira havola: faqat https (Zoom, Google Meet va h.k.). Bo'sh — o'chiriladi. */
const urlOk = (v: unknown): string | null => {
  const t = str(v, 500);
  if (!t) return null;
  try {
    const u = new URL(t);
    if (u.protocol !== "https:") throw 0;
    return u.toString();
  } catch {
    return fail(400, "Zaxira havola https:// bilan boshlanishi kerak (masalan Zoom havolasi)");
  }
};
const roomIdOk = (v: unknown) => (typeof v === "string" && /^[a-z0-9]{6,24}$/.test(v) ? v : fail(400, "Xona topilmadi"));

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(express.json({ limit: "64kb" }));
app.use(express.text({ limit: "64kb", type: "text/plain" }));

app.get("/api/health", (_req, res) => res.json({ ok: true, livekit: ready, db: store.kind }));

/* ---------- Admin ---------- */
app.post("/api/admin/check", wrap(async (req) => {
  needAdmin(req);
  return { ok: true, livekit: ready };
}));
app.post("/api/admin/rooms", wrap(async (req) => {
  needAdmin(req);
  const title = str(req.body?.title, 120) || "Sinov darsi";
  const fallback = urlOk(req.body?.fallbackUrl);
  const id = randomBytes(6).toString("hex");
  await store.createRoom(id, title, fallback);
  return { room: await roomView(id, req) };
}));
app.post("/api/admin/rooms/:id", wrap(async (req) => {
  needAdmin(req);
  const id = roomIdOk(req.params.id);
  (await store.getRoom(id)) || fail(404, "Xona topilmadi");
  await store.setFallback(id, urlOk(req.body?.fallbackUrl));
  return { room: await roomView(id, req) };
}));
app.get("/api/admin/rooms", wrap(async (req) => {
  needAdmin(req);
  const list = await store.listRooms();
  return { rooms: await Promise.all(list.map((r) => roomView(r.id, req, r))) };
}));
async function roomView(id: string, req: express.Request, row?: any) {
  const r = row || (await store.getRoom(id));
  const base = `${req.protocol}://${req.get("host")}`;
  return {
    id,
    title: r?.title,
    createdAt: r?.created_at,
    fallbackUrl: r?.fallback_url || null,
    teacherUrl: `${base}/r/${id}?k=${sign(id, "t")}`,
    studentUrl: `${base}/r/${id}?k=${sign(id, "s")}`,
    feedback: await store.feedbackOf(id),
  };
}

/* ---------- Xonaga kirish ---------- */
/** Kirish sahifasi uchun: dars nomi va zaxira (Zoom) havola. LiveKit ishlamasa ham javob beradi. */
app.get("/api/room/:id/info", wrap(async (req) => {
  const room = roomIdOk(req.params.id);
  roleOf(room, req.query.k) || fail(403, "Havola noto‘g‘ri yoki eskirgan");
  const r = (await store.getRoom(room)) || fail(404, "Xona topilmadi");
  return { title: r.title, fallbackUrl: r.fallback_url || null, ready };
}));
app.post("/api/join", wrap(async (req) => {
  needReady();
  const room = roomIdOk(req.body?.room);
  const role = roleOf(room, req.body?.key) || fail(403, "Havola noto‘g‘ri yoki eskirgan");
  const r = (await store.getRoom(room)) || fail(404, "Xona topilmadi");
  const name = str(req.body?.name, 60) || (role === "t" ? "O‘qituvchi" : "O‘quvchi");
  const teacher = role === "t";
  const identity = `${role}-${randomBytes(5).toString("hex")}`;
  const at = new AccessToken(LK_KEY, LK_SECRET, {
    identity,
    name,
    ttl: "6h",
    metadata: JSON.stringify({ role: teacher ? "teacher" : "student" }),
  });
  at.addGrant({
    room,
    roomJoin: true,
    canSubscribe: true,
    canPublish: true,
    canPublishData: true,
    canUpdateOwnMetadata: false,
    // O'quvchi ekranni ulasha olmaydi — faqat mikrofon va kamera.
    canPublishSources: teacher
      ? [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO]
      : [TrackSource.MICROPHONE, TrackSource.CAMERA],
  });
  const base = `${req.protocol}://${req.get("host")}`;
  return {
    url: LK_URL,
    token: await at.toJwt(),
    role: teacher ? "teacher" : "student",
    title: r.title,
    identity,
    name,
    fallbackUrl: r.fallback_url || null,
    // Ulashish uchun doim O'QUVCHI havolasi beriladi (o'qituvchi havolasi hech qachon tarqalmaydi).
    shareUrl: `${base}/r/${room}?k=${sign(room, "s")}`,
  };
}));

const teacherOnly = (req: express.Request) => {
  const room = roomIdOk(req.params.id);
  if (roleOf(room, req.body?.key) !== "t") fail(403, "Faqat o‘qituvchi uchun");
  return room;
};
const isTeacher = (p: any) => {
  try {
    return JSON.parse(p.metadata || "{}").role === "teacher";
  } catch {
    return false;
  }
};

/** Hammaning mikrofonini o'chirish (o'qituvchidan tashqari). Server tomonidan — o'quvchi rad eta olmaydi. */
app.post("/api/room/:id/mute-all", wrap(async (req) => {
  const svc = needReady();
  const room = teacherOnly(req);
  const people = await svc.listParticipants(room).catch(() => []);
  let muted = 0;
  for (const p of people) {
    if (isTeacher(p)) continue;
    for (const t of p.tracks || []) {
      if (t.type === TrackType.AUDIO && !t.muted) {
        await svc.mutePublishedTrack(room, p.identity, t.sid, true).catch(() => undefined);
        muted++;
      }
    }
  }
  await command(svc, room, { type: "muted-all" });
  return { muted };
}));
/** Savol-javob: barcha o'quvchilarga "mikrofonni yoqing" buyrug'i (ilova o'zi yoqadi). */
app.post("/api/room/:id/unmute-all", wrap(async (req) => {
  const svc = needReady();
  const room = teacherOnly(req);
  await command(svc, room, { type: "unmute-all" });
  return { ok: true };
}));
/** Bitta o'quvchiga so'z berish yoki uning ovozini o'chirish. */
app.post("/api/room/:id/speaker", wrap(async (req) => {
  const svc = needReady();
  const room = teacherOnly(req);
  const identity = str(req.body?.identity, 40) || fail(400, "Ishtirokchi tanlanmagan");
  const on = Boolean(req.body?.on);
  if (on) return command(svc, room, { type: "unmute-you" }, [identity]);
  const p = (await svc.listParticipants(room).catch(() => [])).find((x) => x.identity === identity);
  for (const t of p?.tracks || []) if (t.type === TrackType.AUDIO) await svc.mutePublishedTrack(room, identity, t.sid, true).catch(() => undefined);
  return { ok: true };
}));
/** Sifat yomonlashsa: barcha ishtirokchilarga "Zoom'ga o'ting" oynasi chiqadi. */
app.post("/api/room/:id/fallback", wrap(async (req) => {
  const svc = needReady();
  const room = teacherOnly(req);
  const r = (await store.getRoom(room)) || fail(404, "Xona topilmadi");
  if (!r.fallback_url) fail(400, "Bu xonaga zaxira Zoom havolasi kiritilmagan (Admin sahifasida qo‘shing)");
  await command(svc, room, { type: "fallback", url: r.fallback_url });
  return { url: r.fallback_url };
}));
app.post("/api/room/:id/end", wrap(async (req) => {
  const svc = needReady();
  const room = teacherOnly(req);
  await command(svc, room, { type: "ended" });
  await new Promise((r) => setTimeout(r, 800));
  await svc.deleteRoom(room).catch(() => undefined);
  return { ok: true };
}));
async function command(svc: RoomServiceClient, room: string, payload: object, to?: string[]) {
  await svc
    .sendData(room, new TextEncoder().encode(JSON.stringify(payload)), DataPacket_Kind.RELIABLE, { topic: "cmd", ...(to ? { destinationIdentities: to } : {}) })
    .catch(() => undefined);
  return { ok: true };
}

/* ---------- Baho va ulanish sifati ---------- */
app.post("/api/feedback", wrap(async (req) => {
  const room = roomIdOk(req.body?.room);
  const role = roleOf(room, req.body?.key) || fail(403, "Havola noto‘g‘ri");
  const score = Number(req.body?.score);
  if (!Number.isInteger(score) || score < 1 || score > 5) fail(400, "Bahoni tanlang");
  await store.addFeedback({
    room,
    role: role === "t" ? "teacher" : "student",
    name: str(req.body?.name, 60),
    score,
    comment: str(req.body?.comment, 1000),
    quality: req.body?.quality && typeof req.body.quality === "object" ? req.body.quality : null,
  });
  return { ok: true };
}));
/** Sahifa yopilganda (sendBeacon) — faqat ulanish sifati, bahosiz. */
app.post("/api/quality", wrap(async (req) => {
  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const room = roomIdOk(body.room);
  const role = roleOf(room, body.key) || fail(403, "Havola noto‘g‘ri");
  if (!body.quality || typeof body.quality !== "object") return { ok: true };
  await store.addFeedback({ room, role: role === "t" ? "teacher" : "student", name: str(body.name, 60), score: null, comment: "", quality: body.quality });
  return { ok: true };
}));

/** Brauzer xatolari — Railway jurnaliga yoziladi. */
app.post("/api/client-error", (req, res) => {
  try {
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    console.error("[client-error]", JSON.stringify({ where: str(b.where, 40), message: str(b.message, 500), url: str(b.url, 200), ua: str(b.ua, 200), stack: str(b.stack, 1500) }));
  } catch {
    /* noto'g'ri so'rov */
  }
  res.status(204).end();
});

/* ---------- Statik fayllar ---------- */
const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
app.use(express.static(dist, { index: false, maxAge: "1h" }));
app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));

await store.init();
app.listen(PORT, () => console.log(`[meet] ${PORT}-portda ishlayapti. LiveKit: ${ready ? "ulangan" : "kalitlar yo‘q"}, baza: ${store.kind}`));
