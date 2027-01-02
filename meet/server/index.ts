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
/** Parolni taxmin qilishdan himoya: bitta manzildan 15 daqiqada 5 ta xato urinish — keyin blok. */
// Haqiqiy manzil: X-Forwarded-For'ning OXIRGI qiymati (uni Railway qo'shadi; boshidagilarni mijoz soxtalashtira oladi).
const clientIp = (req: express.Request) => (String(req.get("x-forwarded-for") || "").split(",").pop() || "").trim() || req.socket.remoteAddress || "?";
const adminFails = new Map<string, { n: number; until: number }>();
const ALL = "*"; // umumiy zaxira cheklov: manzil almashtirib urinishlarga qarshi (15 daqiqada 30 ta xato)
const needAdmin = (req: express.Request) => {
  if (!ADMIN_PASSWORD) fail(503, "ADMIN_PASSWORD o‘rnatilmagan");
  const ip = clientIp(req);
  const now = Date.now();
  for (const [k, max] of [[ip, 5], [ALL, 30]] as const) {
    const rec = adminFails.get(k);
    if (rec && rec.until > now && rec.n >= max) fail(429, `Ko‘p noto‘g‘ri urinish. ${Math.ceil((rec.until - now) / 60000)} daqiqadan keyin qayta urinib ko‘ring`);
  }
  if (!safeEq(String(req.get("x-admin-key") || ""), ADMIN_PASSWORD)) {
    for (const k of [ip, ALL]) {
      const old = adminFails.get(k);
      const r = old && old.until > now ? old : { n: 0, until: now + 15 * 60_000 };
      r.n++;
      adminFails.set(k, r);
    }
    if (adminFails.size > 5000) adminFails.clear();
    console.warn("[admin] noto‘g‘ri parol", ip);
    fail(401, "Parol noto‘g‘ri");
  }
  adminFails.delete(ip);
};

/* ---------- Dars nazorati (xotirada; server qayta ishga tushsa — tozalanadi) ---------- */
type Ctl = { locked: boolean; micLock: boolean; camLock: boolean; speakers: Set<string>; banned: Map<string, number>; devices: Map<string, string> };
const controls = new Map<string, Ctl>();
const ctlOf = (room: string): Ctl => {
  let c = controls.get(room);
  if (!c) controls.set(room, (c = { locked: false, micLock: false, camLock: false, speakers: new Set(), banned: new Map(), devices: new Map() }));
  return c;
};
const ctlView = (c: Ctl) => ({ locked: c.locked, micLock: c.micLock, camLock: c.camLock });
/** O'quvchi hozir nimani yoqishi mumkin. Diqqat: LiveKit'da bo'sh ro'yxat "hammasi mumkin" degani — shuning uchun canPublish ham boshqariladi. */
function studentPerms(c: Ctl, identity: string) {
  const sources: TrackSource[] = [];
  if (!c.micLock || c.speakers.has(identity)) sources.push(TrackSource.MICROPHONE);
  if (!c.camLock) sources.push(TrackSource.CAMERA);
  return { canSubscribe: true, canPublishData: true, canPublish: sources.length > 0, canPublishSources: sources.length ? sources : [TrackSource.MICROPHONE] };
}
/** Xonadagi barcha o'quvchilar ruxsatini yangilaydi; ruxsati olinganlarning yo'lagini o'chiradi. */
async function applyPerms(svc: RoomServiceClient, room: string) {
  const c = ctlOf(room);
  const people = await svc.listParticipants(room).catch(() => []);
  await Promise.all(
    people.filter((p) => !isTeacher(p)).map(async (p) => {
      const perm = studentPerms(c, p.identity);
      await svc.updateParticipant(room, p.identity, undefined, perm).catch(() => undefined);
      for (const t of p.tracks || []) {
        const src = t.source as unknown as TrackSource;
        const allowed = perm.canPublish && perm.canPublishSources.includes(src);
        if (!allowed && !t.muted) await svc.mutePublishedTrack(room, p.identity, t.sid, true).catch(() => undefined);
      }
    }),
  );
  await command(svc, room, { type: "controls", ...ctlView(c) });
}
/** O'quvchi o'qituvchi nomini ololmaydi (chalg'itmaslik uchun). */
const RESERVED = /(ustoz|ustaz|o.?qituvchi|muallim|domla|teacher|admin|moderator|устоз|ўқитувчи|учитель|админ)/i;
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
app.use((_req, res, next) => {
  res.setHeader("Strict-Transport-Security", "max-age=31536000");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(self), display-capture=(self), fullscreen=(self)");
  next();
});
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
  const c = ctlOf(room);
  const device = str(req.body?.device, 40);
  if (!teacher) {
    if (RESERVED.test(name.replace(/[ʻʼ'`‘’]/g, ""))) fail(400, "Bu ismni tanlab bo‘lmaydi — ism va familiyangizni yozing");
    if (device && (c.banned.get(device) || 0) > Date.now()) fail(403, "O‘qituvchi sizni bu darsdan chiqargan");
    if (c.locked) fail(423, "Dars qulflangan — yangi ishtirokchi kira olmaydi. O‘qituvchiga yozing");
  }
  const identity = `${role}-${randomBytes(5).toString("hex")}`;
  if (device) {
    c.devices.set(identity, device);
    if (c.devices.size > 2000) c.devices.clear();
  }
  const at = new AccessToken(LK_KEY, LK_SECRET, {
    identity,
    name,
    ttl: "6h",
    metadata: JSON.stringify({ role: teacher ? "teacher" : "student" }),
  });
  // O'quvchi ekranni ulasha olmaydi — faqat mikrofon va kamera (qulf yoqilgan bo'lsa — ular ham yo'q).
  const perm = teacher
    ? { canSubscribe: true, canPublish: true, canPublishData: true, canPublishSources: [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO] }
    : studentPerms(c, identity);
  at.addGrant({ room, roomJoin: true, canUpdateOwnMetadata: false, ...perm });
  const base = `${req.protocol}://${req.get("host")}`;
  return {
    url: LK_URL,
    token: await at.toJwt(),
    role: teacher ? "teacher" : "student",
    title: r.title,
    identity,
    name,
    fallbackUrl: r.fallback_url || null,
    controls: ctlView(c),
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
  const c = ctlOf(room);
  if (c.micLock && c.speakers.size) {
    c.speakers.clear();
    await applyPerms(svc, room);
  }
  await command(svc, room, { type: "muted-all" });
  return { muted };
}));
/** Savol-javob: barcha o'quvchilarga "mikrofonni yoqing" buyrug'i (ilova o'zi yoqadi). */
app.post("/api/room/:id/unmute-all", wrap(async (req) => {
  const svc = needReady();
  const room = teacherOnly(req);
  const c = ctlOf(room);
  if (c.micLock) {
    // Savol-javob: qulf bo'lsa ham hammaga mikrofon ruxsati beriladi (tugagach mute-all qaytaradi).
    for (const p of await svc.listParticipants(room).catch(() => [])) if (!isTeacher(p)) c.speakers.add(p.identity);
    await applyPerms(svc, room);
  }
  await command(svc, room, { type: "unmute-all" });
  return { ok: true };
}));
/** Bitta o'quvchiga so'z berish yoki uning ovozini o'chirish. */
app.post("/api/room/:id/speaker", wrap(async (req) => {
  const svc = needReady();
  const room = teacherOnly(req);
  const identity = str(req.body?.identity, 40) || fail(400, "Ishtirokchi tanlanmagan");
  const on = Boolean(req.body?.on);
  const c = ctlOf(room);
  if (on) {
    if (c.micLock) {
      c.speakers.add(identity);
      await svc.updateParticipant(room, identity, undefined, studentPerms(c, identity)).catch(() => undefined);
    }
    return command(svc, room, { type: "unmute-you" }, [identity]);
  }
  if (c.speakers.delete(identity) && c.micLock) await svc.updateParticipant(room, identity, undefined, studentPerms(c, identity)).catch(() => undefined);
  const p = (await svc.listParticipants(room).catch(() => [])).find((x) => x.identity === identity);
  for (const t of p?.tracks || []) if (t.type === TrackType.AUDIO) await svc.mutePublishedTrack(room, identity, t.sid, true).catch(() => undefined);
  return { ok: true };
}));
/** Xonani qulflash, mikrofon/kamera qulfi. Body: { locked?, micLock?, camLock? } */
app.post("/api/room/:id/controls", wrap(async (req) => {
  const svc = needReady();
  const room = teacherOnly(req);
  const c = ctlOf(room);
  const b = req.body || {};
  if (typeof b.locked === "boolean") c.locked = b.locked;
  if (typeof b.micLock === "boolean") {
    c.micLock = b.micLock;
    c.speakers.clear();
  }
  if (typeof b.camLock === "boolean") c.camLock = b.camLock;
  await applyPerms(svc, room);
  return ctlView(c);
}));
/** O'quvchini chiqarish. U shu qurilmadan 3 soat qayta kira olmaydi. */
app.post("/api/room/:id/remove", wrap(async (req) => {
  const svc = needReady();
  const room = teacherOnly(req);
  const identity = str(req.body?.identity, 40) || fail(400, "Ishtirokchi tanlanmagan");
  if (identity.startsWith("t-")) fail(400, "O‘qituvchini chiqarib bo‘lmaydi");
  const c = ctlOf(room);
  const device = c.devices.get(identity);
  if (device) c.banned.set(device, Date.now() + 3 * 3600_000);
  c.speakers.delete(identity);
  await command(svc, room, { type: "removed" }, [identity]);
  await new Promise((r) => setTimeout(r, 300));
  await svc.removeParticipant(room, identity).catch(() => undefined);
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
  controls.delete(room);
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
