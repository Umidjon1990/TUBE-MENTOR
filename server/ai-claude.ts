// Claude (Anthropic) ulagichi: loyihadagi OpenAI ko'rinishidagi so'rovlarni Claude Messages API'ga o'giradi va
// javobni o'sha ko'rinishda qaytaradi — shuning uchun chaqiruv joylari provayderdan qat'i nazar bir xil qoladi.
// Claude 5.6 qoidalari: fikrlash doim yoqiq, temperature/top_p yo'q, vositani majburlab bo'lmaydi, oxirgi xabar o'quvchiniki.
// Claude ovoz faylini qabul qilmaydi — ovoz server/ai-speech.ts da matnga o'giriladi.
import Anthropic from "@anthropic-ai/sdk";
import { jsonrepair } from "jsonrepair";

/** Jonli javoblar (yordamchi, video savol, bot, kadr tekshiruvi). */
export const CLAUDE_MODEL = () => process.env.CLAUDE_MODEL || "claude-opus-5-6";
/** Xato qilish mumkin bo'lmagan ishlar (og'zaki baholash, dars va test tuzish) — eng kuchli model. */
export const CLAUDE_TOP_MODEL = () => process.env.CLAUDE_TOP_MODEL || "claude-fable-5-2";

let sdk: { key: string; url: string; client: Anthropic } | undefined;
export const claudeKey = () => (process.env.ANTHROPIC_API_KEY || "").trim();
function client() {
  const key = claudeKey(), url = process.env.ANTHROPIC_BASE_URL || "";
  if (!key) throw new Error("ANTHROPIC_API_KEY sozlanmagan");
  if (!sdk || sdk.key !== key || sdk.url !== url) sdk = { key, url, client: new Anthropic({ apiKey: key, maxRetries: 2, ...(url ? { baseURL: url } : {}) }) };
  return sdk.client;
}

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
function imageBlock(url: string): any {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (!m) return /^https:\/\//.test(url) ? { type: "image", source: { type: "url", url } } : { type: "text", text: "[rasm]" };
  const data = m[2], head = Buffer.from(data.slice(0, 32), "base64");
  // Telefon ba'zan noto'g'ri tur yozadi — haqiqiy turi fayl boshidan aniqlanadi.
  const real = head[0] === 0xff && head[1] === 0xd8 ? "image/jpeg" : head.subarray(1, 4).toString("latin1") === "PNG" ? "image/png" : head.subarray(0, 3).toString("latin1") === "GIF" ? "image/gif" : head.subarray(8, 12).toString("latin1") === "WEBP" ? "image/webp" : m[1];
  return IMAGE_TYPES.includes(real) ? { type: "image", source: { type: "base64", media_type: real, data } } : { type: "text", text: "[rasm ochilmadi]" };
}
function blocks(content: any): any[] {
  if (content == null) return [];
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: content }] : [];
  return (content as any[]).flatMap((p) =>
    p.type === "image_url" || p.type === "input_image"
      ? [imageBlock(String(p.image_url?.url || p.image_url || ""))]
      : String(p.text || "").trim()
        ? [{ type: "text", text: String(p.text) }]
        : [],
  );
}

/** Chat Completions xabarlari yoki Responses API elementlari → Claude `system` va `messages`. */
export function toClaudeMessages(items: any[]) {
  const system: string[] = [];
  const messages: { role: "user" | "assistant"; content: any[] }[] = [];
  const push = (role: "user" | "assistant", content: any[]) => {
    if (!content.length) return;
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...content);
    else messages.push({ role, content: [...content] });
  };
  for (const m of items) {
    if (m.type === "claude_turn") push("assistant", m.content); // fikrlash bloklari o'zgarishsiz qaytariladi
    else if (m.from_claude || m.type === "reasoning") continue;
    else if (m.type === "function_call") push("assistant", [{ type: "tool_use", id: m.call_id, name: m.name, input: JSON.parse(m.arguments || "{}") }]);
    else if (m.type === "function_call_output") push("user", [{ type: "tool_result", tool_use_id: m.call_id, content: String(m.output ?? "") }]);
    else if (m.role === "system" || m.role === "developer") system.push(blocks(m.content).map((b) => b.text || "").join("\n"));
    else push(m.role === "assistant" ? "assistant" : "user", blocks(m.content));
  }
  if (messages[0]?.role !== "user") messages.unshift({ role: "user", content: [{ type: "text", text: "(suhbat boshi)" }] });
  if (messages.at(-1)!.role === "assistant") messages.push({ role: "user", content: [{ type: "text", text: "Davom et." }] });
  return { system: system.filter(Boolean).join("\n\n"), messages };
}

const JSON_ONLY = "Javobni faqat bitta to‘g‘ri JSON obyekt ko‘rinishida qaytar: boshida ham, oxirida ham izoh yoki ``` belgisi bo‘lmasin.";
/** Matn ichidagi JSON obyekt (``` yoki izoh aralashgan bo'lsa ham). Topilmasa — xato. */
export function onlyJson(text: string): string {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0) throw new Error("Claude JSON qaytarmadi");
  const raw = text.slice(a, b > a ? b + 1 : undefined);
  try {
    JSON.parse(raw);
    return raw;
  } catch {
    const fixed = jsonrepair(raw);
    JSON.parse(fixed);
    return fixed;
  }
}

type Opts = { model: string; timeout?: number; maxRetries?: number };
type Want = { format?: any; effort?: string; max?: number; tools?: any[]; toolChoice?: any };
async function send(items: any[], want: Want, o: Opts) {
  const { system, messages } = toClaudeMessages(items);
  const json = want.format?.type === "json_object";
  // JSON talabi oxirgi xabarga qo'shiladi: tizim ko'rsatmasi vositalar sikli davomida o'zgarmasligi shart.
  if (json) messages.at(-1)!.content.push({ type: "text", text: JSON_ONLY });
  const effort = ["low", "medium", "high", "xhigh", "max"].includes(String(want.effort)) ? want.effort : "medium";
  const body: any = {
    max_tokens: Math.min(128000, Math.max(16000, want.max || 32000)),
    ...(system ? { system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] } : {}),
    messages,
    ...(want.tools?.length ? { tools: want.tools, tool_choice: { type: want.toolChoice === "none" ? "none" : "auto" } } : {}),
    output_config: { effort, ...(want.format?.type === "json_schema" ? { format: { type: "json_schema", schema: want.format.schema } } : {}) },
  };
  const call = async (model: string) => {
    const r: any = await client().messages.create({ ...body, model }, { timeout: o.timeout ?? 180_000, ...(o.maxRetries === undefined ? {} : { maxRetries: o.maxRetries }) });
    if (!["end_turn", "stop_sequence", "tool_use"].includes(r.stop_reason)) throw Object.assign(new Error(`Claude javobi tugallanmadi: ${r.stop_reason}`), { stopReason: r.stop_reason });
    const text = r.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
    return { r, text: json ? onlyJson(text) : text };
  };
  try {
    return await call(o.model);
  } catch (e: any) {
    // Eng kuchli model bu hisobda ochilmagan, band yoki javobni rad etgan — Opus bilan yana bir urinish.
    const other = CLAUDE_MODEL();
    if (o.model !== other && ([400, 403, 404, 529].includes(e?.status) || e?.stopReason)) {
      console.warn(`[ai] ${o.model}: ${String(e?.message || e).slice(0, 160)} → ${other}`);
      return call(other);
    }
    // JSON buzilgan yoki sxema bajarilmagan — bir marta takrorlanadi.
    if (!e?.status && (e?.stopReason === "schema_enforcement_failed" || /JSON/i.test(String(e?.message)))) return call(o.model);
    throw e;
  }
}
const usageOf = (r: any) => ({
  input: (r.usage?.input_tokens || 0) + (r.usage?.cache_read_input_tokens || 0) + (r.usage?.cache_creation_input_tokens || 0),
  output: r.usage?.output_tokens || 0,
});

/** chat.completions.create o'rnida. */
export async function claudeChat(body: any, o: Opts) {
  const f = body.response_format;
  const { r, text } = await send(
    body.messages,
    { format: f?.type === "json_schema" ? { type: "json_schema", schema: f.json_schema.schema } : f, effort: body.reasoning_effort, max: body.max_completion_tokens ?? body.max_tokens },
    o,
  );
  return { provider: "claude", model: r.model, used: usageOf(r), choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }] };
}

/** responses.create o'rnida (vositalar bilan). `output` keyingi so'rovga aynan shu holda qaytariladi. */
export async function claudeResponses(body: any, o: Opts) {
  const items = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input;
  const { r, text } = await send(
    body.instructions ? [{ role: "system", content: body.instructions }, ...items] : items,
    {
      format: body.text?.format,
      effort: body.reasoning?.effort,
      max: body.max_output_tokens,
      tools: body.tools?.map((t: any) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
      toolChoice: body.tool_choice,
    },
    o,
  );
  const calls = r.stop_reason === "tool_use" ? r.content.filter((b: any) => b.type === "tool_use") : [];
  return {
    provider: "claude",
    model: r.model,
    used: usageOf(r),
    output: [
      { type: "claude_turn", content: r.content },
      ...calls.map((b: any) => ({ type: "function_call", from_claude: true, call_id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) })),
      ...(text ? [{ type: "message", role: "assistant", from_claude: true, content: [{ type: "output_text", text }] }] : []),
    ],
  };
}
/** Claude boshlagan suhbat ChatGPT'ga o'tsa — Claude'ga xos bloklar olib tashlanadi. */
export const withoutClaudeItems = (input: any) => (Array.isArray(input) ? input.filter((m) => m.type !== "claude_turn").map(({ from_claude: _c, ...m }: any) => m) : input);
