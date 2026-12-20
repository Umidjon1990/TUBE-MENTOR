import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptChatBody, textModel, toResponsesInput, toResponsesTools, responseText, TEXT_MODEL, REASONING_ROOM } from "../server/ai-model";

test("every AI call uses GPT-6.2 Sol unless Railway names another GPT-6 model", () => {
  for (const m of ["gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-5", "", undefined]) assert.equal(textModel(m as any), TEXT_MODEL);
  assert.equal(textModel("gpt-6.3-astra"), "gpt-6.3-astra");
});

test("chat bodies drop sampling controls and get reasoning room", () => {
  const b = adaptChatBody({ model: "gpt-4o-mini", temperature: 0, max_tokens: 16384, messages: [] });
  assert.equal(b.model, TEXT_MODEL);
  assert.equal("temperature" in b, false);
  assert.equal("max_tokens" in b, false);
  assert.equal(b.max_completion_tokens, 16384 + REASONING_ROOM);
});

test("tool chats convert to the Responses API shape", () => {
  const tools = toResponsesTools([{ type: "function", function: { name: "get_lesson_text", description: "d", parameters: { type: "object" } } }]);
  assert.deepEqual(tools, [{ type: "function", name: "get_lesson_text", description: "d", parameters: { type: "object" } }]);
  const input = toResponsesInput([{ role: "user", content: [{ type: "text", text: "t" }, { type: "image_url", image_url: { url: "data:x" } }] }]);
  assert.deepEqual(input[0].content, [{ type: "input_text", text: "t" }, { type: "input_image", image_url: "data:x" }]);
  assert.equal(responseText({ output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "Javob" }] }] }), "Javob");
});
