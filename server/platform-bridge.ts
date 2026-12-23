import type { Express, Request, Response, NextFunction } from 'express';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { pool } from './db';
import { storage } from './storage';
import { canSignIn, hashPassword, verifyPassword } from './auth';
import { grantWelcomeBonus } from './commerce';
import type { User } from '@shared/schema';

declare module 'express-session' {
  interface SessionData {
    platformLogin: { nonce: string; expires: number };
  }
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export function platformOrigin() {
  const value = process.env.PLATFORM_APP_URL;
  if (!value) return null;
  try { const url = new URL(value); if (url.protocol !== 'https:' && process.env.NODE_ENV !== 'test') return null; return url.origin; } catch { return null; }
}
export function platformKeyMatches(value: string | undefined) {
  const expected = process.env.PLATFORM_SERVICE_SECRET;
  return !!expected && expected.length >= 32 && !!value && value.length <= 256 && timingSafeEqual(Buffer.from(hash(value)), Buffer.from(hash(expected)));
}
function requireService(req: Request, res: Response, next: NextFunction) {
  if (!platformKeyMatches(req.get('x-platform-key'))) return res.status(403).json({ message: 'Xizmat ruxsati yo‘q' });
  next();
}
function publicUser(user: User) {
  return { id: user.id, fullName: user.fullName, username: user.username, email: user.email, phone: user.phone || null, isTest: !!user.isTest, isGuest: !!user.isGuest, role: user.role, coins: user.coins, onboardingCompleted: user.onboardingCompleted, learningLevel: user.learningLevel, dailyGoalMinutes: user.dailyGoalMinutes, timezone: user.timezone };
}
async function sessionFor(user: User) {
  if (!user.isActive || !canSignIn(user)) throw Object.assign(new Error('Tasdiqlangan faol hisob kerak'), { status: 403 });
  const bonus = await grantWelcomeBonus(user.id);
  const token = randomBytes(32).toString('base64url');
  // Kirish 90 kun saqlanadi va har kuni foydalanilganda yana 90 kunga uzayadi (attachPlatformIdentity).
  await pool.query('INSERT INTO platform_sessions(token_hash,user_id,auth_version,expires_at) VALUES($1,$2,$3,now()+interval \'90 days\')', [hash(token), user.id, user.sessionVersion]);
  return { token, user: publicUser({ ...user, coins: bonus.balance }) };
}
export async function finishPlatformLogin(user: User, nonce: string): Promise<string | null> {
  const origin = platformOrigin();
  if (!origin || !/^[A-Za-z0-9_-]{32,100}$/.test(nonce)) return null;
  const code = randomBytes(32).toString('base64url');
  await pool.query('INSERT INTO platform_auth_codes(code_hash,user_id,nonce,expires_at) VALUES($1,$2,$3,now()+interval \'60 seconds\')', [hash(code), user.id, nonce]);
  await pool.query('DELETE FROM platform_auth_codes WHERE expires_at < now()');
  return origin + '/api/platform/auth/callback?code=' + encodeURIComponent(code) + '&state=' + encodeURIComponent(nonce);
}

/** Ko'ruvchi shu guruhning faol o'qituvchisimi (yordamchi emas). */
async function viewerTeaches(userId: string, groupId: string) {
  const r = await pool.query("SELECT 1 FROM cls_group_staff gs JOIN cls_staff s ON s.user_id=gs.user_id AND s.active WHERE gs.group_id=$1 AND gs.user_id=$2 AND gs.role='teacher'", [groupId, userId]);
  return !!r.rowCount;
}
/** Authenticate server-to-server calls without sharing native session cookies or secrets. */
export async function attachPlatformIdentity(req: Request, res: Response, next: NextFunction) {
  const key = req.get('x-platform-key');
  if (!key && !req.get('x-platform-session')) return next();
  if (!platformKeyMatches(key)) return res.status(403).json({ message: 'Xizmat ruxsati yo‘q' });
  // BFF requests must not create a new native express-session row on every call.
  Object.defineProperty(req, 'sessionID', { value: undefined, writable: true, configurable: true });
  delete (req.session as any).userId;
  delete (req.session as any).userRole;
  const token = req.get('x-platform-session');
  if (!token) return next();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return res.status(401).json({ message: 'Hisobga qayta kiring' });
  try {
    const found = await pool.query('SELECT user_id,auth_version,expires_at,viewed_by,view_group FROM platform_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()', [hash(token)]);
    if (!found.rowCount) return res.status(401).json({ message: 'Hisobga qayta kiring' });
    const user = await storage.getUser(found.rows[0].user_id);
    if (!user || !user.isActive || !canSignIn(user) || user.sessionVersion !== found.rows[0].auth_version) return res.status(401).json({ message: 'Hisob holati o‘zgargan. Qayta kiring' });
    const viewedBy = found.rows[0].viewed_by as string | null;
    if (viewedBy) {
      // Admin «o'quvchi nomidan ko'rish» sessiyasi: faqat o'qish. Hech narsa yuborilmaydi, o'zgartirilmaydi.
      const admin = await storage.getUser(viewedBy);
      const vg = found.rows[0].view_group as string | null;
      const allowed = !!admin && admin.isActive && (admin.role === 'admin' || (!!vg && (await viewerTeaches(admin.id, vg))));
      if (!allowed) return res.status(401).json({ message: 'Ko‘rish rejimi tugagan. O‘z hisobingizga qayting' });
      const path = req.originalUrl.split('?')[0];
      // Yagona istisno: video darsdagi «Savol berish» — ustoz ko'rsatish uchun sinaydi; javob saqlanmaydi, o'quvchi limiti kamaymaydi.
      const demoAsk = req.method === 'POST' && /^\/api\/platform\/class\/groups\/[0-9a-f-]{36}\/lessons\/[0-9a-f-]{36}\/video\/ask$/.test(path);
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && path !== '/api/platform/auth/logout' && !demoAsk)
        return res.status(403).json({ message: 'Ko‘rish rejimi: bu yerda faqat kuzatish mumkin, hech narsa yuborilmaydi va o‘zgartirilmaydi', viewOnly: true });
      // O'qituvchi faqat o'z guruhidagi sinfxonani ko'radi.
      const other = /^\/api\/platform\/class\/groups\/([0-9a-f-]{36})/.exec(path);
      if (admin!.role !== 'admin' && other && other[1] !== vg) return res.status(403).json({ message: 'Ko‘rish rejimi faqat shu guruh uchun' });
      res.locals.viewAs = { by: admin.id, name: admin.fullName || admin.username };
    } else if (new Date(found.rows[0].expires_at).getTime() < Date.now() + 89 * 86400000) {
      // Sirpanuvchi muddat: kuniga ko'pi bilan bir marta yana 90 kunga uzaytiriladi.
      await pool.query("UPDATE platform_sessions SET expires_at=now()+interval '90 days' WHERE token_hash=$1 AND revoked_at IS NULL", [hash(token)]);
    }
    req.session.userId = user.id;
    req.session.userRole = user.role;
    req.session.authVersion = user.sessionVersion;
    res.locals.validatedUser = user;
    next();
  } catch (error) { next(error); }
}

export function registerPlatformBridge(app: Express) {
  app.get('/api/platform/auth/start/:provider', async (req, res, next) => {
    const provider = req.params.provider;
    const nonce = typeof req.query.nonce === 'string' ? req.query.nonce : '';
    if (!platformOrigin() || !process.env.PLATFORM_SERVICE_SECRET || !['google','telegram'].includes(String(provider)) || !/^[A-Za-z0-9_-]{32,100}$/.test(nonce)) return res.status(400).json({ message: 'Kirish so‘rovi noto‘g‘ri' });
    // OAuth must begin on the host used by the existing callback, so its native session cookie survives.
    if (process.env.APP_URL) {
      const canonical = new URL(process.env.APP_URL);
      if (canonical.host !== req.get('host')) return res.redirect(canonical.origin + '/api/platform/auth/start/' + provider + '?nonce=' + encodeURIComponent(nonce));
    }
    req.session.platformLogin = { nonce, expires: Date.now() + 600000 };
    req.session.save(error => error ? next(error) : res.redirect('/api/auth/' + provider));
  });
  app.post('/api/platform/auth/exchange', requireService, async (req, res, next) => {
    try {
      const { code, nonce } = req.body || {};
      if (typeof code !== 'string' || typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code) || !/^[A-Za-z0-9_-]{32,100}$/.test(nonce)) return res.status(400).json({ message: 'Kirish kodi noto‘g‘ri' });
      const found = await pool.query('DELETE FROM platform_auth_codes WHERE code_hash=$1 AND nonce=$2 AND expires_at>now() RETURNING user_id', [hash(code), nonce]);
      if (!found.rowCount) return res.status(401).json({ message: 'Kirish kodi ishlatilgan yoki eskirgan' });
      const user = await storage.getUser(found.rows[0].user_id);
      if (!user) return res.status(401).json({ message: 'Hisob topilmadi' });
      res.json(await sessionFor(user));
    } catch (error) { next(error); }
  });
  app.post('/api/platform/auth/password', requireService, async (req, res, next) => {
    try {
      const { username, password } = req.body || {};
      if (typeof username !== 'string' || typeof password !== 'string' || username.length > 254 || password.length > 128) return res.status(400).json({ message: 'Login ma’lumotlarini tekshiring' });
      const user = await storage.getUserByUsername(username.trim());
      if (!user || !verifyPassword(password, user.passwordHash)) return res.status(401).json({ message: 'Login yoki parol noto‘g‘ri' });
      res.json(await sessionFor(user));
    } catch (error) { next(error); }
  });
  app.get('/api/platform/me', requireService, async (_req, res) => {
    res.json({ user: res.locals.validatedUser ? { ...publicUser(res.locals.validatedUser), ...(res.locals.viewAs ? { viewAs: res.locals.viewAs } : {}) } : null });
  });
  // ── Telefon raqam + ism-familiya + kirish kodi ──
  // Kod — o'quvchi o'zi o'ylab topgan istalgan belgilar (4–64), scrypt bilan saqlanadi. SMS yo'q (xarajatsiz).
  // 5 marta noto'g'ri kiritilsa raqam 15 daqiqaga bloklanadi. Bunday hisobga xush kelibsiz bonusi berilmaydi
  // (soxta hisoblar ochib coin yig'ilmasin) — Google/Telegram ulansa beriladi.
  const normPhone = (raw: unknown) => {
    const d = String(raw || '').replace(/\D/g, '');
    const local = d.length === 12 && d.startsWith('998') ? d.slice(3) : d.length === 9 ? d : '';
    return /^[1-9]\d{8}$/.test(local) ? '+998' + local : null;
  };
  const passcodeOk = (v: unknown) => typeof v === 'string' && v.length >= 4 && v.length <= 64;
  app.post('/api/platform/auth/phone/register', requireService, async (req, res, next) => {
    try {
      const phone = normPhone(req.body?.phone);
      const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.replace(/\s+/g, ' ').trim() : '';
      if (!phone) return res.status(400).json({ message: 'Telefon raqamni to‘liq yozing, masalan +998 90 123 45 67' });
      if (fullName.length < 3 || fullName.length > 80) return res.status(400).json({ message: 'Ism-familiyani to‘liq yozing' });
      if (!passcodeOk(req.body?.passcode)) return res.status(400).json({ message: 'Kirish kodi kamida 4 ta belgidan iborat bo‘lsin' });
      if (process.env.ALLOW_SIGNUP === 'false') return res.status(403).json({ message: 'Ro‘yxatdan o‘tish vaqtincha yopiq' });
      const exists = await pool.query('SELECT 1 FROM users WHERE phone=$1', [phone]);
      if (exists.rowCount) return res.status(409).json({ message: 'Bu raqam bilan hisob ochilgan. «Kirish» bo‘limida kirish kodingizni yozing.' });
      const created = await pool.query(
        'INSERT INTO users(full_name,username,phone,email_verified,password_hash,role) VALUES($1,$2,$3,false,$4,$5) ON CONFLICT DO NOTHING RETURNING id',
        [fullName, 'phone_' + phone.slice(1), phone, hashPassword(req.body.passcode), 'student'],
      );
      if (!created.rowCount) return res.status(409).json({ message: 'Bu raqam bilan hisob ochilgan. «Kirish» bo‘limida kirish kodingizni yozing.' });
      const user = await storage.getUser(created.rows[0].id);
      res.json(await sessionFor(user!));
    } catch (error) { next(error); }
  });
  app.post('/api/platform/auth/phone/login', requireService, async (req, res, next) => {
    try {
      const phone = normPhone(req.body?.phone);
      if (!phone || !passcodeOk(req.body?.passcode)) return res.status(400).json({ message: 'Telefon raqam va kirish kodini tekshiring' });
      const lock = await pool.query('SELECT failures,locked_until FROM phone_login_attempts WHERE phone=$1', [phone]);
      const until = lock.rows[0]?.locked_until ? new Date(lock.rows[0].locked_until).getTime() : 0;
      if (until > Date.now()) {
        res.set('Retry-After', String(Math.ceil((until - Date.now()) / 1000)));
        return res.status(429).json({ message: 'Ko‘p marta noto‘g‘ri kiritildi. 15 daqiqadan keyin qayta urinib ko‘ring.' });
      }
      const row = await pool.query('SELECT id,password_hash FROM users WHERE phone=$1', [phone]);
      if (!row.rowCount || !verifyPassword(req.body.passcode, row.rows[0].password_hash)) {
        await pool.query(
          `INSERT INTO phone_login_attempts(phone,failures) VALUES($1,1) ON CONFLICT(phone) DO UPDATE SET
             failures = CASE WHEN phone_login_attempts.locked_until IS NOT NULL AND phone_login_attempts.locked_until < now() THEN 1 ELSE phone_login_attempts.failures + 1 END,
             locked_until = CASE WHEN (CASE WHEN phone_login_attempts.locked_until IS NOT NULL AND phone_login_attempts.locked_until < now() THEN 1 ELSE phone_login_attempts.failures + 1 END) >= 5 THEN now() + interval '15 minutes' ELSE NULL END`,
          [phone],
        );
        return res.status(401).json({ message: 'Telefon raqam yoki kirish kodi noto‘g‘ri' });
      }
      await pool.query('DELETE FROM phone_login_attempts WHERE phone=$1', [phone]);
      const user = await storage.getUser(row.rows[0].id);
      if (!user?.isActive) return res.status(403).json({ message: 'Hisob bloklangan' });
      await pool.query('UPDATE users SET last_login_at=now() WHERE id=$1', [user.id]);
      res.json(await sessionFor(user));
    } catch (error) { next(error); }
  });
  // O'quvchi o'z kirish kodini almashtiradi (joriy kod bilan).
  app.post('/api/platform/auth/phone/change', requireService, async (req, res, next) => {
    try {
      const user = res.locals.validatedUser as User | undefined;
      if (!user?.phone) return res.status(401).json({ message: 'Hisobga qayta kiring' });
      if (!passcodeOk(req.body?.next)) return res.status(400).json({ message: 'Yangi kod kamida 4 ta belgidan iborat bo‘lsin' });
      if (!verifyPassword(String(req.body?.current || ''), user.passwordHash)) return res.status(400).json({ message: 'Joriy kirish kodi noto‘g‘ri' });
      await pool.query('UPDATE users SET password_hash=$1,updated_at=now() WHERE id=$2', [hashPassword(req.body.next), user.id]);
      res.json({ success: true });
    } catch (error) { next(error); }
  });
  // ── Telefon + Telegram kodi (mobil ilova va sayt) ──
  // 1) Qurilma so'rov ochadi (start): nonce faqat shu qurilmada turadi va botga havola bo'lib ketadi.
  // 2) O'quvchi botda o'z kontaktini yuboradi (confirm — sayt serveridagi bot chaqiradi): raqam Telegram tomonidan tasdiqlangan.
  //    Hisob topilsa, 6 xonali bir martalik kod Telegram'ga yuboriladi (5 daqiqa).
  // 3) Kod shu qurilmada kiritiladi yoki botdagi «Ilovaga qaytish» tugmasi bilan ochiladi (exchange) → 90 kunlik sessiya.
  // Kod faqat nonce egasi bo'lgan qurilmada ishlaydi; begona havolani tasdiqlagan odam o'z kodini boshqa qurilmaga bermaydi.
  const NONCE = /^[A-Za-z0-9_-]{32}$/;
  app.post('/api/platform/auth/tg/start', requireService, async (req, res, next) => {
    try {
      const phone = normPhone(req.body?.phone);
      if (!phone) return res.status(400).json({ message: 'Telefon raqamni to‘liq yozing, masalan +998 90 123 45 67' });
      await pool.query("DELETE FROM tg_login_requests WHERE expires_at < now() - interval '1 day'");
      const recent = await pool.query("SELECT count(*)::int AS n FROM tg_login_requests WHERE phone=$1 AND created_at > now() - interval '15 minutes'", [phone]);
      if (recent.rows[0].n >= 5) {
        res.set('Retry-After', '900');
        return res.status(429).json({ message: 'Ko‘p urinish bo‘ldi. 15 daqiqadan keyin qayta urinib ko‘ring.' });
      }
      const nonce = randomBytes(24).toString('base64url');
      await pool.query("INSERT INTO tg_login_requests(nonce_hash,phone,expires_at) VALUES($1,$2,now()+interval '10 minutes')", [hash(nonce), phone]);
      res.json({ nonce, phone });
    } catch (error) { next(error); }
  });
  app.post('/api/platform/auth/tg/confirm', requireService, async (req, res, next) => {
    try {
      const nonce = String(req.body?.nonce || '');
      const telegramId = String(req.body?.telegramId || '');
      const phone = normPhone(req.body?.phone);
      if (!NONCE.test(nonce) || !/^\d{3,20}$/.test(telegramId)) return res.status(400).json({ reason: 'bad', message: 'So‘rov noto‘g‘ri' });
      const row = (await pool.query('SELECT phone,status FROM tg_login_requests WHERE nonce_hash=$1 AND expires_at>now()', [hash(nonce)])).rows[0];
      if (!row) return res.status(410).json({ reason: 'expired', message: 'So‘rov eskirgan. Ilovada qaytadan «Kod olish»ni bosing.' });
      if (!phone || phone !== row.phone) return res.status(409).json({ reason: 'phone_mismatch', message: 'Ilovaga yozilgan raqam Telegram raqamingizga mos emas.' });
      let found = await pool.query('SELECT id FROM users WHERE phone=$1', [phone]);
      if (!found.rowCount) found = await pool.query('SELECT id FROM users WHERE telegram_id=$1', [telegramId]);
      const user = found.rowCount ? await storage.getUser(found.rows[0].id) : undefined;
      if (!user || !user.isActive || user.isGuest || !canSignIn(user)) {
        await pool.query("UPDATE tg_login_requests SET status='unknown',telegram_id=$2 WHERE nonce_hash=$1", [hash(nonce), telegramId]);
        return res.status(404).json({ reason: 'not_found', message: 'Bu raqam bilan hisob topilmadi.' });
      }
      // Telegram orqali kirgan, lekin raqami yozilmagan hisobga tasdiqlangan raqam va Telegram ID bog'lanadi.
      if (!user.phone) await pool.query('UPDATE users SET phone=$2,updated_at=now() WHERE id=$1 AND phone IS NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.phone=$2)', [user.id, phone]);
      if (!user.telegramId) await pool.query('UPDATE users SET telegram_id=$2 WHERE id=$1 AND telegram_id IS NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.telegram_id=$2)', [user.id, telegramId]);
      const code = String(randomInt(0, 1000000)).padStart(6, '0');
      await pool.query(
        "UPDATE tg_login_requests SET status='approved',user_id=$2,code_hash=$3,attempts=0,telegram_id=$4,expires_at=now()+interval '5 minutes' WHERE nonce_hash=$1",
        [hash(nonce), user.id, hash(nonce + ':' + code), telegramId],
      );
      res.json({ code, fullName: user.fullName });
    } catch (error) { next(error); }
  });
  app.post('/api/platform/auth/tg/exchange', requireService, async (req, res, next) => {
    try {
      const nonce = String(req.body?.nonce || '');
      const code = String(req.body?.code || '').replace(/\D/g, '');
      if (!NONCE.test(nonce) || !/^\d{6}$/.test(code)) return res.status(400).json({ message: 'Kodni tekshiring: 6 ta raqam' });
      const row = (await pool.query("SELECT user_id,code_hash,attempts,phone FROM tg_login_requests WHERE nonce_hash=$1 AND expires_at>now()", [hash(nonce)])).rows[0];
      if (!row || !row.code_hash) return res.status(410).json({ message: 'Kod eskirgan yoki hali tasdiqlanmagan. Telegram’dagi botda kontaktingizni yuboring.' });
      if (hash(nonce + ':' + code) !== row.code_hash) {
        if (row.attempts + 1 >= 5) await pool.query('DELETE FROM tg_login_requests WHERE nonce_hash=$1', [hash(nonce)]);
        else await pool.query('UPDATE tg_login_requests SET attempts=attempts+1 WHERE nonce_hash=$1', [hash(nonce)]);
        return res.status(401).json({ message: row.attempts + 1 >= 5 ? 'Ko‘p marta noto‘g‘ri. Qaytadan kod oling.' : 'Kod noto‘g‘ri' });
      }
      await pool.query('DELETE FROM tg_login_requests WHERE nonce_hash=$1', [hash(nonce)]);
      const user = await storage.getUser(row.user_id);
      if (!user?.isActive) return res.status(403).json({ message: 'Hisob bloklangan' });
      await pool.query('UPDATE users SET last_login_at=now() WHERE id=$1', [user.id]);
      await pool.query('DELETE FROM phone_login_attempts WHERE phone=$1', [row.phone]);
      res.json(await sessionFor(user));
    } catch (error) { next(error); }
  });
  // ── O'quvchi o'z hisobini o'chiradi (App Store / Play Market talabi) ──
  // Shaxsiy ma'lumotlar (ism, telefon, email, Google/Telegram bog'lanishi, kod) o'chiriladi, hisob o'chiq bo'ladi,
  // barcha sessiyalar yopiladi. Natijalar ismsiz qoladi. O'qituvchi va admin hisoblari admin orqali o'chiriladi.
  app.post('/api/platform/me/delete', requireService, async (req, res, next) => {
    try {
      const user = res.locals.validatedUser as User | undefined;
      if (!user || res.locals.viewAs) return res.status(401).json({ message: 'Hisobga qayta kiring' });
      if (user.role !== 'student' || user.isTest) return res.status(403).json({ message: 'O‘qituvchi va admin hisoblari admin orqali o‘chiriladi' });
      if (String(req.body?.confirm || '').trim().toUpperCase() !== 'O‘CHIRISH') return res.status(400).json({ message: 'Tasdiqlash so‘zini yozing' });
      await pool.query(
        `UPDATE users SET full_name='O‘chirilgan hisob', username='deleted_'||id, email=NULL, google_id=NULL, telegram_id=NULL, phone=NULL,
           password_hash=$2, is_active=false, session_version=session_version+1, updated_at=now() WHERE id=$1`,
        [user.id, hashPassword(randomBytes(32).toString('hex'))],
      );
      await pool.query('UPDATE platform_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [user.id]);
      await pool.query('DELETE FROM tg_login_requests WHERE user_id=$1', [user.id]);
      res.json({ success: true });
    } catch (error) { next(error); }
  });
  // Admin: o'quvchining kirish kodini tiklash — yangi vaqtinchalik kod qaytadi (admin o'quvchiga aytadi).
  app.post('/api/platform/admin/users/:id/reset-passcode', requireService, async (req, res, next) => {
    try {
      const actor = res.locals.validatedUser as User | undefined;
      if (!actor || actor.role !== 'admin' || actor.isTest) return res.status(403).json({ message: 'Faqat admin uchun' });
      const target = await storage.getUser(String(req.params.id));
      if (!target?.phone) return res.status(404).json({ message: 'Telefon raqamli hisob topilmadi' });
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const code = Array.from(randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
      await pool.query('UPDATE users SET password_hash=$1,session_version=session_version+1,updated_at=now() WHERE id=$2', [hashPassword(code), target.id]);
      await pool.query('DELETE FROM phone_login_attempts WHERE phone=$1', [target.phone]);
      res.json({ passcode: code, phone: target.phone, fullName: target.fullName });
    } catch (error) { next(error); }
  });
  // ── Telegram botdagi «Saytda ochish»: 24 soatlik shaxsiy havola → sessiya (Telegram ichki brauzerida ham kirilgan bo'ladi) ──
  app.post('/api/platform/auth/link', requireService, async (req, res, next) => {
    try {
      const { useSiteLink } = await import('./class-bot');
      const found = await useSiteLink(typeof req.body?.token === 'string' ? req.body.token : '');
      if (!found) return res.status(410).json({ message: 'Havola eskirgan. Botdan qayta oching.' });
      const user = await storage.getUser(found.userId);
      if (!user) return res.status(410).json({ message: 'Havola eskirgan' });
      res.json({ ...(await sessionFor(user)), path: found.path });
    } catch (error) { next(error); }
  });
  // ── Sinov havolasi mehmoni: ro'yxatsiz, telefon va parolsiz hisob (faqat shu qurilmadagi sessiya) ──
  // Sayt har IP uchun cheklaydi; bu yerda umumiy sutkalik chegara (havola botlar orqali tarqab ketsa ham baza to'lib ketmasin).
  app.post('/api/platform/auth/guest', requireService, async (req, res, next) => {
    try {
      const day = Number((await pool.query("SELECT count(*)::int AS n FROM users WHERE is_guest AND created_at > now() - interval '1 day'")).rows[0].n);
      if (day >= Number(process.env.GUEST_DAILY_LIMIT || 5000)) return res.status(429).json({ message: 'Hozir juda ko‘p kirish bo‘lyapti. Birozdan keyin urinib ko‘ring.' });
      const name = typeof req.body?.name === 'string' ? req.body.name.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
      const created = await pool.query(
        "INSERT INTO users(full_name,username,email_verified,password_hash,role,is_guest) VALUES($1,$2,false,$3,'student',true) RETURNING id",
        [name.length >= 2 ? name : 'Mehmon', 'guest_' + randomBytes(12).toString('hex'), hashPassword(randomBytes(32).toString('hex'))],
      );
      const user = await storage.getUser(created.rows[0].id);
      res.json(await sessionFor(user!));
    } catch (error) { next(error); }
  });
  // Mehmon qo'shilishga qaror qildi: shu hisobning o'zi telefon + kirish kodi bilan oddiy hisobga aylanadi (sessiya saqlanadi).
  app.post('/api/platform/auth/guest/upgrade', requireService, async (req, res, next) => {
    try {
      const user = res.locals.validatedUser as User | undefined;
      if (!user?.isGuest) return res.status(400).json({ message: 'Hisobingiz allaqachon ro‘yxatdan o‘tgan' });
      const phone = normPhone(req.body?.phone);
      const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.replace(/\s+/g, ' ').trim() : '';
      if (!phone) return res.status(400).json({ message: 'Telefon raqamni to‘liq yozing, masalan +998 90 123 45 67' });
      if (fullName.length < 3 || fullName.length > 80) return res.status(400).json({ message: 'Ism-familiyani to‘liq yozing' });
      if (!passcodeOk(req.body?.passcode)) return res.status(400).json({ message: 'Kirish kodi kamida 4 ta belgidan iborat bo‘lsin' });
      const taken = await pool.query('SELECT 1 FROM users WHERE phone=$1', [phone]);
      if (taken.rowCount) return res.status(409).json({ message: 'Bu raqam bilan hisob bor. «Kirish» orqali shu raqam va kodingiz bilan kiring.', code: 'phone_taken' });
      const r = await pool.query(
        "UPDATE users SET full_name=$2, username=$3, phone=$4, password_hash=$5, is_guest=false, updated_at=now() WHERE id=$1 AND is_guest RETURNING id",
        [user.id, fullName, 'phone_' + phone.slice(1), phone, hashPassword(req.body.passcode)],
      ).catch((e: any) => (e?.code === '23505' ? null : Promise.reject(e)));
      if (!r?.rowCount) return res.status(409).json({ message: 'Bu raqam bilan hisob bor. «Kirish» orqali kiring.', code: 'phone_taken' });
      const fresh = await storage.getUser(user.id);
      res.json({ user: publicUser(fresh!) });
    } catch (error) { next(error); }
  });
  // ── Admin uchun "O'quvchi rejimi": adminga bog'langan alohida sinov o'quvchi hisobi ──
  app.post('/api/platform/auth/student-mode', requireService, async (req, res, next) => {
    try {
      const actor = res.locals.validatedUser as User | undefined;
      if (!actor || actor.role !== 'admin' || actor.isTest) return res.status(403).json({ message: 'Faqat admin uchun' });
      // «O'qituvchi rejimi»: alohida sinov o'qituvchi hisobi — barcha o'qituvchilar guruhlariga a'zo (Bepul tarif).
      if (req.body?.as === 'teacher') {
        const username = 'tteach_' + actor.id.replace(/-/g, '').slice(0, 24);
        let t = await pool.query('SELECT id FROM users WHERE username=$1', [username]);
        if (!t.rowCount) {
          t = await pool.query(
            "INSERT INTO users(full_name,username,email_verified,password_hash,role,is_test) VALUES($1,$2,false,$3,'student',true) ON CONFLICT DO NOTHING RETURNING id",
            ['Sinov o‘qituvchi', username, hashPassword(randomBytes(32).toString('hex'))],
          );
          if (!t.rowCount) t = await pool.query('SELECT id FROM users WHERE username=$1', [username]);
        }
        const teacher = await storage.getUser(t.rows[0].id);
        if (!teacher) return res.status(500).json({ message: 'Sinov o‘qituvchi hisobini ochib bo‘lmadi' });
        await pool.query(
          "INSERT INTO cls_members(group_id,user_id,status,display_name) SELECT g.id,$1,'active','Sinov o‘qituvchi' FROM cls_groups g WHERE g.audience='teachers' AND NOT g.archived ON CONFLICT (group_id,user_id) DO UPDATE SET status='active'",
          [teacher.id],
        );
        return res.json(await sessionFor(teacher));
      }
      let row = await pool.query('SELECT id FROM users WHERE test_owner_id=$1', [actor.id]);
      if (!row.rowCount) {
        row = await pool.query(
          "INSERT INTO users(full_name,username,email_verified,password_hash,role,is_test,test_owner_id) VALUES($1,$2,false,$3,'student',true,$4) ON CONFLICT DO NOTHING RETURNING id",
          ['Sinov o‘quvchi', 'test_' + actor.id.replace(/-/g, '').slice(0, 24), hashPassword(randomBytes(32).toString('hex')), actor.id],
        );
        if (!row.rowCount) row = await pool.query('SELECT id FROM users WHERE test_owner_id=$1', [actor.id]);
      }
      const student = await storage.getUser(row.rows[0].id);
      if (!student) return res.status(500).json({ message: 'Sinov hisobini ochib bo‘lmadi' });
      // Har bir adminning sinov o'quvchisi tayyor sinov guruhlariga (masalan, "A1 sinov guruhi") avtomatik qo'shiladi.
      await pool.query(
        "INSERT INTO cls_members(group_id,user_id,status,display_name) SELECT g.id,$1,'active','Sinov o‘quvchi' FROM cls_groups g WHERE g.source_key IS NOT NULL AND NOT g.archived ON CONFLICT (group_id,user_id) DO UPDATE SET status='active'",
        [student.id],
      );
      res.json(await sessionFor(student));
    } catch (error) { next(error); }
  });
  // Admin: tanlangan o'quvchi nomidan uning sinfxonasini ko'rish (2 soatlik, faqat o'qish sessiyasi; jurnalga yoziladi).
  app.post('/api/platform/auth/view-as', requireService, async (req, res, next) => {
    try {
      const actor = res.locals.validatedUser as User | undefined;
      const userId = typeof req.body?.userId === 'string' ? req.body.userId : '';
      const groupId = typeof req.body?.groupId === 'string' && /^[0-9a-f-]{36}$/.test(req.body.groupId) ? req.body.groupId : null;
      if (!actor || actor.isTest || res.locals.viewAs) return res.status(403).json({ message: 'Faqat admin va o‘qituvchi uchun' });
      if (actor.role !== 'admin') {
        // O'qituvchi: faqat o'zi o'qitadigan guruhdagi o'quvchini.
        if (!groupId || !(await viewerTeaches(actor.id, groupId))) return res.status(403).json({ message: 'Faqat o‘z guruhingiz o‘quvchilarini ko‘ra olasiz' });
        const member = await pool.query('SELECT 1 FROM cls_members WHERE group_id=$1 AND user_id=$2', [groupId, userId]);
        if (!member.rowCount) return res.status(404).json({ message: 'Bu o‘quvchi guruhingizda yo‘q' });
      }
      if (!/^[A-Za-z0-9-]{8,64}$/.test(userId) || userId === actor.id) return res.status(400).json({ message: 'O‘quvchi tanlanmagan' });
      const target = await storage.getUser(userId);
      if (!target || !target.isActive) return res.status(404).json({ message: 'O‘quvchi topilmadi yoki hisobi bloklangan' });
      if (target.role === 'admin') return res.status(403).json({ message: 'Admin hisobini bu usulda ochib bo‘lmaydi' });
      if (actor.role !== 'admin' && (await pool.query('SELECT 1 FROM cls_staff WHERE user_id=$1 AND active', [target.id])).rowCount)
        return res.status(403).json({ message: 'O‘qituvchi hisobini bu usulda ochib bo‘lmaydi' });
      const token = randomBytes(32).toString('base64url');
      await pool.query("INSERT INTO platform_sessions(token_hash,user_id,auth_version,expires_at,viewed_by,view_group) VALUES($1,$2,$3,now()+interval '2 hours',$4,$5)", [hash(token), target.id, target.sessionVersion, actor.id, groupId]);
      await pool.query('INSERT INTO platform_view_log(admin_id,user_id,group_id) VALUES($1,$2,$3)', [actor.id, target.id, groupId]);
      res.json({ token, user: { ...publicUser(target), viewAs: { by: actor.id, name: actor.fullName || actor.username } } });
    } catch (error) { next(error); }
  });
  app.post('/api/platform/auth/logout', requireService, async (req, res, next) => {
    try {
      const token = req.get('x-platform-session');
      if (token) await pool.query('UPDATE platform_sessions SET revoked_at=now() WHERE token_hash=$1', [hash(token)]);
      res.json({ success: true });
    } catch (error) { next(error); }
  });
}
