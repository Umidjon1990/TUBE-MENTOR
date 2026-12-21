# Zamonaviy Meet — sinov (beta)

Jonli dars xonasi (LiveKit asosida). **Mavjud sinfxonadan (TUBE-MENTOR) butunlay alohida**:
o'z servisi, o'z kalitlari; asosiy bazaga ulanmaydi va `main` tarmog'iga kiritilmagan.

## Imkoniyatlar
- O'quvchi havola orqali, ism yozib kiradi; mikrofon o'chiq holda.
- O'qituvchi: ekran ulashish (PDF uchun 1080p, matn tiniq rejimi), hammaning mikrofonini o'chirish,
  savol-javob (hammaga mikrofon + yozuv pauza), bitta o'quvchiga so'z berish, darsni yakunlash.
- Yozuv o'qituvchi kompyuterida (Chrome/Edge): ekran (bo'lmasa kamera) + barcha ovozlar, WebM.
  Brauzer yopilib qolsa ham yozilgan qism saqlanadi va keyingi kirishda yuklab olinadi.
- **Zoom zaxirasi:** har xonaga zaxira Zoom havolasi qo'shiladi. Sifat yomonlashsa, o'qituvchi bitta tugma bilan
  hammaga «Zoom'ga o'ting» oynasini chiqaradi. Ulanib bo'lmasa, kirish sahifasida ham Zoom tugmasi ko'rinadi.
- **Ulashish:** o'quvchi havolasini istalgan odamga yuborish mumkin (ism yozib kiradi). O'qituvchi havolasi tarqatilmaydi.
- Darsdan keyin har bir ishtirokchi 1–5 baho beradi; ulanish sifati (uzilish, ovoz yo'qolishi,
  kechikish, video qotishi) avtomatik yoziladi va /admin sahifasida ko'rinadi.

## Media server (Hetzner)
Ubuntu 24.04 serverda, domenlar server IP'siga yo'naltirilgach:
```
curl -fsSL https://raw.githubusercontent.com/Umidjon1990/tube-mentor/meet-beta/meet/deploy/install.sh | bash -s meet.zamonaviytalim.uz turn.zamonaviytalim.uz
```
Skript oxirida Railway uchun `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` chiqadi.

## Railway'da alohida servis
1. Yangi servis → GitHub `Umidjon1990/TUBE-MENTOR`, branch **`meet-beta`**, Root Directory **`/meet`**.
2. Variables:
   - `LIVEKIT_URL` (masalan `wss://xxxx.livekit.cloud` yoki o'z serveringiz)
   - `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`
   - `ADMIN_PASSWORD` — /admin sahifasi paroli
   - `DATABASE_URL` — ixtiyoriy, **alohida** Postgres (bo'lmasa baholar xotirada saqlanadi)
3. Domen yarating → `https://.../admin` ga kiring → xona oching → havolalarni ulashing.

## Lokal ishga tushirish
```
npm i
npm run build
LIVEKIT_URL=... LIVEKIT_API_KEY=... LIVEKIT_API_SECRET=... ADMIN_PASSWORD=... npm start
```
