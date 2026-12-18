import test from "node:test";
import assert from "node:assert/strict";
// Faqat sof funksiya sinaladi: baza ulanmaydi (pool so'rov bo'lmaguncha ulanmaydi).
process.env.DATABASE_URL ||= "postgres://test@127.0.0.1:1/test";
const { fridayDue } = await import("../server/classroom-flow");

// Juma darsi vazifalari keyingi dushanba 23:00 (Toshkent) gacha; boshqa kunlar — qoida yo'q.
test("juma darsi: muddat dushanba 23:00 (Toshkent)", () => {
  assert.equal(new Date(fridayDue("2026-12-18T19:00:00+05:00")!).toISOString(), "2026-12-21T18:00:00.000Z");
  assert.equal(new Date(fridayDue("2026-12-18T20:30:00+05:00")!).toISOString(), "2026-12-21T18:00:00.000Z");
  // Juma 00:30 Toshkent = payshanba UTC bo'yicha — baribir juma.
  assert.equal(new Date(fridayDue("2026-12-17T19:30:00Z")!).toISOString(), "2026-12-21T18:00:00.000Z");
  // Qoida 18-dekabrdan: oldingi juma darslari (11-dekabr) o'zgarmaydi.
  assert.equal(fridayDue("2026-12-11T19:00:00+05:00"), null);
  // Oy oxiridan o'tish.
  assert.equal(new Date(fridayDue("2027-01-29T19:00:00+05:00")!).toISOString(), "2027-02-01T18:00:00.000Z");
});
test("dushanba va chorshanba darslariga qoida qo'llanmaydi", () => {
  assert.equal(fridayDue("2026-12-21T19:00:00+05:00"), null);
  assert.equal(fridayDue("2026-12-23T19:00:00+05:00"), null);
  // Payshanba 23:30 Toshkent (UTC bo'yicha ham payshanba) — juma emas.
  assert.equal(fridayDue("2026-12-17T23:30:00+05:00"), null);
});
