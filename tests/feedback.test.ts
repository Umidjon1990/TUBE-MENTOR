import { test } from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ||= "postgres://x:y@127.0.0.1:1/none";
const { assignFeedback, bandOf, BANDS, CAMERA, cameraTimes, composeComment, phrasesIn, pickFresh, PRAISE } = await import("../server/classroom-feedback");

test("ball oralig'i: 10, 9, 8, 7, 6, past (foiz bo'yicha, maksimal ball istalgan)", () => {
  assert.deepEqual([10, 9, 8, 7, 6, 5, 0].map((s) => bandOf(s, 10)), ["a10", "a9", "a8", "a7", "a6", "low", "low"]);
  assert.equal(bandOf(5, 5), "a10");
  assert.equal(bandOf(18, 20), "a9");
});

test("bank: har oraliqda kamida 8 xil, hammasi ikkinchi shaxsda, uchinchi shaxs yo'q", () => {
  for (const b of BANDS) {
    assert.ok(PRAISE[b].length >= 8, b);
    assert.equal(new Set(PRAISE[b]).size, PRAISE[b].length, "takror yo'q: " + b);
  }
  const all = [...BANDS.flatMap((b) => PRAISE[b]), ...CAMERA].join(" ");
  assert.doesNotMatch(all, /o‘quvchi|qilsin|bersin|aytsin/i);
});

test("maqtov oldin ishlatilgan bo'lsa takrorlanmaydi; hammasi ishlatilgan bo'lsa — eng eskisi", () => {
  const list = PRAISE.a9;
  const used = list.slice(0, list.length - 1); // bittasidan boshqa hammasi
  assert.equal(pickFresh(list, used, "x"), list[list.length - 1]);
  const allUsed = [...list].reverse(); // eng yangisi birinchi → eng eskisi list[0]
  assert.equal(pickFresh(list, allUsed, "x"), list[0]);
});

test("bir o'quvchining bir nechta ishi: maqtovlar ham, kamera jumlasi ham bir-biridan farq qiladi", () => {
  const ev = { events: [{ t: 2 }, { t: 13 }, { t: 19 }] };
  const items = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, user_id: "u1", ai_judge: { feedback: "Faqat «المشي» qismini takrorlang." }, proctor: ev }));
  const recent = new Map([["u1", [PRAISE.a10[0], PRAISE.a10[1]]]]);
  const fb = assignFeedback(items, recent);
  const a10 = items.map((it) => fb.get(it.id)!.praise.a10);
  assert.equal(new Set(a10).size, 5, "har ishga boshqa maqtov");
  assert.ok(!a10.includes(PRAISE.a10[0]) && !a10.includes(PRAISE.a10[1]), "oldingi izohlardagisi ishlatilmaydi");
  const cams = items.map((it) => fb.get(it.id)!.camera);
  assert.equal(new Set(cams).size, 5);
  assert.ok(cams.every((c) => c!.includes("0:02, 0:13, 0:19")));
  // Boshqa o'quvchiga ta'sir qilmaydi
  const other = assignFeedback([{ id: "z", user_id: "u2", ai_judge: {}, proctor: null }], new Map());
  assert.equal(other.get("z")!.camera, null);
});

test("yakuniy izoh: to'liq ballda maslahatsiz, boshqa ballda maqtov + maslahat + kamera", () => {
  const f = { tips: "Faqat «المشي في الطبيعة» qismini takrorlab oling.", camera: "Kamera eslatmasi.", praise: Object.fromEntries(BANDS.map((b) => [b, `[${b}]`])) as any };
  assert.equal(composeComment(f, 10, 10), "[a10] Kamera eslatmasi.");
  assert.equal(composeComment(f, 9, 10), "[a9] Faqat «المشي في الطبيعة» qismini takrorlab oling. Kamera eslatmasi.");
  assert.equal(composeComment({ ...f, tips: "", camera: null }, 4, 10), "[low]");
});

test("oldingi izohdan bank jumlalari aniqlanadi (kamera jumlasi vaqtlari bilan ham)", () => {
  const cam = CAMERA[1].replace("{t}", "0:05, 0:09");
  const used = phrasesIn(`${PRAISE.a8[2]} Boshqa gap. ${cam}`);
  assert.ok(used.includes(PRAISE.a8[2]));
  assert.equal(used.length, 2);
  assert.equal(cameraTimes({ events: [{ t: 3 }] }), null, "bitta hodisa — eslatma yo'q");
  assert.equal(cameraTimes({ events: [{ t: 0 }, { t: 1.5 }, { t: 4 }] }), null, "boshidagi 2 soniya — tayyorlanish");
  assert.equal(cameraTimes({ events: [{ t: 0 }, { t: 4 }, { t: 9 }] }), "0:04, 0:09");
});
