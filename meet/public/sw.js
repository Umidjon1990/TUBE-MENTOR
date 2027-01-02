// U-Meet ilovasi uchun minimal xizmat ishchisi: o'rnatish imkonini beradi.
// Keshlamaydi — har doim eng yangi versiya ochiladi.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
