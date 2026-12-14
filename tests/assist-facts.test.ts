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

const { refineIntent } = await import("../server/classroom-assist-facts");
const cl = (intent: any, screenshot_text: string | null = null) => ({ intent, lesson_number: null, screenshot_text, emotional: false, summary: "s" });

test("yordamchi: faqat rahmat — oldingi skrinshot kamera haqida bo'lsa ham javob kerak emas", () => {
  // Robiyaxon: «Hammasi un sizga raxmat ustoz» → kamera ruxsati yo'riqnomasi yuborilgan edi.
  assert.equal(refineIntent(cl("kamera", "Kameradan koʻz olib qochdingiz"), "Hammasi un sizga raxmat ustoz").intent, "rahmat");
  assert.equal(refineIntent(cl("holat"), "Рахмат, Аллох рози булсин").intent, "rahmat");
  // Rahmat + muammo — rahmat emas.
  assert.equal(refineIntent(cl("holat"), "Rahmat, lekin tinglash ochilmayapti").intent, "holat");
});

test("yordamchi: sababli qoldirish so'rovi «rahmat» deb o'tkazib yuborilmaydi", () => {
  const a = refineIntent(cl("rahmat"), "Assalamu alaykum ustoz farzandimni mazzasi yoqligi uchun balnitsada yotibmiz. darslaga shu sababdan kira olmayapman, meni sababli qilib qoying ustoz");
  assert.equal(a.intent, "boshqa");
  assert.ok(a.summary.startsWith("SABABLI"));
  assert.equal(refineIntent(cl("rahmat"), "Assalomu alaykum ustoz uzr bugun darsga kira olmayman sababli \nOldindan uzr \nRahmat").intent, "boshqa");
});

test("yordamchi: «ovozli topshirsam bo'ladimi» — yuborish xatosi emas, ustozga savol", () => {
  assert.equal(refineIntent(cl("yuborish"), "Видео дарс топширмасам бошка машклар очилмас экан \nОзимни курсатмасдан овозли килиб топширсам болаверадими").intent, "taklif");
});

test("yordamchi: ekranda to'lov qulfi — video emas, to'lov", () => {
  const shot = "To‘lov qilinmagani uchun darslar yopildi. «Kurs to‘lov» bo‘limida to‘lov qilib chekni yuboring";
  assert.equal(refineIntent(cl("video", shot), "Дарс очилмаяпти").intent, "tolov");
});

test("yordamchi: «tinglash ochilmayapti» — video emas, zanjir holati", () => {
  assert.equal(refineIntent(cl("video", "Tinglab tushunish ochilmayapti."), "Telefonimdan kiryapman \nTinglash qismi ochilmayapti.").intent, "holat");
  // Haqiqiy video muammosi o'zgarmaydi.
  assert.equal(refineIntent(cl("video"), "Video dars qotib qolyapti").intent, "video");
});
