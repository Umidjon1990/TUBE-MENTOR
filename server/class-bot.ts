// Telegram bot — o'qituvchi va admin uchun sinfxona boshqaruvi.
//
// • Pastki menyu: «💳 To'lovlar», «🆕 Arizalar» (faqat bot admini), «🎤 Og'zaki vazifalar» (o'qituvchi), «ℹ️ Yordam».
// • Kartochka: chek / ariza / og'zaki vazifa fayli bilan, ostida qaror tugmalari. Qaror qilingach (botda yoki saytda)
//   kartochkaning har bir nusxasi «✅ Tasdiqlandi — kim» deb yangilanadi va tugmalari olinadi — ikki marta bosilmaydi.
// • «Rad etish», «Qaytarish», «Boshqa baho» — bot so'rov yuboradi, unga «Reply» qilingan javob ishlanadi.
// • «Saytda ochish» — bir kunlik shaxsiy kirish havolasi: Telegram ichki brauzerida ham hisobga o'zi kiradi.
import { createHash, randomBytes } from "node:crypto";
import { pool } from "./db";
import { botApi, botAdminIds, botReady } from "./payment-bot";
import { classStore } from "./class-storage";

type Update = {
  update_id: number;
  message?: { message_id: number; text?: string; reply_to_message?: { message_id: number } };
  callback_query?: { id: string; data?: string; message?: { message_id: number } };
};
type Staff = { id: string; role: string; full_name: string; owner: boolean };

const money = (n: number) => Number(n).toLocaleString("ru-RU").replace(/,/g, " ") + " so‘m";
const local = (d: Date | string) => new Date(new Date(d).getTime() + 5 * 3600e3);
const MONTHS = ["yanvar", "fevral", "mart", "aprel", "may", "iyun", "iyul", "avgust", "sentabr", "oktabr", "noyabr", "dekabr"];
const day = (d: Date | string) => {
  const t = local(d);
  return `${t.getUTCDate()}-${MONTHS[t.getUTCMonth()]}`;
};
const when = (d: Date | string) => {
  const t = local(d);
  return `${day(d)}, ${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function portal() {
  try {
    const url = new URL(process.env.PLATFORM_APP_URL || "");
    if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
  } catch {}
  return "https://www.zamonaviytalim.uz";
}

/** Saytni botdan ochish: faqat shu foydalanuvchi, faqat /ustoz yoki /sinfxona, 24 soat. */
export async function siteLink(userId: string, path: string) {
  const safe = /^\/(ustoz|sinfxona)(\/|\?|$)/.test(path) ? path : "/ustoz";
  const token = randomBytes(32).toString("base64url");
  await pool.query("INSERT INTO platform_link_tokens(token_hash,user_id,path,expires_at) VALUES($1,$2,$3,now()+interval '24 hours')", [
    createHash("sha256").update(token).digest("hex"),
    userId,
    safe,
  ]);
  await pool.query("DELETE FROM platform_link_tokens WHERE expires_at < now()");
  return `${portal()}/api/platform/open?t=${token}`;
}

/** Havola tokenini sessiyaga almashtirish uchun (platform-bridge). */
export async function useSiteLink(token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const r = (
    await pool.query("SELECT user_id, path FROM platform_link_tokens WHERE token_hash=$1 AND expires_at > now()", [createHash("sha256").update(token).digest("hex")])
  ).rows[0];
  return r ? { userId: r.user_id as string, path: r.path as string } : null;
}

async function staffOf(telegramId: string, chatId: string): Promise<Staff | null> {
  const u = (
    await pool.query(
      `SELECT u.id, u.role, u.full_name FROM telegram_bot_links l JOIN users u ON u.id=l.user_id
        WHERE l.telegram_user_id=$1 AND l.chat_id=$2 AND u.is_active`,
      [telegramId, chatId],
    )
  ).rows[0];
  if (!u) return null;
  const owner = u.role === "admin" && botAdminIds().has(telegramId);
  const teacher = u.role === "admin" || (await pool.query("SELECT 1 FROM cls_group_staff gs JOIN cls_staff s ON s.user_id=gs.user_id AND s.active WHERE gs.user_id=$1 AND gs.role='teacher' LIMIT 1", [u.id])).rowCount;
  return owner || teacher ? { ...u, owner } : null;
}

/** To'lov va arizalarni boshqaradigan bot adminlari (TELEGRAM_ADMIN_IDS + sayt admini). */
export async function ownerChats() {
  const ids = [...botAdminIds()];
  if (!ids.length) return [];
  return (
    await pool.query(
      `SELECT l.chat_id, u.id AS user_id FROM telegram_bot_links l JOIN users u ON u.id=l.user_id
        WHERE u.role='admin' AND u.is_active AND l.telegram_user_id = ANY($1::text[])`,
      [ids],
    )
  ).rows as { chat_id: string; user_id: string }[];
}

/** O'qituvchi tekshira oladigan guruhlar (admin — hammasi). */
async function gradeGroups(st: Staff) {
  return (
    await pool.query(
      `SELECT g.id FROM cls_groups g WHERE g.demo_of IS NULL AND NOT g.archived AND (
         $2 OR EXISTS(SELECT 1 FROM cls_group_staff gs JOIN cls_staff s ON s.user_id=gs.user_id AND s.active WHERE gs.group_id=g.id AND gs.user_id=$1 AND gs.role='teacher'))`,
      [st.id, st.role === "admin"],
    )
  ).rows.map((r: any) => r.id as string);
}

async function counts(st: Staff) {
  const groups = await gradeGroups(st);
  const oral = groups.length ? Number((await pool.query("SELECT count(*)::int AS n FROM cls_submissions WHERE status='submitted' AND group_id = ANY($1::uuid[])", [groups])).rows[0].n) : 0;
  if (!st.owner) return { oral, pay: 0, join: 0 };
  const pay = Number((await pool.query("SELECT count(*)::int AS n FROM cls_payments p JOIN cls_groups g ON g.id=p.group_id WHERE p.status='pending' AND NOT g.archived")).rows[0].n);
  const join = Number((await pool.query("SELECT count(*)::int AS n FROM cls_join_requests WHERE status='pending'")).rows[0].n);
  return { oral, pay, join };
}

async function menuMarkup(st: Staff) {
  const c = await counts(st);
  const n = (k: number) => (k ? ` (${k})` : "");
  const rows = st.owner
    ? [[`💳 To‘lovlar${n(c.pay)}`, `🆕 Arizalar${n(c.join)}`], [`🎤 Og‘zaki vazifalar${n(c.oral)}`, "ℹ️ Yordam"]]
    : [[`🎤 Og‘zaki vazifalar${n(c.oral)}`, "ℹ️ Yordam"]];
  return { keyboard: rows.map((r) => r.map((text) => ({ text }))), resize_keyboard: true, is_persistent: true };
}

async function say(chatId: string, text: string, extra: Record<string, unknown> = {}) {
  return botApi<{ message_id?: number }>("sendMessage", { chat_id: chatId, text: text.slice(0, 4000), ...extra });
}

/* ---------- Kartochkalar ---------- */

type File = { data: Buffer; mime: string; name: string } | null;
const LIMIT = 48 * 1024 * 1024;

async function sendCard(chatId: string, kind: string, ref: string, file: File, caption: string, buttons: any[][]) {
  const reply_markup = { inline_keyboard: buttons };
  let sent: { message_id?: number } | undefined;
  let media = false;
  if (file && file.data.length <= LIMIT) {
    const m = file.mime.toLowerCase();
    const [method, field] = /^image\/(jpeg|png|webp)$/.test(m)
      ? ["sendPhoto", "photo"]
      : m === "video/mp4"
        ? ["sendVideo", "video"]
        : /^audio\/(mpeg|mp4|ogg|x-m4a)/.test(m)
          ? ["sendAudio", "audio"]
          : ["sendDocument", "document"];
    const form = new FormData();
    form.set("chat_id", chatId);
    form.set("caption", caption.slice(0, 1024));
    form.set("reply_markup", JSON.stringify(reply_markup));
    if (method === "sendVideo") form.set("supports_streaming", "true");
    form.set(field, new Blob([new Uint8Array(file.data)], { type: file.mime }), file.name || "fayl");
    try {
      sent = await botApi(method, form);
      media = true;
    } catch (e) {
      console.warn("[class-bot] media", method, (e as Error).message);
    }
  }
  if (!sent) sent = await say(chatId, caption + (file ? "\n\n(Faylni botga yuklab bo‘lmadi — saytda oching.)" : ""), { reply_markup });
  if (sent?.message_id)
    await pool.query("INSERT INTO cls_bot_cards(kind,ref,chat_id,message_id,caption,media) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING", [kind, ref, chatId, sent.message_id, caption.slice(0, 1024), media]);
  return sent;
}

/** Qaror qilingach kartochkaning barcha nusxalari yangilanadi (tugmalar olinadi). */
export async function markBotCards(kind: string, ref: string, status: string) {
  const cards = (await pool.query("UPDATE cls_bot_cards SET done=true WHERE kind=$1 AND ref=$2 AND NOT done RETURNING chat_id,message_id,caption,media", [kind, ref])).rows;
  for (const c of cards) {
    const text = `${c.caption}\n\n${status}`.slice(0, c.media ? 1024 : 4000);
    await botApi(c.media ? "editMessageCaption" : "editMessageText", {
      chat_id: c.chat_id,
      message_id: c.message_id,
      [c.media ? "caption" : "text"]: text,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => undefined);
  }
  return cards.length;
}

async function readFile(key: string, mime: string, name: string): Promise<File> {
  try {
    const f = await classStore().get(key);
    return f ? { data: f.data, mime, name } : null;
  } catch {
    return null;
  }
}

/* ---- To'lov cheki ---- */
async function paymentCard(chatId: string, userId: string, pid: number) {
  const { paymentPreview } = await import("./classroom-billing");
  const p = await paymentPreview(pid);
  if (!p) return null;
  const lines = [
    "💳 To‘lov cheki",
    `O‘quvchi: ${p.name}${p.phone ? ` (${p.phone})` : ""}`,
    `Guruh: ${p.groupName}`,
    `Summa: ${money(p.amount)}${p.expectedAmount && p.expectedAmount !== p.amount ? ` (kutilgan: ${money(p.expectedAmount)}, ${p.remainingLessons} ta dars)` : ""}`,
    `To‘langan sana: ${day(p.paidOn)}`,
    `Yuborildi: ${when(p.createdAt)}`,
    `Hozir: ${p.paidUntil ? `${day(p.paidUntil)}gacha to‘langan` : p.trialUntil ? `sinov ${day(p.trialUntil)}gacha` : "to‘lanmagan"}`,
    `Tasdiqlansa: ${day(p.suggestedUntil)}gacha`,
    `Chegirmali tasdiqlansa: ${day(p.monthUntil)}gacha (to‘liq oy)`,
    ...(p.note ? [`Izoh: ${p.note}`] : []),
  ];
  const file = await readFile(p.fileKey, p.fileMime, `chek-${pid}`);
  return sendCard(chatId, "cp", String(pid), file, lines.join("\n"), [
    [
      { text: "✅ Tasdiqlash", callback_data: `cp:ok:${pid}` },
      { text: "❌ Rad etish", callback_data: `cp:no:${pid}` },
    ],
    [{ text: "🏷 Chegirmali — to‘liq oy", callback_data: `cp:dc:${pid}` }],
    [{ text: "🌐 Saytda ochish", url: await siteLink(userId, "/ustoz/moliya") }],
  ]);
}

/** Yangi chek kelishi bilan bot adminlariga. */
export async function sendPaymentToAdmins(pid: number) {
  if (!botReady()) return 0;
  let n = 0;
  for (const o of await ownerChats()) if (await paymentCard(o.chat_id, o.user_id, pid).catch((e) => console.warn("[class-bot] pay", e.message))) n++;
  return n;
}

/* ---- Guruhga qo'shilish arizasi ---- */
async function joinCard(chatId: string, userId: string, id: number) {
  const r = (await pool.query("SELECT r.*, g.name AS group_name FROM cls_join_requests r JOIN cls_groups g ON g.id=r.group_id WHERE r.id=$1", [id])).rows[0];
  if (!r) return null;
  const caption = [
    "🆕 Guruhga qo‘shilish arizasi (sinov havolasidan)",
    `O‘quvchi: ${r.full_name} (${r.phone})`,
    `Guruh: ${r.group_name}`,
    `Summa: ${money(r.amount)} — qolgan ${r.remaining} ta dars`,
    `To‘lov amal qiladi: ${day(r.cycle_end)}gacha`,
    `Yuborildi: ${when(r.created_at)}`,
  ].join("\n");
  const file = await readFile(r.file_key, r.file_mime, r.file_name || `ariza-${id}`);
  return sendCard(chatId, "jr", String(id), file, caption, [
    [
      { text: "✅ Tasdiqlash", callback_data: `jr:ok:${id}` },
      { text: "❌ Rad etish", callback_data: `jr:no:${id}` },
    ],
    [{ text: "🌐 Saytda ochish", url: await siteLink(userId, "/ustoz/moliya") }],
  ]);
}

export async function sendJoinRequestToAdmins(id: number) {
  if (!botReady()) return 0;
  let n = 0;
  for (const o of await ownerChats()) if (await joinCard(o.chat_id, o.user_id, id).catch((e) => console.warn("[class-bot] join", e.message))) n++;
  return n;
}

/* ---- Og'zaki vazifa ---- */
async function oralCard(chatId: string, userId: string, id: string) {
  const s = (
    await pool.query(
      `SELECT s.*, t.title, t.max_score, l.position, g.name AS group_name, COALESCE(NULLIF(m.display_name,''),u.full_name) AS name
         FROM cls_submissions s JOIN cls_tasks t ON t.id=s.task_id JOIN cls_lessons l ON l.id=t.lesson_id JOIN cls_groups g ON g.id=s.group_id
         JOIN users u ON u.id=s.user_id LEFT JOIN cls_members m ON m.group_id=s.group_id AND m.user_id=s.user_id WHERE s.id=$1`,
      [id],
    )
  ).rows[0];
  if (!s || s.status !== "submitted") return null;
  const suggested = Math.min(s.max_score, s.suggested_score ?? (s.ai_percent === null ? s.max_score : Math.round((s.max_score * s.ai_percent) / 100)));
  const warnings = Array.isArray(s.proctor?.events) ? s.proctor.events.length : 0;
  const caption = [
    "🎤 Og‘zaki vazifa",
    `O‘quvchi: ${s.name}`,
    `Guruh: ${s.group_name} · ${s.position}-dars`,
    `Vazifa: ${s.title}`,
    `Taklif qilingan baho: ${suggested}/${s.max_score}`,
    ...(warnings ? [`⚠️ Kamera ogohlantirishlari: ${warnings}`] : []),
    ...(s.late ? ["⏰ Muddatidan kech yuborilgan"] : []),
    `Yuborildi: ${when(s.created_at)}`,
  ].join("\n");
  const file =
    s.video_key && !s.video_deleted_at
      ? await readFile(s.video_key, s.video_mime || "video/mp4", `vazifa-${id.slice(0, 8)}.${(s.video_mime || "video/mp4").includes("webm") ? "webm" : "mp4"}`)
      : s.audio_key
        ? await readFile(s.audio_key, s.audio_mime || "audio/webm", `vazifa-${id.slice(0, 8)}.${(s.audio_mime || "").includes("mp4") ? "m4a" : (s.audio_mime || "").includes("ogg") ? "ogg" : "webm"}`)
        : null;
  return sendCard(chatId, "or", id, file, caption, [
    [
      { text: `✅ ${suggested}/${s.max_score} bilan tasdiqlash`, callback_data: `or:ok:${id}` },
      { text: "✏️ Boshqa baho", callback_data: `or:sc:${id}` },
    ],
    [
      { text: "↩️ Qaytarish", callback_data: `or:rt:${id}` },
      { text: "🌐 Saytda", url: await siteLink(userId, `/ustoz/vazifalar?group=${s.group_id}`) },
    ],
  ]);
}

/* ---------- Menyu tugmalari ---------- */

/** Shu chatda yaqinda yuborilgan va hali hal qilinmagan kartochkalar qayta yuborilmaydi. */
const fresh = async (kind: string, chatId: string) =>
  new Set((await pool.query("SELECT ref FROM cls_bot_cards WHERE kind=$1 AND chat_id=$2 AND NOT done AND created_at > now() - interval '12 hours'", [kind, chatId])).rows.map((r: any) => r.ref));

async function showPayments(st: Staff, chatId: string) {
  const all = (await pool.query("SELECT p.id FROM cls_payments p JOIN cls_groups g ON g.id=p.group_id WHERE p.status='pending' AND NOT g.archived ORDER BY p.created_at LIMIT 50")).rows.map((r: any) => String(r.id));
  if (!all.length) return say(chatId, "✅ Tasdiq kutayotgan chek yo‘q.", { reply_markup: await menuMarkup(st) });
  const seen = await fresh("cp", chatId);
  const todo = all.filter((id) => !seen.has(id)).slice(0, 8);
  await say(chatId, `💳 Tasdiq kutayotgan cheklar: ${all.length} ta.${todo.length ? "" : " Hammasi yuqorida, yangi chek yo‘q."}`, { reply_markup: await menuMarkup(st) });
  for (const id of todo) await paymentCard(chatId, st.id, Number(id));
  if (all.length - seen.size - todo.length > 0) await say(chatId, "Keyingilarini ko‘rish uchun «💳 To‘lovlar»ni yana bosing.");
}

async function showJoins(st: Staff, chatId: string) {
  const all = (await pool.query("SELECT id FROM cls_join_requests WHERE status='pending' ORDER BY created_at LIMIT 50")).rows.map((r: any) => String(r.id));
  if (!all.length) return say(chatId, "✅ Yangi ariza yo‘q.", { reply_markup: await menuMarkup(st) });
  const seen = await fresh("jr", chatId);
  const todo = all.filter((id) => !seen.has(id)).slice(0, 8);
  await say(chatId, `🆕 Ko‘rib chiqilmagan arizalar: ${all.length} ta.${todo.length ? "" : " Hammasi yuqorida."}`, { reply_markup: await menuMarkup(st) });
  for (const id of todo) await joinCard(chatId, st.id, Number(id));
}

async function showOral(st: Staff, chatId: string) {
  const groups = await gradeGroups(st);
  const all = groups.length
    ? (
        await pool.query(
          `SELECT s.id FROM cls_submissions s JOIN cls_tasks t ON t.id=s.task_id JOIN cls_lessons l ON l.id=t.lesson_id JOIN cls_groups g ON g.id=s.group_id
             JOIN users u ON u.id=s.user_id LEFT JOIN cls_members m ON m.group_id=s.group_id AND m.user_id=s.user_id
            WHERE s.status='submitted' AND s.group_id = ANY($1::uuid[])
            ORDER BY g.name, COALESCE(NULLIF(m.display_name,''),u.full_name), s.user_id, l.position, s.created_at LIMIT 400`,
          [groups],
        )
      ).rows.map((r: any) => r.id as string)
    : [];
  if (!all.length) return say(chatId, "✅ Tekshirilmagan og‘zaki vazifa yo‘q.", { reply_markup: await menuMarkup(st) });
  const seen = await fresh("or", chatId);
  const todo = all.filter((id) => !seen.has(id)).slice(0, 5);
  const rest = all.length - seen.size - todo.length;
  await say(chatId, `🎤 Tekshirilmagan og‘zaki vazifalar: ${all.length} ta. ${todo.length ? `Mana ${todo.length} tasi:` : "Hammasi yuqorida."}`, { reply_markup: await menuMarkup(st) });
  for (const id of todo) await oralCard(chatId, st.id, id).catch((e) => console.warn("[class-bot] oral", e.message));
  if (rest > 0) await say(chatId, `Yana ${rest} ta bor — keyingilari uchun «🎤 Og‘zaki vazifalar»ni yana bosing.`);
}

const HELP = (st: Staff) =>
  [
    "ℹ️ Botdan foydalanish",
    ...(st.owner
      ? ["💳 To‘lovlar — tasdiq kutayotgan cheklar rasmi bilan. «✅ Tasdiqlash» yoki «❌ Rad etish» (sababini so‘raydi).", "🆕 Arizalar — sinov havolasidan guruhga qo‘shilish arizalari."]
      : []),
    "🎤 Og‘zaki vazifalar — video yoki audio bilan. «✅ … bilan tasdiqlash», «✏️ Boshqa baho» (raqam yozasiz) yoki «↩️ Qaytarish» (sababini yozasiz).",
    "Sabab yoki baho so‘ralganda bot xabariga «Reply» qilib yozing.",
    "Qaror qilingan kartochka «✅ … — kim» deb yangilanadi, uni qayta bosib bo‘lmaydi.",
    "🌐 «Saytda ochish» tugmasi sizni Ustoz xonasiga o‘zi kiritadi (havola 24 soat amal qiladi).",
  ].join("\n\n");

/** Bot ulangach (yoki /start) — xodimga menyu. */
export async function sendMenuIfStaff(telegramId: string, chatId: string) {
  const st = await staffOf(telegramId, chatId);
  if (st) await say(chatId, "Sinfxona boshqaruvi: pastdagi tugmalardan foydalaning. «ℹ️ Yordam» — qisqa yo‘riqnoma.", { reply_markup: await menuMarkup(st) });
}

/* ---------- Kirish nuqtasi ---------- */

/** Bot yangilanishini sinfxona xodimi sifatida ishlash. true — ishlandi. */
export async function handleStaffUpdate(update: Update, telegramId: string, chatId: string): Promise<boolean> {
  const data = update.callback_query?.data || "";
  const text = (update.message?.text || "").trim();
  const replyTo = update.message?.reply_to_message?.message_id;
  const cb = /^(cp|jr|or):(ok|no|sc|rt|dc):([0-9a-f-]{1,36})$/i.exec(data);
  const menu = /^(\/menu|\/start|menyu)$/i.test(text) || /^(💳|🆕|🎤|ℹ️)/.test(text);
  if (!cb && !menu && !(replyTo && text)) return false;
  const st = await staffOf(telegramId, chatId);
  if (!st) {
    if (cb) await botApi("answerCallbackQuery", { callback_query_id: update.callback_query!.id, text: "Ruxsat yo‘q" }).catch(() => undefined);
    return false;
  }

  if (cb) {
    const [, kind, act, ref] = cb;
    await botApi("answerCallbackQuery", { callback_query_id: update.callback_query!.id }).catch(() => undefined);
    if ((kind === "cp" || kind === "jr") && !st.owner) {
      await say(chatId, "⚠️ To‘lov va arizalarni faqat admin tasdiqlaydi.");
      return true;
    }
    if (kind === "or" && !UUID.test(ref)) return true;
    try {
      if (act === "dc" && kind === "cp") {
        const { decidePayment } = await import("./classroom-billing");
        const r = await decidePayment(Number(ref), st.id, { action: "approve", discount: true });
        await say(chatId, `✅ ${r.name}: chegirmali to‘lov tasdiqlandi${r.until ? `, ${day(r.until)}gacha` : ""}.`, { reply_markup: await menuMarkup(st) });
        return true;
      }
      if (act === "ok") {
        if (kind === "cp") {
          const { decidePayment } = await import("./classroom-billing");
          const r = await decidePayment(Number(ref), st.id, { action: "approve" });
          await say(chatId, `✅ ${r.name}: to‘lov tasdiqlandi${r.until ? `, ${day(r.until)}gacha` : ""}.`, { reply_markup: await menuMarkup(st) });
        } else if (kind === "jr") {
          const { decideJoinRequest } = await import("./classroom-join");
          const r = await decideJoinRequest(Number(ref), st.id, "approve");
          await say(chatId, `✅ ${r.name} «${r.groupName}» guruhiga qabul qilindi.`, { reply_markup: await menuMarkup(st) });
        } else {
          const { approveSubmissions } = await import("./classroom-staff");
          const r = await approveSubmissions(st.id, [{ id: ref }]);
          if (!r.approved) await say(chatId, "⚠️ Bu vazifa allaqachon ko‘rib chiqilgan yoki sizga tegishli emas.");
        }
        return true;
      }
      // Sabab yoki baho so'raladi: javob shu so'rovga «Reply» qilib yoziladi.
      const ask =
        act === "sc"
          ? "✏️ Bahoni raqam bilan shu xabarga «Reply» qilib yozing (masalan: 85)."
          : act === "rt"
            ? "↩️ Qaytarish sababini shu xabarga «Reply» qilib yozing (o‘quvchi ko‘radi)."
            : "❌ Rad etish sababini shu xabarga «Reply» qilib yozing (o‘quvchi ko‘radi).";
      const sent = await say(chatId, ask, { reply_markup: { force_reply: true, input_field_placeholder: act === "sc" ? "Baho" : "Sabab" } });
      if (sent?.message_id)
        await pool.query("INSERT INTO cls_bot_prompts(chat_id,message_id,kind,ref,user_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [chatId, sent.message_id, `${kind}-${act}`, ref, st.id]);
    } catch (e: any) {
      await say(chatId, `⚠️ ${e?.message || "Bajarib bo‘lmadi"}`);
    }
    return true;
  }

  if (replyTo && text && !menu) {
    const p = (await pool.query("SELECT * FROM cls_bot_prompts WHERE chat_id=$1 AND message_id=$2 AND user_id=$3", [chatId, replyTo, st.id])).rows[0];
    if (!p) return false;
    try {
      if (p.kind === "cp-no" || p.kind === "jr-no") {
        if (!st.owner) return true;
        if (text.length < 3) {
          await say(chatId, "⚠️ Sababni to‘liqroq yozing.");
          return true;
        }
        if (p.kind === "cp-no") {
          const { decidePayment } = await import("./classroom-billing");
          const r = await decidePayment(Number(p.ref), st.id, { action: "reject", reason: text.slice(0, 300) });
          await say(chatId, `❌ ${r.name}: chek rad etildi. Sababi o‘quvchiga ko‘rsatiladi.`, { reply_markup: await menuMarkup(st) });
        } else {
          const { decideJoinRequest } = await import("./classroom-join");
          const r = await decideJoinRequest(Number(p.ref), st.id, "reject", text.slice(0, 300));
          await say(chatId, `❌ ${r.name}: ariza rad etildi.`, { reply_markup: await menuMarkup(st) });
        }
      } else if (p.kind === "or-sc") {
        const max = Number((await pool.query("SELECT t.max_score FROM cls_submissions s JOIN cls_tasks t ON t.id=s.task_id WHERE s.id=$1", [p.ref])).rows[0]?.max_score || 100);
        const score = Number(text.replace(/[^\d]/g, ""));
        if (!/\d/.test(text) || !Number.isInteger(score) || score < 0 || score > max) {
          await say(chatId, `⚠️ 0 dan ${max} gacha raqam yozing.`);
          return true;
        }
        const { approveSubmissions } = await import("./classroom-staff");
        const r = await approveSubmissions(st.id, [{ id: p.ref, score }]);
        if (!r.approved) await say(chatId, "⚠️ Bu vazifa allaqachon ko‘rib chiqilgan.");
      } else if (p.kind === "or-rt") {
        if (text.length < 3) {
          await say(chatId, "⚠️ Sababni to‘liqroq yozing.");
          return true;
        }
        const { returnSubmission } = await import("./classroom-staff");
        await returnSubmission(st.id, p.ref, text.slice(0, 1000));
      } else return false;
      await pool.query("DELETE FROM cls_bot_prompts WHERE chat_id=$1 AND message_id=$2", [chatId, replyTo]);
    } catch (e: any) {
      await say(chatId, `⚠️ ${e?.message || "Bajarib bo‘lmadi"}`);
    }
    return true;
  }

  if (/^💳/.test(text)) {
    if (!st.owner) await say(chatId, "⚠️ To‘lovlarni faqat admin ko‘radi.");
    else await showPayments(st, chatId);
  } else if (/^🆕/.test(text)) {
    if (!st.owner) await say(chatId, "⚠️ Arizalarni faqat admin ko‘radi.");
    else await showJoins(st, chatId);
  } else if (/^🎤/.test(text)) await showOral(st, chatId);
  else if (/^ℹ️/.test(text)) await say(chatId, HELP(st), { reply_markup: await menuMarkup(st) });
  else await say(chatId, `Assalomu alaykum, ${st.full_name}! Pastdagi tugmalar orqali boshqaring.`, { reply_markup: await menuMarkup(st) });
  return true;
}
