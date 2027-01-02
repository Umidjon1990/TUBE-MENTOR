import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

// Bazasiz, soxta Claude / ChatGPT / ElevenLabs serverlari bilan: almashish, zaxira va o'girish qoidalari.
delete process.env.DATABASE_URL;
const seen = { claude: [] as any[], openai: [] as any[], scribe: [] as string[] };
let claude: (b: any) => any, openai: (b: any) => any, scribe: (b: string) => any;
const server = createServer(async (req, res) => {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  const raw = Buffer.concat(parts).toString("latin1");
  let out: any;
  if (req.url === "/v1/messages") { const b = JSON.parse(Buffer.concat(parts).toString()); seen.claude.push(b); out = claude(b); }
  else if (req.url === "/v1/speech-to-text") { seen.scribe.push(raw); out = scribe(raw); }
  else { const b = JSON.parse(Buffer.concat(parts).toString()); seen.openai.push(b); out = openai(b); }
  res.statusCode = out.status || 200;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(out.body));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
Object.assign(process.env, { ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: base, ELEVENLABS_API_KEY: "test", ELEVENLABS_BASE_URL: base, AI_INTEGRATIONS_OPENAI_API_KEY: "test", AI_INTEGRATIONS_OPENAI_BASE_URL: base + "/v1" });
delete process.env.OPENAI_API_KEY;
after(() => { server.close(); server.closeAllConnections(); });
const { aiClient, transcribeAny, errorKind } = await import("../server/ai");
const say = (text: string, extra: any = {}) => ({ body: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-6", stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 3 }, content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text }], ...extra } });
const gpt = (text: string) => ({ body: { id: "c", model: "gpt-6.2-sol", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } } });
const once = { maxRetries: 0 };
openai = () => gpt("gpt");

test("Claude so'rovi: tizim, rasm, sxema va faqat ruxsat etilgan sozlamalar", async () => {
  claude = () => say('{"a":1}');
  const r = await aiClient("baholash").chat.completions.create({
    model: "gpt-6.2-sol", temperature: 0, reasoning_effort: "high",
    response_format: { type: "json_schema", json_schema: { name: "x", strict: true, schema: { type: "object", properties: {} } } } as any,
    messages: [{ role: "system", content: "QOIDA" }, { role: "assistant", content: "oldingi" }, { role: "user", content: [{ type: "text", text: "savol" }, { type: "image_url", image_url: { url: "data:image/png;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array(30).fill(0)]).toString("base64") } }] }],
  } as any, once);
  const b = seen.claude.at(-1);
  assert.equal(r.choices[0].message.content, '{"a":1}');
  assert.equal(b.model, "claude-fable-5-2");
  assert.equal(b.system[0].text, "QOIDA");
  assert.equal(b.messages[0].role, "user");
  assert.equal(b.messages.at(-1).content[1].source.media_type, "image/jpeg");
  assert.equal(b.output_config.effort, "high");
  assert.equal(b.output_config.format.type, "json_schema");
  for (const k of ["temperature", "top_p", "thinking", "response_format"]) assert.ok(!(k in b), k);
});

test("Kuchli model ochilmagan bo'lsa Opus; JSON ``` bilan kelsa ham o'qiladi", async () => {
  claude = (b) => (b.model === "claude-fable-5-2" ? { status: 404, body: { type: "error", error: { type: "not_found_error", message: "model" } } } : say('```json\n{"title":"T"}\n```'));
  const r = await aiClient("test").chat.completions.create({ messages: [{ role: "user", content: "x" }], response_format: { type: "json_object" } } as any, once);
  assert.deepEqual(JSON.parse(r.choices[0].message.content!), { title: "T" });
  assert.equal(seen.claude.at(-1).model, "claude-opus-5-6");
  assert.match(seen.claude.at(-1).messages.at(-1).content.at(-1).text, /JSON/);
});

test("Vositalar sikli: fikrlash bloklari o'zgarishsiz, natija tool_result bo'lib qaytadi", async () => {
  claude = (b) => (b.messages.at(-1).content[0].type === "tool_result" ? say("tayyor") : say("", { stop_reason: "tool_use", content: [{ type: "thinking", thinking: "", signature: "imzo" }, { type: "tool_use", id: "t1", name: "get", input: { n: 5 } }] }));
  const ai: any = aiClient("yordamchi"), input: any[] = [{ role: "system", content: "S" }, { role: "user", content: "savol" }];
  const tools = [{ type: "function", name: "get", description: "d", parameters: { type: "object", properties: {} } }];
  const r1 = await ai.responses.create({ input, tools, reasoning: { effort: "low" } }, once);
  const call = r1.output.find((o: any) => o.type === "function_call");
  assert.equal(call.arguments, '{"n":5}');
  input.push(...r1.output, { type: "function_call_output", call_id: call.call_id, output: "5" });
  const r2 = await ai.responses.create({ input, tools, reasoning: { effort: "low" } }, once);
  const m = seen.claude.at(-1).messages;
  assert.equal(m.length, 3);
  assert.equal(m[1].content[0].signature, "imzo");
  assert.equal(m[1].content.length, 2);
  assert.equal(m[2].content[0].tool_use_id, "t1");
  assert.equal(r2.output.find((o: any) => o.type === "message").content[0].text, "tayyor");
  // Shu suhbat ChatGPT'ga o'tsa — Claude bloklari yuborilmaydi.
  claude = () => ({ status: 500, body: { error: { message: "x" } } });
  openai = () => ({ body: { output: [] } });
  await ai.responses.create({ input, tools }, once);
  assert.ok(seen.openai.at(-1).input.every((i: any) => i.type !== "claude_turn" && !("from_claude" in i)));
  openai = () => gpt("gpt");
});

test("Hisob tugasa ikkinchi xizmatga o'tadi va bir necha daqiqa birinchisini kutmaydi", async () => {
  claude = () => ({ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low" } } });
  const ask = () => aiClient("savol").chat.completions.create({ messages: [{ role: "user", content: "x" }] } as any, once);
  assert.equal((await ask()).choices[0].message.content, "gpt");
  const n = seen.claude.length;
  await ask();
  assert.equal(seen.claude.length, n);
  openai = () => ({ status: 429, body: { error: { message: "You have no credits remaining." } } });
  claude = () => say("qaytdi");
  assert.equal((await ask()).choices[0].message.content, "qaytdi"); // ikkinchisi yiqilsa — birinchisi baribir sinaladi
  openai = () => gpt("gpt");
  assert.equal(errorKind({ status: 429, message: "You have no credits remaining" }), "kredit");
  assert.equal(errorKind({ status: 429, message: "rate" }), "limit");
});

test("Ovoz: Scribe birinchi, ishlamasa ChatGPT yo'li; faqat so'zlar olinadi", async () => {
  scribe = (raw) => (raw.includes("scribe_v3") ? { status: 400, body: { detail: "model not available" } } : { body: { language_code: "ara", text: "انا طالب", words: [{ type: "word", text: "انا", start: 0, end: 0.4 }, { type: "spacing", text: " ", start: 0.4, end: 0.5 }, { type: "word", text: "طالب", start: 0.5, end: 1 }] } });
  const other = async () => ({ text: "zaxira" });
  const r = await transcribeAny(Buffer.from("x"), "audio/wav", other, { language: "ar" });
  assert.equal(r.model, "scribe_v2");
  assert.equal(r.words?.length, 2);
  assert.match(seen.scribe.at(-1)!, /language_code"\r\n\r\nar/);
  scribe = () => ({ status: 401, body: { detail: { status: "missing_permissions" } } });
  assert.equal((await transcribeAny(Buffer.from("x"), "audio/wav", other)).text, "zaxira");
});
