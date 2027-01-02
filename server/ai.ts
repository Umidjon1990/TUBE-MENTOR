// Barcha AI so'rovlarining yagona eshigi. Qaysi xizmat ishlashi (Claude yoki ChatGPT) bitta sozlama bilan almashadi:
// Ustoz xonasi → Yana → «AI xizmati». Tanlangan xizmat ishlamasa (kalit, hisob, uzilish) — ikkinchisi avtomatik ishlaydi.
import OpenAI, { toFile } from "openai";
import type { Express } from "express";
import { z } from "zod";
import { useTextModel, outputBudget, TEXT_MODEL } from "./ai-model";
import { CLAUDE_MODEL, CLAUDE_TOP_MODEL, claudeChat, claudeKey, claudeResponses, withoutClaudeItems } from "./ai-claude";
import { scribe, scribeKey, type SpeechResult } from "./ai-speech";

export type Provider = "claude" | "openai";
export const isProvider = (v: unknown): v is Provider => v === "claude" || v === "openai";
/** Natijasi bahoga yoki dars matniga aylanadigan ishlar — Claude'ning eng kuchli modeli bilan. */
const TOP_FEATURES = new Set(["baholash", "dars", "test"]);

/* ---------------- ChatGPT mijozi ---------------- */
let oa: OpenAI | undefined;
export const openaiKey = () => process.env.OPENAI_API_KEY || process.env.AI_INTEGRATIONS_OPENAI_API_KEY || "";
export function openaiClient(): OpenAI {
  const key = openaiKey();
  if (!key) throw new Error("OPENAI_API_KEY sozlanmagan");
  return (oa ||= useTextModel(new OpenAI({ apiKey: key, ...(process.env.OPENAI_API_KEY ? {} : { baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL }) })));
}
export const hasKey = (p: Provider) => !!(p === "claude" ? claudeKey() : openaiKey());
export const aiConfigured = () => hasKey("claude") || hasKey("openai");

/* ---------------- Tanlov va holat ---------------- */
// Baza moduli kechiktirib ulanadi: test va yordamchi skriptlar bazasiz ham ishlaydi.
const db = async () => (process.env.DATABASE_URL ? (await import("./db")).pool : null);
let choice: { at: number; value: Provider | null } = { at: 0, value: null };
export async function preferred(): Promise<Provider> {
  if (Date.now() - choice.at > 15_000) {
    try {
      const v = (await (await db())?.query("SELECT provider FROM cls_ai_settings"))?.rows[0]?.provider;
      choice = { at: Date.now(), value: isProvider(v) ? v : null };
    } catch {
      choice.at = Date.now(); // baza javob bermasa — oxirgi ma'lum tanlov
    }
  }
  return choice.value || (isProvider(process.env.AI_PROVIDER) ? process.env.AI_PROVIDER : "claude");
}
type Health = { ok: boolean; at: number; error?: string; kind?: string };
const health: Record<string, Health> = {};
const REASON: Record<string, string> = { kredit: "hisobda mablag‘ yo‘q", kalit: "kalit noto‘g‘ri yoki ruxsat berilmagan", limit: "so‘rovlar chegarasiga yetildi", aloqa: "xizmat vaqtincha javob bermayapti", xato: "so‘rov bajarilmadi" };
export function errorKind(e: any): keyof typeof REASON {
  const s = Number(e?.status) || 0, m = String(e?.message || e);
  if (s === 402 || /credit|insufficient_quota|quota_exceeded|billing|payment/i.test(m)) return "kredit";
  if (s === 401 || s === 403 || /sozlanmagan|permission/i.test(m)) return "kalit";
  if (s === 429) return "limit";
  if (!s || s >= 500) return "aloqa";
  return "xato";
}
function mark(name: string, e?: any) {
  const before = health[name];
  if (!e) return void (health[name] = { ok: true, at: Date.now() });
  const kind = errorKind(e);
  health[name] = { ok: false, at: Date.now(), kind, error: String(e?.message || e).replace(/sk-[\w-]+/g, "sk-…").slice(0, 220) };
  if (before?.ok !== false || before.kind !== kind) console.error(`[ai] ${name}: ${REASON[kind]} — ${health[name].error}`);
}
/** Hisob yoki kalit muammosi bo'lgan xizmat 5 daqiqa navbat oxiriga o'tadi — har so'rovda vaqt ketmasin. */
const down = (name: string) => health[name]?.ok === false && ["kredit", "kalit"].includes(health[name].kind!) && Date.now() - health[name].at < 300_000;
async function order(): Promise<Provider[]> {
  const first = await preferred();
  const list = ([first, first === "claude" ? "openai" : "claude"] as Provider[]).filter(hasKey);
  return list.sort((a, b) => Number(down(a)) - Number(down(b)));
}
async function record(provider: string, model: string, feature: string, input = 0, output = 0) {
  try {
    await (await db())?.query(
      `INSERT INTO cls_ai_usage(day,provider,model,feature,calls,input_tokens,output_tokens) VALUES((now() AT TIME ZONE 'Asia/Tashkent')::date,$1,$2,$3,1,$4,$5)
       ON CONFLICT(day,provider,model,feature) DO UPDATE SET calls=cls_ai_usage.calls+1, input_tokens=cls_ai_usage.input_tokens+EXCLUDED.input_tokens, output_tokens=cls_ai_usage.output_tokens+EXCLUDED.output_tokens`,
      [provider, model, feature, input, output],
    );
  } catch {
    // hisob yozilmasa ham javob berilaveradi
  }
}

/* ---------------- So'rov ---------------- */
type CallOpts = { timeout?: number; maxRetries?: number };
async function ask(p: Provider, kind: "chat" | "responses", body: any, feature: string, o: CallOpts) {
  let r: any;
  if (p === "claude") {
    const model = TOP_FEATURES.has(feature) ? CLAUDE_TOP_MODEL() : CLAUDE_MODEL();
    r = await (kind === "chat" ? claudeChat : claudeResponses)(body, { model, ...o });
    void record(p, r.model, feature, r.used.input, r.used.output);
  } else {
    const c: any = openaiClient();
    r = kind === "chat" ? await c.chat.completions.create(body, o) : await c.responses.create({ ...body, model: TEXT_MODEL, input: withoutClaudeItems(body.input) }, o);
    void record(p, r?.model || TEXT_MODEL, feature, r?.usage?.prompt_tokens ?? r?.usage?.input_tokens, r?.usage?.completion_tokens ?? r?.usage?.output_tokens);
  }
  mark(p);
  return r;
}
async function run(kind: "chat" | "responses", body: any, feature: string, o: CallOpts = {}) {
  // Ovozni o'zi tinglaydigan model faqat ChatGPT'da bor (harakatlar tekshiruvi).
  const list: Provider[] = /^gpt-audio/.test(String(body.model || "")) ? (hasKey("openai") ? ["openai"] : []) : await order();
  if (!list.length) throw Object.assign(new Error("AI xizmati sozlanmagan"), { status: 503 });
  let last: any;
  for (const p of list) {
    try {
      return await ask(p, kind, body, feature, o);
    } catch (e) {
      last = e;
      mark(p, e);
    }
  }
  throw last;
}
/** OpenAI SDK ko'rinishidagi mijoz. `feature` — sarf hisobi va model tanlovi uchun nom. */
export const aiClient = (feature: string) =>
  ({
    chat: { completions: { create: (body: any, o?: CallOpts) => run("chat", body, feature, o) } },
    responses: { create: (body: any, o?: CallOpts) => run("responses", body, feature, o) },
  }) as unknown as OpenAI;

/** Ovozni matnga o'girish — tanlangan xizmatga mos tartibda, biri ishlamasa ikkinchisi. */
export async function transcribeAny(audio: Buffer, mime: string, openaiWay: () => Promise<SpeechResult>, o: { language?: string } = {}): Promise<SpeechResult> {
  const ways: [string, () => Promise<SpeechResult>][] = [];
  if (scribeKey()) ways.push(["scribe", () => scribe(audio, mime, o)]);
  if (openaiKey()) ways.push(["openai", openaiWay]);
  if ((await preferred()) === "openai") ways.reverse();
  ways.sort((a, b) => Number(down(a[0])) - Number(down(b[0])));
  if (!ways.length) throw Object.assign(new Error("Ovozni matnga o‘girish xizmati sozlanmagan"), { status: 503 });
  let last: any;
  for (const [name, way] of ways) {
    try {
      const r = await way();
      if (name === "scribe") mark(name);
      void record(name === "scribe" ? "elevenlabs" : "openai", r.model || name, "ovoz");
      return r;
    } catch (e) {
      last = e;
      mark(name, e);
    }
  }
  throw last;
}

/* ---------------- Tekshiruv ---------------- */
const SILENCE = () => {
  const wav = Buffer.alloc(44 + 32000);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + 32000, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(32000, 40);
  return wav;
};
async function probe(name: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    mark(name);
  } catch (e) {
    mark(name, e);
  }
}
const PING = { messages: [{ role: "user", content: "Reply with OK." }], max_completion_tokens: outputBudget(20), reasoning_effort: "low" };
/** Hamma xizmatga bittadan kichik so'rov (narxi sezilmaydi). */
export async function checkAll() {
  const o = { timeout: 15_000, maxRetries: 0 };
  await Promise.all([
    hasKey("claude") && probe("claude", () => claudeChat(PING, { model: CLAUDE_MODEL(), ...o })),
    hasKey("claude") && CLAUDE_TOP_MODEL() !== CLAUDE_MODEL() && probe("claude_top", async () => {
      const r = await claudeChat(PING, { model: CLAUDE_TOP_MODEL(), ...o });
      if (!String(r.model).startsWith(CLAUDE_TOP_MODEL())) throw new Error(`${CLAUDE_TOP_MODEL()} bu hisobda ochilmagan, o‘rniga ${r.model}`);
    }),
    hasKey("openai") && probe("openai", () => openaiClient().chat.completions.create({ model: TEXT_MODEL, ...PING } as any, o)),
    scribeKey() && probe("scribe", () => scribe(SILENCE(), "audio/wav", { language: "ar", timeout: 15_000 })),
  ]);
  return state();
}
function state() {
  const one = (name: string, key: boolean) => {
    const h = health[name];
    return { key, ok: key && h ? h.ok : null, reason: h && !h.ok ? REASON[h.kind!] : null, error: h?.error || null, checkedAt: h ? new Date(h.at).toISOString() : null };
  };
  return {
    claude: { ...one("claude", hasKey("claude")), model: CLAUDE_MODEL(), topModel: CLAUDE_TOP_MODEL(), topOk: health.claude_top?.ok ?? null },
    openai: { ...one("openai", hasKey("openai")), model: TEXT_MODEL },
    scribe: one("scribe", !!scribeKey()),
  };
}
/** Matnli AI hozir haqiqatan javob beradimi (navbatni qayta boshlashdan oldin). */
export async function aiReady() {
  try {
    await aiClient("tekshiruv").chat.completions.create(PING as any, { timeout: 30_000, maxRetries: 0 });
    return true;
  } catch {
    return false;
  }
}
export function startAiCheck() {
  setTimeout(async () => {
    const s = await checkAll().catch(() => null);
    if (!s) return;
    const say = (x: any) => (!x.key ? "kalit yo‘q" : x.ok ? "ishlayapti" : `ISHLAMAYAPTI (${x.reason}: ${x.error})`);
    console.log(`[ai] tanlangan: ${await preferred()} | Claude ${s.claude.model}: ${say(s.claude)} | ${s.claude.topModel}: ${s.claude.topOk === null ? "—" : s.claude.topOk ? "ishlayapti" : "ochilmagan"} | ChatGPT: ${say(s.openai)} | Scribe: ${say(s.scribe)}`);
  }, 12_000).unref?.();
}

/* ---------------- Yo'llar ---------------- */
export async function registerAi(app: Express) {
  const { pool } = await import("./db");
  const { ClassError, isAdmin, requireStaff, route } = await import("./classroom");
  const { platformKeyMatches } = await import("./platform-bridge");
  const { pendingGrades, resumeGrades } = await import("./classroom-tasks");
  const P = "/api/platform/class";
  const onlyAdmin = async (req: any) => {
    const id = String(req.session.userId);
    if (!(await isAdmin(id))) throw new ClassError(403, "Faqat admin uchun");
    return id;
  };
  const view = async () => {
    const [usage, pending] = await Promise.all([
      pool.query(
        `SELECT provider, model, sum(calls)::int AS calls, sum(input_tokens)::float8 AS input, sum(output_tokens)::float8 AS output
           FROM cls_ai_usage WHERE day >= date_trunc('month', now() AT TIME ZONE 'Asia/Tashkent')::date GROUP BY provider, model ORDER BY calls DESC`,
      ),
      pendingGrades(),
    ]);
    return { provider: await preferred(), active: (await order())[0] || null, ...state(), usage: usage.rows, pending };
  };
  app.get(P + "/admin/ai", requireStaff, route(async (req) => (await onlyAdmin(req), view())));
  app.put(P + "/admin/ai", requireStaff, route(async (req) => {
    const uid = await onlyAdmin(req);
    const { provider } = z.object({ provider: z.enum(["claude", "openai"]) }).parse(req.body);
    if (!hasKey(provider)) throw new ClassError(400, provider === "claude" ? "Claude kaliti hali qo‘yilmagan (Railway → ANTHROPIC_API_KEY)" : "ChatGPT kaliti qo‘yilmagan");
    await pool.query("INSERT INTO cls_ai_settings(provider,updated_by) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET provider=$1, updated_by=$2, updated_at=now()", [provider, uid]);
    choice = { at: Date.now(), value: provider };
    for (const k of Object.keys(health)) delete health[k];
    await checkAll();
    void resumeGrades("xizmat almashtirildi");
    return view();
  }));
  app.post(P + "/admin/ai/check", requireStaff, route(async (req) => (await onlyAdmin(req), await checkAll(), view())));
  app.post(P + "/admin/ai/regrade", requireStaff, route(async (req) => {
    await onlyAdmin(req);
    const n = await resumeGrades("ustoz buyrug‘i", true);
    if (n === null) throw new ClassError(503, "AI hozir javob bermayapti. Avval holatni tekshiring.");
    return { queued: n };
  }));

  // Sayt serveri (Telegram bot, sayt yordamchisi) ham shu eshikdan foydalanadi: kalit faqat shu yerda turadi.
  const service = (fn: (req: any) => Promise<unknown>) =>
    route(async (req) => {
      if (!platformKeyMatches(req.get("x-platform-key"))) throw new ClassError(403, "Xizmat ruxsati yo‘q");
      try {
        return await fn(req);
      } catch (e: any) {
        if (e instanceof ClassError || e instanceof z.ZodError) throw e;
        throw new ClassError(502, "AI: " + REASON[errorKind(e)]);
      }
    });
  app.post(P + "/service/ai", service(async (req) => {
    const b = z.object({ kind: z.enum(["chat", "responses"]), feature: z.string().regex(/^[a-z-]{2,30}$/).default("sayt"), body: z.record(z.any()) }).parse(req.body);
    return run(b.kind, b.body, b.feature, { timeout: 80_000, maxRetries: 1 });
  }));
  app.post(P + "/service/ai/transcribe", service(async (req) => {
    const b = z.object({ audio: z.string().min(20).max(9_000_000), mime: z.string().max(60).default("audio/ogg"), prompt: z.string().max(500).optional() }).parse(req.body);
    const audio = Buffer.from(b.audio, "base64");
    const r = await transcribeAny(audio, b.mime, async () => {
      const t: any = await openaiClient().audio.transcriptions.create({ file: await toFile(audio, "voice.ogg", { type: b.mime }), model: "whisper-1", ...(b.prompt ? { prompt: b.prompt } : {}) }, { timeout: 60_000 });
      return { text: String(t.text || ""), model: "whisper-1" };
    });
    return { text: r.text };
  }));
}
