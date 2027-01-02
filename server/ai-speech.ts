// Ovozni matnga o'girish: ChatGPT (gpt-transcribe) yoki ElevenLabs Scribe. Claude ovozni eshitmaydi, shuning uchun
// Claude tanlanganda Scribe birinchi ishlaydi; biri ishlamasa — ikkinchisi.
export type SpeechResult = { text: string; words?: { word: string; start: number; end: number }[]; model?: string; language?: string };
const noModel = new Set<string>();
export const scribeKey = () => (process.env.ELEVENLABS_API_KEY || "").trim();

export async function scribe(audio: Buffer, mime: string, o: { language?: string; timeout?: number } = {}): Promise<SpeechResult> {
  const key = scribeKey();
  if (!key) throw new Error("ELEVENLABS_API_KEY sozlanmagan");
  const ext = /flac|ogg|mp4|mpeg|wav|webm/.exec(mime)?.[0] || "webm";
  const call = async (model: string): Promise<SpeechResult> => {
    const form = new FormData();
    form.set("model_id", model);
    form.set("file", new Blob([new Uint8Array(audio)], { type: mime }), `audio.${ext === "mpeg" ? "mp3" : ext}`);
    if (o.language) form.set("language_code", o.language);
    form.set("timestamps_granularity", "word");
    form.set("tag_audio_events", "false"); // «(laughter)» kabi belgilar o'quvchi so'zi deb hisoblanmasin
    form.set("diarize", "false");
    const r = await fetch((process.env.ELEVENLABS_BASE_URL || "https://api.elevenlabs.io") + "/v1/speech-to-text", { method: "POST", headers: { "xi-api-key": key }, body: form, signal: AbortSignal.timeout(o.timeout ?? 150_000) });
    if (!r.ok) {
      const why = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
      throw Object.assign(new Error(`ElevenLabs Scribe ${r.status}: ${why}`), { status: r.status });
    }
    const d: any = await r.json();
    const words = (Array.isArray(d.words) ? d.words : []).filter((w: any) => w.type === "word" && w.start != null && w.end != null).map((w: any) => ({ word: String(w.text), start: Number(w.start), end: Number(w.end) }));
    return { text: String(d.text || "").trim(), words: words.length ? words : undefined, model, language: d.language_code };
  };
  const main = process.env.CLASS_SCRIBE_MODEL || "scribe_v3";
  if (main !== "scribe_v2" && !noModel.has(main)) {
    try {
      return await call(main);
    } catch (e: any) {
      if (!([400, 404, 422].includes(e?.status) && /model/i.test(String(e.message)))) throw e;
      noModel.add(main);
      console.warn(`[ai] ${main} ochilmagan → scribe_v2`);
    }
  }
  return call("scribe_v2");
}
