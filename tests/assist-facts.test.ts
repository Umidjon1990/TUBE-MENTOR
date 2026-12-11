import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ||= "postgres://x@localhost/x";
const { assistEligible, checkReply, factsText } = await import("../server/classroom-assist-facts");

const f: any = {
  intent: "holat",
  lines: ["2-dars: hozir navbatda «Savol-javob 1: أَيْنَ تَسْكُنُ؟» — u OCHIQ, bajarishingiz mumkin. Muddati 07.12 21:59 da o'tgan, lekin topshiriq yopilmaydi.", "4-dars: Avval video darsni kamida 90% ko'ring (hozir 0%)."],
  lessons: new Set([2, 4]), must: ["Savol-javob 1"], closed: new Set([4]), escalate: null,
};
const ft = factsText(f, false);

test("yordamchi: faktlarga zid javob rad etiladi", () => {
  const bad = checkReply("2-dars: asosiy topshiriqlar yopiq (muddat o‘tgan). 3-dars ham yopiq. Siz 45% ko'rgansiz.", f, ft);
  assert.ok(bad.some((b) => b.includes("2-dars yopiq")));
  assert.ok(bad.some((b) => b.includes("yo'q dars: 3")));
  assert.ok(bad.some((b) => b.includes("45%")));
  assert.ok(bad.some((b) => b.includes("Savol-javob 1")));
});

test("yordamchi: faktlarga mos javob o'tadi", () => {
  const ok = "2-darsda hozir «Savol-javob 1» videosini yuboring — u ochiq. Muddati 07.12 21:59 da o'tgan, lekin topshiriq yopilmaydi. 4-dars uchun avval video darsni kamida 90% ko'ring (hozir 0%), shundan keyin topshiriqlar ochiladi.";
  assert.deepEqual(checkReply(ok, f, ft), []);
});

test("yordamchi: guruh chatidagi (o'quvchilar suhbati) savolga javob bermaydi", () => {
  // Nigora guruh chatida yozgan: «Darsdayam yordam deb robot chiqyaptimi nimaga» — AI aralashmasligi kerak.
  assert.equal(assistEligible({ recipient_id: null }, false, false), false);
  assert.equal(assistEligible({ recipient_id: undefined }, true, false), false);
  // O'quvchidan o'quvchiga shaxsiy xabar ham — yo'q.
  assert.equal(assistEligible({ recipient_id: "u2" }, false, false), false);
  // Ustozning o'z xabari va AI xabari — yo'q.
  assert.equal(assistEligible({ recipient_id: "u2" }, true, true), false);
  assert.equal(assistEligible({ recipient_id: "t1", ai: true }, true, false), false);
  // O'quvchi ustozga shaxsiy yozgan — ha.
  assert.equal(assistEligible({ recipient_id: "t1" }, true, false), true);
});
