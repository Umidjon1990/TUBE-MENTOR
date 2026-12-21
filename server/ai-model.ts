import type OpenAI from "openai";

// One text model for every AI feature (owner's choice, Dec 2026).
// GPT-4o / GPT-4o mini / GPT-4.1 retire on 14 Jan 2027; older names are mapped here.
export const TEXT_MODEL = "gpt-6.2-sol";

// Reasoning tokens count toward the output limit on GPT-6, so each call's
// visible-answer budget gets this much extra room.
export const REASONING_ROOM = 12000;
const MAX_OUTPUT = 128000;

/** An explicit GPT-6 override from Railway is kept; anything else becomes TEXT_MODEL. */
export function textModel(requested?: string | null): string {
  const v = String(requested || "").trim();
  return /^gpt-6/.test(v) ? v : TEXT_MODEL;
}

export const outputBudget = (max: number) => Math.min(MAX_OUTPUT, Math.max(1, Number(max) || 0) + REASONING_ROOM);

/** Rewrites a Chat Completions body so GPT-6.2 Sol accepts it. */
export function adaptChatBody<T extends Record<string, any>>(body: T): T {
  // Ovozni tinglaydigan model (harakatlar tekshiruvi) — o'zgartirilmaydi.
  if (/^gpt-audio/.test(String(body.model || ""))) return body;
  const b: Record<string, any> = { ...body, model: textModel(body.model) };
  // Sol rejects sampling controls.
  for (const k of ["temperature", "top_p", "logprobs", "top_logprobs"]) delete b[k];
  const want = b.max_completion_tokens ?? b.max_tokens;
  delete b.max_tokens;
  if (typeof want === "number" && want > 0) b.max_completion_tokens = outputBudget(want);
  // Sol cannot switch reasoning off.
  if (b.reasoning_effort === "none" || b.reasoning_effort === "minimal") b.reasoning_effort = "low";
  return b as T;
}

/** Makes every chat.completions.create call on this client go through adaptChatBody. */
export function useTextModel<C extends OpenAI>(client: C): C {
  const completions = client.chat.completions as any;
  if (completions.__textModel) return client;
  const raw = completions.create.bind(completions);
  completions.create = (body: any, options?: any) => raw(adaptChatBody(body), options);
  completions.__textModel = true;
  return client;
}

/** Chat Completions messages → Responses API input items (text and images). */
export function toResponsesInput(messages: any[]): any[] {
  return messages.map((m) => {
    if (typeof m.content === "string" || m.content == null) return { role: m.role, content: m.content || "" };
    const out = m.role === "assistant";
    return {
      role: m.role,
      content: m.content.map((p: any) =>
        p.type === "image_url"
          ? { type: "input_image", image_url: p.image_url?.url || p.image_url }
          : { type: out ? "output_text" : "input_text", text: String(p.text || "") },
      ),
    };
  });
}

/** Chat Completions function tools → Responses API function tools. */
export const toResponsesTools = (tools: any[]) =>
  tools.map((t) => ({ type: "function", name: t.function.name, description: t.function.description, parameters: t.function.parameters }));

/** The visible text of a Responses API result. */
export const responseText = (r: any): string =>
  (r?.output || [])
    .filter((o: any) => o.type === "message")
    .flatMap((o: any) => o.content || [])
    .filter((c: any) => c.type === "output_text")
    .map((c: any) => c.text)
    .join("\n")
    .trim();

/** After start-up: one plain call and one tool call, so the deploy log shows both paths work. */
export function aiSelfTest(client: OpenAI | null, tag = "sinfxona-ai"): void {
  if (!client) return;
  setTimeout(async () => {
    try {
      const a = await client.chat.completions.create(
        { model: TEXT_MODEL, messages: [{ role: "user", content: "Reply with OK." }], max_completion_tokens: outputBudget(20), reasoning_effort: "low" },
        { timeout: 90_000, maxRetries: 0 },
      );
      console.log(`[${tag}] ${TEXT_MODEL} matn: ishlayapti (${String(a.choices[0]?.message?.content || "").trim().slice(0, 10)})`);
      const b: any = await (client as any).responses.create(
        {
          model: TEXT_MODEL,
          input: "Call ping once.",
          tools: [{ type: "function", name: "ping", description: "Health check", parameters: { type: "object", properties: {}, additionalProperties: false } }],
          tool_choice: "required",
          reasoning: { effort: "low" },
          max_output_tokens: outputBudget(50),
          store: false,
        },
        { timeout: 90_000, maxRetries: 0 },
      );
      const called = (b?.output || []).some((o: any) => o.type === "function_call");
      console.log(`[${tag}] ${TEXT_MODEL} vositalar: ${called ? "ishlayapti" : "chaqirilmadi"}`);
      // Og'zaki baholash uchun matnga o'girish modeli (1 soniyalik jimlik — narxi sezilmaydi).
      const stt = process.env.CLASS_TRANSCRIBE_MODEL || "gpt-transcribe";
      const wav = Buffer.alloc(44 + 32000);
      wav.write("RIFF", 0); wav.writeUInt32LE(36 + 32000, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(32000, 40);
      const { toFile } = await import("openai");
      // Harakatlarni tinglab tekshiradigan model.
      const hm = process.env.CLASS_HARAKAT_MODEL || "gpt-audio-1.5";
      await client.chat.completions
        .create(
          { model: hm, modalities: ["text"], messages: [{ role: "user", content: [{ type: "text", text: "Reply with OK." }, { type: "input_audio", input_audio: { data: wav.toString("base64"), format: "wav" } }] }] } as any,
          { timeout: 60_000, maxRetries: 0 },
        )
        .then(() => console.log(`[${tag}] ${hm} harakat tekshiruvi: ishlayapti`))
        .catch((e: any) => console.error(`[${tag}] ${hm} harakat tekshiruvi xato: ${e?.status || ""} ${String(e?.message || e).slice(0, 200)}`));
      try {
        await client.audio.transcriptions.create({ file: await toFile(wav, "s.wav", { type: "audio/wav" }), model: stt, language: "ar", response_format: "verbose_json", timestamp_granularities: ["word"] } as any, { timeout: 60_000, maxRetries: 0 });
        console.log(`[${tag}] ${stt} transkripsiya: ishlayapti (so'z vaqtlari bilan)`);
      } catch (e: any) {
        console.warn(`[${tag}] ${stt} so'z vaqtlari bilan: ${e?.status || ""} ${String(e?.message || e).slice(0, 200)}`);
        await client.audio.transcriptions
          .create({ file: await toFile(wav, "s.wav", { type: "audio/wav" }), model: stt, language: "ar", response_format: "json" } as any, { timeout: 60_000, maxRetries: 0 })
          .then(() => console.log(`[${tag}] ${stt} transkripsiya: ishlayapti (oddiy)`))
          .catch((e2: any) => console.error(`[${tag}] ${stt} transkripsiya xato: ${e2?.status || ""} ${String(e2?.message || e2).slice(0, 200)}`));
      }
    } catch (e: any) {
      console.error(`[${tag}] ${TEXT_MODEL} xato: ${e?.status || ""} ${String(e?.message || e).slice(0, 300)}`);
    }
  }, 15000).unref?.();
}
