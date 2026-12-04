-- Og'zaki vazifalar uchun tayyor izohlar: barcha o'qituvchilar uchun umumiy ro'yxat.
-- mode: all | recite (yodlash) | speak (erkin nutq). auto — avtomatik tavsiya qoidasi kaliti (ustoz/comments.tsx).
CREATE TABLE IF NOT EXISTS cls_comment_presets (
 id serial PRIMARY KEY,
 category text NOT NULL,
 body text NOT NULL,
 mode text NOT NULL DEFAULT 'all',
 auto text,
 position integer NOT NULL DEFAULT 0,
 created_by varchar REFERENCES users(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO cls_comment_presets(category, body, mode, auto, position)
SELECT * FROM (VALUES
 ('Ravonlik','Vazifani yaxshi yodlashga harakat qilgansiz, lekin gap orasida pauzalar ko‘p. Matnni ovoz chiqarib yana bir necha marta takrorlang.','recite','pauses',0),
 ('Ravonlik','Vazifani aytishda ravonlik yetishmayapti. Gaplarni to‘xtamasdan, bir maromda aytishni mashq qiling.','all','pauses',1),
 ('Ravonlik','Shoshilmang: har bir so‘zni aniq, o‘rtacha tezlikda ayting.','all',NULL,2),
 ('Ravonlik','Ovozingiz juda past va ishonchsiz chiqyapti. Dadilroq, baland ovozda gapiring.','all',NULL,3),
 ('Yodlash','Matnning asosiy qismini yodlagansiz, lekin ba’zi so‘zlar tushib qolgan. Matnga qarab yana bir bor solishtirib chiqing.','recite','missing_some',4),
 ('Yodlash','Matn hali to‘liq yodlanmagan: bir nechta gap tushib qolgan. Avval har bir gapni alohida yodlab, keyin birlashtiring.','recite','missing_many',5),
 ('Yodlash','Matnda yo‘q so‘zlar qo‘shilib ketgan. Asl matndagi so‘zlarni o‘zgartirmasdan ayting.','recite','extra',6),
 ('Yodlash','Gaplarning tartibi almashib ketgan. Matnni ketma-ketligi bilan takrorlang.','recite',NULL,7),
 ('Yodlash','Matnga qarab o‘qiganga o‘xshaysiz. Vazifa — yoddan aytish, qayta yodlab yuboring.','recite',NULL,8),
 ('Talaffuz','Vazifani aytishda ba’zi so‘zlarning harakatlarida xatolik bor. Zabar, zer va peshlarga e’tibor bering.','all','wrong',9),
 ('Talaffuz','«ع» harfi «ا» (alif)ga o‘xshab aytilmoqda. «ع»ni bo‘g‘izdan chiqarib talaffuz qiling.','all','ayn',10),
 ('Talaffuz','«ح» va «ه» harflari farqlanmayapti. «ح»ni bo‘g‘iz o‘rtasidan, kuchliroq ayting.','all','ha',11),
 ('Talaffuz','«ق» va «ك» harflarini farqlang: «ق» tilning eng orqa qismidan chiqadi.','all','qaf',12),
 ('Talaffuz','Qalin harflar (ص، ض، ط، ظ) yupqa aytilmoqda. Ularni og‘izni to‘ldirib, qalin talaffuz qiling.','all','heavy',13),
 ('Talaffuz','Tashdidli harflarni (masalan, أُمِّي) ikki barobar, bosim bilan ayting.','all',NULL,14),
 ('Talaffuz','Tanvin (ـٌ ـٍ ـً) va so‘z oxiridagi harakatlar tushib qolmoqda.','all',NULL,15),
 ('Talaffuz','Cho‘ziq unlilarni (ا، و، ي) yetarlicha cho‘zing, qisqa unlilarni esa cho‘zmang.','all',NULL,16),
 ('Talaffuz','«ال» qo‘shimchasidan keyingi quyosh harflarida «ل» aytilmaydi (masalan, الشَّمْسُ — ash-shamsu).','all',NULL,17),
 ('Erkin nutq','Fikringiz qisqa bo‘lib qolgan. Mavzu bo‘yicha kamida 4–5 ta gap tuzib gapiring.','speak','speak_short',18),
 ('Erkin nutq','Fikrlaringiz yaxshi, lekin darsdagi iboralardan ko‘proq foydalaning.','speak','speak_mid',19),
 ('Erkin nutq','Javob mavzudan biroz chetga chiqqan. Savolni diqqat bilan o‘qib, aynan shu haqda gapiring.','speak','speak_short',20),
 ('Erkin nutq','Gaplaringizni bog‘lovchilar (وَ، لٰكِنْ، لِأَنَّ، ثُمَّ) bilan bog‘lab, fikringizni kengaytiring.','speak',NULL,21),
 ('Erkin nutq','Fikringizga misol keltiring — shunda nutqingiz to‘liqroq bo‘ladi.','speak',NULL,22),
 ('Kamera va yozuv','Yozuv paytida kameradan tez-tez ko‘z olib qochgansiz. Keyingi safar kameraga qarab gapiring.','all','camera',23),
 ('Kamera va yozuv','Yozuv juda qisqa yoki ovoz yaxshi eshitilmayapti. Tinch joyda, telefonni yaqinroq tutib qayta yozing.','all','short_audio',24),
 ('Kamera va yozuv','Vazifa muddatidan kech topshirildi. Keyingi safar o‘z vaqtida yuboring.','all','late',25),
 ('Kamera va yozuv','Atrofda shovqin ko‘p, ovozingiz bosilib qolyapti. Tinchroq joyda yozing.','all',NULL,26),
 ('Maqtov','Barakalla! Matnni ravon va to‘g‘ri aytdingiz.','all','great',27),
 ('Maqtov','Juda yaxshi! Talaffuzingiz aniq, shu holatda davom eting.','all','great',28),
 ('Maqtov','Yaxshi natija! Ozgina mashq qilsangiz, a’lo bo‘ladi.','all','good',29),
 ('Maqtov','Harakatingiz uchun rahmat. Matnni yana bir bor takrorlab, qayta urinib ko‘ring — albatta uddalaysiz.','all','low',30),
 ('Maqtov','Oldingi vazifaga qaraganda ancha yaxshilanibsiz, barakalla!','all',NULL,31)
) AS v(category, body, mode, auto, position)
WHERE NOT EXISTS (SELECT 1 FROM cls_comment_presets);
