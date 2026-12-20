import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzePauses, fluencyScore, frameTimes, parseDuration, parseSilences } from "../server/classroom-grade";

test("pauses: leading/trailing silence ignored, 2 s+ counted, 4 s+ extra", () => {
  const stderr = "silence_start: 0\nsilence_end: 1.1 | silence_duration: 1.1\nsilence_start: 5.0\nsilence_end: 7.5 | silence_duration: 2.5\nsilence_start: 9\nsilence_end: 9.8\nsilence_start: 12\nsilence_end: 17 | x\nsilence_start: 25\nsize= time=00:00:27.00 bitrate";
  const d = parseDuration(stderr);
  assert.equal(d, 27);
  const p = analyzePauses(parseSilences(stderr, d), d)!;
  assert.deepEqual([p.long, p.veryLong, p.longest], [2, 1, 5]);
  assert.equal(p.speech, Math.round((25 - 1.1 - 2.5 - 0.8 - 5) * 10) / 10);
  assert.equal(fluencyScore(p, 1), 100 - 30 - 10 - 8);
  assert.equal(fluencyScore(null), null);
});

test("frames: even spread plus camera events, no two closer than 1.5 s", () => {
  const t = frameTimes(40, [{ t: 12 }, { t: 12.6 }, { t: 33 }]);
  assert.ok(t.length >= 4 && t.length <= 14);
  for (let i = 1; i < t.length; i++) assert.ok(t[i] - t[i - 1] >= 1.5);
  assert.deepEqual(frameTimes(0.5), []);
});

test("rubric: content 60 / grammar 25 / pauses 15; second check only when needed", async () => {
  process.env.DATABASE_URL ||= "postgres://x:y@127.0.0.1:1/none";
  const { rubricPercent, needsSecondCheck } = await import("../server/classroom-tasks");
  assert.equal(rubricPercent({ content: 90, grammar: 80 }, 100), 89);
  assert.equal(rubricPercent({ content: 90, grammar: 80 }, null), Math.round((0.6 * 90 + 0.25 * 80) / 0.85));
  const v = (c: number, confidence: "high" | "low" = "high") => ({ percent: c, parts: { content: c, grammar: 80 }, confidence, missing: [], wrong: [], extra: [], note: "" });
  assert.equal(needsSecondCheck(v(90), 90, 70), false, "aniq ish — bir marta");
  assert.equal(needsSecondCheck(v(72), 73, 70), true, "o'tish chegarasida");
  assert.equal(needsSecondCheck(v(80, "low"), 82, 70), true, "ishonch past va chegaraga yaqin");
  assert.equal(needsSecondCheck(v(99, "low"), 99, 80), false, "ishonch past, lekin chegaradan uzoq");
  assert.equal(needsSecondCheck({ percent: 80, missing: [], wrong: [], extra: [], note: "" }, 72, 70), false, "eski hakam — tekshiruvsiz");
});
