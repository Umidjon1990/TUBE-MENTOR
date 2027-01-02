import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
let pg: PGlite,
  socket: PGLiteSocketServer,
  http: Server,
  pool: import("pg").Pool,
  base: string,
  userId: string;
const password = randomBytes(32).toString("hex");
const key = randomBytes(32).toString("hex");
const headers = { "Content-Type": "application/json", "x-platform-key": key };
async function post(
  path: string,
  data: unknown,
  extra: Record<string, string> = {},
) {
  if (
    path.endsWith("/purchase") &&
    data &&
    typeof data === "object" &&
    !("expectedVersion" in data)
  ) {
    const item = await (
      await fetch(base + path.replace(/\/purchase$/, ""))
    ).json();
    data = { ...data, expectedVersion: item.offerVersion };
  }
  return fetch(base + path, {
    method: "POST",
    headers: { ...headers, ...extra },
    body: JSON.stringify(data),
  });
}
before(async () => {
  pg = new PGlite();
  await pg.waitReady;
  socket = new PGLiteSocketServer({ db: pg, port: 0, maxConnections: 1 });
  await socket.start();
  process.env.DATABASE_URL = `postgresql://postgres:postgres@${socket.getServerConn()}/postgres`;
  process.env.DB_POOL_MAX = "1";
  process.env.NODE_ENV = "test";
  process.env.SESSION_SECRET = randomBytes(32).toString("hex");
  process.env.APP_URL = "http://localhost";
  process.env.PLATFORM_APP_URL = "http://portal.local";
  process.env.PLATFORM_SERVICE_SECRET = key;
  const { createApplication } = await import("../server/app");
  ({ pool } = await import("../server/db"));
  const app = await createApplication({ seed: false });
  http = app.httpServer;
  const { hashPassword } = await import("../server/auth");
  const result = await pool.query(
    "INSERT INTO users(full_name,username,password_hash,email_verified) VALUES('Platform test','platform_test',$1,true) RETURNING id",
    [hashPassword(password)],
  );
  userId = result.rows[0].id;
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  base = "http://127.0.0.1:" + (http.address() as any).port;
});
/** Onlayn kursga qo'shilishda oferta roziligi (barcha bandlar). */
async function agreement(birthYear = 1995) {
  const o = await (await fetch(base + "/api/platform/class/offer", { headers })).json();
  return { offerVersion: o.version, birthYear, consents: Object.fromEntries(o.consents.map((c: any) => [c.key, true])) };
}
after(async () => {
  if (http) await new Promise<void>((resolve) => http.close(() => resolve()));
  await pool?.end();
  await socket?.stop();
  await pg?.close();
});
test("platform service authentication cannot be forged and public me contains no private identity", async () => {
  assert.equal(
    (
      await fetch(base + "/api/platform/me", {
        headers: {
          "x-platform-key": "incorrect",
          "x-platform-session": "forged",
        },
      })
    ).status,
    403,
  );
  const response = await fetch(base + "/api/platform/me", { headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { user: null });
});
test("password login shares the existing account/wallet and never repeats the welcome bonus", async () => {
  const first = await post("/api/platform/auth/password", {
    username: "platform_test",
    password,
  });
  assert.equal(first.status, 200);
  const data = await first.json();
  assert.equal(data.user.id, userId);
  assert.equal(data.user.coins, 30);
  assert.equal(data.user.passwordHash, undefined);
  const second = await post("/api/platform/auth/password", {
    username: "platform_test",
    password,
  });
  assert.equal(second.status, 200);
  assert.equal((await second.json()).user.coins, 30);
  const wallet = await fetch(base + "/api/commerce/wallet", {
    headers: { ...headers, "x-platform-session": data.token },
  });
  assert.equal(wallet.status, 200);
  assert.equal((await wallet.json()).balance, 30);
  const ledger = await pool.query(
    "SELECT count(*)::int AS n FROM coin_transactions WHERE user_id=$1 AND type='welcome_bonus'",
    [userId],
  );
  assert.equal(ledger.rows[0].n, 1);
  const sessions = await pool.query("SELECT count(*)::int AS n FROM session");
  assert.equal(sessions.rows[0].n, 0);
});
test("OAuth handoff is nonce-bound, single-use and has a fixed callback origin", async () => {
  const { finishPlatformLogin } = await import("../server/platform-bridge");
  const { storage } = await import("../server/storage");
  const nonce = randomBytes(32).toString("base64url");
  const url = new URL(
    (await finishPlatformLogin((await storage.getUser(userId))!, nonce))!,
  );
  assert.equal(url.origin, "http://portal.local");
  const code = url.searchParams.get("code");
  assert.equal(
    (
      await post("/api/platform/auth/exchange", {
        code,
        nonce: randomBytes(32).toString("base64url"),
      })
    ).status,
    401,
  );
  const response = await post("/api/platform/auth/exchange", { code, nonce });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).user.id, userId);
  assert.equal(
    (await post("/api/platform/auth/exchange", { code, nonce })).status,
    401,
  );
});
test("logout and account version changes invalidate platform sessions", async () => {
  const response = await post("/api/platform/auth/password", {
    username: "platform_test",
    password,
  });
  const { token } = await response.json();
  assert.equal(
    (
      await post(
        "/api/platform/auth/logout",
        {},
        { "x-platform-session": token },
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(base + "/api/platform/me", {
        headers: { ...headers, "x-platform-session": token },
      })
    ).status,
    401,
  );
  const another = await post("/api/platform/auth/password", {
    username: "platform_test",
    password,
  });
  const newToken = (await another.json()).token;
  await pool.query(
    "UPDATE users SET session_version=session_version+1 WHERE id=$1",
    [userId],
  );
  assert.equal(
    (
      await fetch(base + "/api/platform/me", {
        headers: { ...headers, "x-platform-session": newToken },
      })
    ).status,
    401,
  );
});
let productId: string, lessonId: number, accessToken: string;
test("real published lessons appear in the public marketplace; demos contain only the allowed portion", async () => {
  const lesson = await pool.query(
    `INSERT INTO lessons(title,status,youtube_url,transcript_source,subtitles_json) VALUES('Real source fixture','published','https://www.youtube.com/watch?v=dQw4w9WgXcQ','manual',$1) RETURNING id`,
    [
      JSON.stringify([
        { text: "أَهْلًا", translation: "Salom", start: 0, end: 5 },
        { text: "بَعْدَ ذَلِكَ", translation: "Keyin", start: 60, end: 65 },
      ]),
    ],
  );
  lessonId = lesson.rows[0].id;
  productId = "tube-" + lessonId;
  const catalog = await fetch(base + "/api/platform/catalog");
  assert.equal(catalog.status, 200);
  const products = (await catalog.json()).products;
  assert.equal(products.find((p: any) => p.id === productId).priceCoins, 10);
  const demo = await fetch(
    base + "/api/platform/products/" + productId + "/demo",
  );
  const data = await demo.json();
  assert.equal(demo.status, 200);
  assert.equal(data.endSeconds, 30);
  assert.equal(data.transcript, undefined);
  assert.equal(data.quizzesJson, undefined);
  assert.equal(
    data.segments.some((s: any) => s.start >= 30),
    false,
  );
  accessToken = (
    await (
      await post("/api/platform/auth/password", {
        username: "platform_test",
        password,
      })
    ).json()
  ).token;
});
test("marketplace purchase and repeated requests debit the existing wallet only once", async () => {
  const requestKey = crypto.randomUUID();
  const body = { requestKey, expectedPrice: 10 };
  const h = { "x-platform-session": accessToken };
  const first = await post(
    "/api/platform/products/" + productId + "/purchase",
    body,
    h,
  );
  assert.equal(first.status, 200);
  const order = await first.json();
  assert.equal(order.status, "active");
  const repeat = await post(
    "/api/platform/products/" + productId + "/purchase",
    body,
    h,
  );
  assert.equal((await repeat.json()).id, order.id);
  const another = await post(
    "/api/platform/products/" + productId + "/purchase",
    { requestKey: crypto.randomUUID(), expectedPrice: 10 },
    h,
  );
  assert.equal(another.status, 200);
  const user = (
    await pool.query("SELECT coins FROM users WHERE id=$1", [userId])
  ).rows[0];
  assert.equal(user.coins, 20);
  const ledger = await pool.query(
    "SELECT count(*)::int AS n FROM coin_transactions WHERE user_id=$1 AND type='product_purchase'",
    [userId],
  );
  assert.equal(ledger.rows[0].n, 1);
  const source = await fetch(base + "/api/learn/lessons/" + lessonId, {
    headers: { ...headers, ...h },
  });
  assert.equal(source.status, 200);
});
test("expired access is denied by the original learning endpoint and renewed purchase creates one new term", async () => {
  await pool.query(
    "UPDATE lesson_access SET expires_at=now()-interval '1 day' WHERE user_id=$1 AND lesson_id=$2",
    [userId, lessonId],
  );
  await pool.query(
    "UPDATE platform_orders SET expires_at=now()-interval '1 day' WHERE user_id=$1 AND product_id=$2",
    [userId, productId],
  );
  const h = { "x-platform-session": accessToken };
  assert.equal(
    (
      await fetch(base + "/api/learn/lessons/" + lessonId, {
        headers: { ...headers, ...h },
      })
    ).status,
    402,
  );
  await pool.query(
    "UPDATE platform_products SET duration_days=30 WHERE id=$1",
    [productId],
  );
  const changed = await post(
    "/api/platform/products/" + productId + "/purchase",
    { requestKey: crypto.randomUUID(), expectedPrice: 99 },
    h,
  );
  assert.equal(changed.status, 409);
  const renewed = await post(
    "/api/platform/products/" + productId + "/purchase",
    { requestKey: crypto.randomUUID(), expectedPrice: 10 },
    h,
  );
  assert.equal(renewed.status, 200);
  assert.ok((await renewed.json()).expires_at);
  assert.equal(
    (
      await fetch(base + "/api/learn/lessons/" + lessonId, {
        headers: { ...headers, ...h },
      })
    ).status,
    200,
  );
  assert.equal(
    (await pool.query("SELECT coins FROM users WHERE id=$1", [userId])).rows[0]
      .coins,
    10,
  );
});
test("unconnected source products cannot charge a student", async () => {
  await pool.query(
    "INSERT INTO platform_products(id,provider,source_id,kind,title,price_coins,demo_ref,status) VALUES('unconnected-course','courses','fixture','course','Provider fixture',5,'fixture','published')",
  );
  const response = await post(
    "/api/platform/products/unconnected-course/purchase",
    { requestKey: crypto.randomUUID(), expectedPrice: 5 },
    { "x-platform-session": accessToken },
  );
  assert.equal(response.status, 503);
  assert.equal(
    (await pool.query("SELECT coins FROM users WHERE id=$1", [userId])).rows[0]
      .coins,
    10,
  );
});
test("admin extends access, then refund restores original coin lots exactly once and removes source access", async () => {
  const { managePlatformOrder } = await import("../server/marketplace");
  const order = (
    await pool.query(
      "SELECT * FROM platform_orders WHERE user_id=$1 AND product_id=$2 AND status='active' ORDER BY created_at DESC LIMIT 1",
      [userId, productId],
    )
  ).rows[0];
  await managePlatformOrder(userId, order.id, {
    action: "extend",
    days: 10,
    reason: "Test extension",
  });
  const access = (
    await pool.query(
      "SELECT expires_at FROM lesson_access WHERE user_id=$1 AND lesson_id=$2",
      [userId, lessonId],
    )
  ).rows[0];
  assert.ok(new Date(access.expires_at).getTime() > Date.now() + 39 * 86400000);
  await managePlatformOrder(userId, order.id, {
    action: "refund",
    reason: "Test refund",
  });
  await managePlatformOrder(userId, order.id, {
    action: "refund",
    reason: "Retry refund",
  });
  assert.equal(
    (await pool.query("SELECT coins FROM users WHERE id=$1", [userId])).rows[0]
      .coins,
    20,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT sum(remaining)::int AS balance FROM coin_grants WHERE user_id=$1",
        [userId],
      )
    ).rows[0].balance,
    20,
  );
  assert.equal(
    (
      await fetch(base + "/api/learn/lessons/" + lessonId, {
        headers: { ...headers, "x-platform-session": accessToken },
      })
    ).status,
    402,
  );
});
test("saved words and audio progress are isolated by account and reject invalid resource identifiers", async () => {
  const extra = { "x-platform-session": accessToken };
  assert.equal(
    (
      await post(
        "/api/platform/audio/progress",
        { resourceId: "lesson-01", position: 15, duration: 100 },
        extra,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await post(
        "/api/platform/audio/progress",
        { resourceId: "lesson-31", position: 0, duration: 1 },
        extra,
      )
    ).status,
    400,
  );
  const response = await fetch(base + "/api/platform/audio/progress", {
    headers: { ...headers, ...extra },
  });
  assert.equal((await response.json()).progress["lesson-01"], 15);
  assert.equal(
    (
      await post(
        "/api/platform/saved",
        { sourceId: "123", arabic: "كِتَابٌ", translation: "kitob" },
        extra,
      )
    ).status,
    200,
  );
  assert.equal(
    (await fetch(base + "/api/platform/saved", { headers })).status,
    401,
  );
});
test("saved guides belong to one account, are idempotent and reject invalid identifiers", async () => {
  const extra = { "x-platform-session": accessToken };
  const list = async (h: Record<string, string>) =>
    fetch(base + "/api/platform/guides", { headers: { ...headers, ...h } });
  assert.equal((await list({})).status, 401);
  assert.equal((await post("/api/platform/guides", { guideId: "cefrVocab1" })).status, 401);
  assert.equal((await post("/api/platform/guides", { guideId: "cefrVocab1" }, extra)).status, 200);
  assert.equal((await post("/api/platform/guides", { guideId: "cefrVocab1" }, extra)).status, 200);
  assert.equal((await post("/api/platform/guides", { guideId: "kids1" }, extra)).status, 200);
  for (const bad of ["", "../x", "a b", "1abc", "x".repeat(41)])
    assert.equal((await post("/api/platform/guides", { guideId: bad }, extra)).status, 400, bad);
  const saved = (await (await list(extra)).json()).guides.map((g: any) => g.id);
  assert.deepEqual([...saved].sort(), ["cefrVocab1", "kids1"]);
  const other = await pool.query(
    "INSERT INTO users(full_name,username,password_hash,email_verified) VALUES('Guide other','guide_other','x',true) RETURNING id",
  );
  await pool.query("INSERT INTO platform_saved_guides(user_id,guide_id) VALUES($1,'b1')", [other.rows[0].id]);
  assert.ok(!(await (await list(extra)).json()).guides.some((g: any) => g.id === "b1"));
  const removed = await fetch(base + "/api/platform/guides/kids1", {
    method: "DELETE",
    headers: { ...headers, ...extra },
    body: "{}",
  });
  assert.equal(removed.status, 200);
  assert.equal((await fetch(base + "/api/platform/guides/..%2Fx", { method: "DELETE", headers: { ...headers, ...extra }, body: "{}" })).status, 400);
  assert.deepEqual((await (await list(extra)).json()).guides.map((g: any) => g.id), ["cefrVocab1"]);
});
test("provider delivery and admin refund reconcile failures without a second debit or premature refund", async () => {
  const {
    syncProviderCatalog,
    provisionOrder,
    queuePlatformAction,
    processPlatformAction,
  } = await import("../server/marketplace");
  process.env.PLATFORM_COURSES_SECRET = randomBytes(32).toString("hex");
  const nativeFetch = globalThis.fetch;
  let deliveryDown = true,
    revokeDown = true;
  let expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
  const operations = new Map<string, any>();
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    if (!url.startsWith("https://zamonaviy-videokurs.up.railway.app/"))
      return nativeFetch(input, init);
    const path = new URL(url).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path.endsWith("/catalog"))
      return Response.json({
        products: [
          {
            sourceId: "course:plan",
            kind: "course",
            title: "Provider contract fixture",
            description: "Contract test",
            sourceVersion: "v1",
            demoRef: "course:plan",
            recommendedDurationDays: 30,
          },
        ],
      });
    if (path.endsWith("/grants")) {
      if (deliveryDown)
        return Response.json({ message: "offline" }, { status: 503 });
      return Response.json({ orderId: body.orderId, active: true, expiresAt });
    }
    if (path.endsWith("/manage")) {
      if (body.action === "revoke" && revokeDown)
        return Response.json({ message: "offline" }, { status: 503 });
      if (operations.has(body.operationId))
        return Response.json(operations.get(body.operationId));
      if (body.action === "extend")
        expiresAt = new Date(
          Date.parse(expiresAt) + body.days * 86400000,
        ).toISOString();
      const value = {
        orderId: path.split("/").at(-2),
        active: body.action === "extend",
        expiresAt,
      };
      operations.set(body.operationId, value);
      return Response.json(value);
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  try {
    assert.equal((await syncProviderCatalog("courses")).count, 1);
    const p = (
      await pool.query(
        "SELECT id,status FROM platform_products WHERE provider='courses' AND source_id='course:plan'",
      )
    ).rows[0];
    assert.equal(p.status, "draft");
    await pool.query(
      "UPDATE platform_products SET status='published',price_coins=5 WHERE id=$1",
      [p.id],
    );
    const bought = await post(
      "/api/platform/products/" + p.id + "/purchase",
      { requestKey: crypto.randomUUID(), expectedPrice: 5 },
      { "x-platform-session": accessToken },
    );
    const o = await bought.json();
    assert.equal(o.status, "pending");
    assert.equal(
      (await pool.query("SELECT coins FROM users WHERE id=$1", [userId]))
        .rows[0].coins,
      15,
    );
    deliveryDown = false;
    await provisionOrder(o.id);
    assert.equal(
      (
        await pool.query("SELECT status FROM platform_orders WHERE id=$1", [
          o.id,
        ])
      ).rows[0].status,
      "active",
    );
    const actionId = crypto.randomUUID(),
      value = {
        action: "extend" as const,
        days: 10,
        reason: "Contract extension",
      };
    assert.equal(
      (await queuePlatformAction(userId, o.id, actionId, value)).status,
      "applied",
    );
    const expiry = (
      await pool.query("SELECT expires_at FROM platform_orders WHERE id=$1", [
        o.id,
      ])
    ).rows[0].expires_at;
    await queuePlatformAction(userId, o.id, actionId, value);
    assert.equal(
      new Date(
        (
          await pool.query(
            "SELECT expires_at FROM platform_orders WHERE id=$1",
            [o.id],
          )
        ).rows[0].expires_at,
      ).getTime(),
      new Date(expiry).getTime(),
    );
    const refundId = crypto.randomUUID();
    assert.equal(
      (
        await queuePlatformAction(userId, o.id, refundId, {
          action: "refund",
          reason: "Contract refund",
        })
      ).status,
      "pending",
    );
    assert.equal(
      (await pool.query("SELECT coins FROM users WHERE id=$1", [userId]))
        .rows[0].coins,
      15,
    );
    revokeDown = false;
    await processPlatformAction(refundId);
    await processPlatformAction(refundId);
    assert.equal(
      (await pool.query("SELECT coins FROM users WHERE id=$1", [userId]))
        .rows[0].coins,
      20,
    );
    assert.equal(
      (
        await pool.query("SELECT status FROM platform_orders WHERE id=$1", [
          o.id,
        ])
      ).rows[0].status,
      "refunded",
    );
  } finally {
    globalThis.fetch = nativeFetch;
    delete process.env.PLATFORM_COURSES_SECRET;
  }
});
test("a refunded lesson can be bought again, and removing an offer does not remove a previous purchaser", async () => {
  const response = await post(
    "/api/platform/products/" + productId + "/purchase",
    { requestKey: crypto.randomUUID(), expectedPrice: 10 },
    { "x-platform-session": accessToken },
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "active");
  await pool.query("UPDATE platform_products SET status='draft' WHERE id=$1", [
    productId,
  ]);
  const h = { ...headers, "x-platform-session": accessToken };
  assert.equal(
    (await fetch(base + "/api/platform/products/" + productId, { headers: h }))
      .status,
    404,
  );
  assert.equal(
    (await fetch(base + "/api/learn/lessons/" + lessonId, { headers: h }))
      .status,
    200,
  );
  const library = await (
    await fetch(base + "/api/platform/library", { headers: h })
  ).json();
  assert.equal(
    library.products.find((p: any) => p.id === productId).status,
    "draft",
  );
  assert.equal(
    (
      await post(
        "/api/commerce/lessons/" + lessonId + "/purchase",
        {},
        { "x-platform-session": accessToken },
      )
    ).status,
    409,
  );
  await pool.query(
    "UPDATE platform_products SET status='published' WHERE id=$1",
    [productId],
  );
});
test("a term change after product preview cannot charge the old confirmation", async () => {
  const p = await (
    await fetch(base + "/api/platform/products/" + productId)
  ).json();
  await pool.query(
    "UPDATE platform_products SET duration_days=15 WHERE id=$1",
    [productId],
  );
  const balance = (
    await pool.query("SELECT coins FROM users WHERE id=$1", [userId])
  ).rows[0].coins;
  const response = await post(
    "/api/platform/products/" + productId + "/purchase",
    {
      requestKey: crypto.randomUUID(),
      expectedPrice: 10,
      expectedVersion: p.offerVersion,
    },
    { "x-platform-session": accessToken },
  );
  assert.equal(response.status, 409);
  assert.equal(
    (await pool.query("SELECT coins FROM users WHERE id=$1", [userId])).rows[0]
      .coins,
    balance,
  );
});
test("legacy admin grants synchronize the cabinet and a manual block cannot be bypassed by buying again", async () => {
  const actor = (
    await pool.query(
      "INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES('Admin fixture','platform_admin_fixture',$1,true,'admin') RETURNING id",
      [randomBytes(64).toString("hex")],
    )
  ).rows[0].id;
  const { adjustLessonAccess } = await import("../server/commerce");
  await adjustLessonAccess(actor, userId, {
    lessonId,
    grant: true,
    reason: "Manual permanent access",
    idempotencyKey: crypto.randomUUID(),
  });
  const h = { ...headers, "x-platform-session": accessToken };
  const library = await (
    await fetch(base + "/api/platform/library", { headers: h })
  ).json();
  assert.equal(
    library.products.find((p: any) => p.id === productId).expiresAt,
    null,
  );
  await adjustLessonAccess(actor, userId, {
    lessonId,
    grant: false,
    reason: "Manual access block",
    idempotencyKey: crypto.randomUUID(),
  });
  assert.equal(
    (
      await post(
        "/api/platform/products/" + productId + "/purchase",
        { requestKey: crypto.randomUUID(), expectedPrice: 10 },
        { "x-platform-session": accessToken },
      )
    ).status,
    403,
  );
  assert.equal(
    (await fetch(base + "/api/learn/lessons/" + lessonId, { headers: h }))
      .status,
    402,
  );
  assert.equal(
    (
      await (await fetch(base + "/api/platform/library", { headers: h })).json()
    ).products.some((p: any) => p.id === productId),
    false,
  );
});
test("admin lesson-price changes preserve payment settings and concurrent prices; invalid zero prices cannot reset configuration", async () => {
  const { getCommerceSettings } = await import("../server/commerce");
  const settings = await getCommerceSettings();
  settings.recipientName = "Payment settings invariant";
  await pool.query(
    "INSERT INTO system_settings(key,value) VALUES('commerce',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [JSON.stringify(settings)],
  );
  const { storage } = await import("../server/storage");
  const { finishPlatformLogin } = await import("../server/platform-bridge");
  const admin = (await storage.getUserByUsername("platform_admin_fixture"))!;
  const nonce = randomBytes(32).toString("base64url"),
    url = new URL((await finishPlatformLogin(admin, nonce))!);
  const token = (
    await (
      await post("/api/platform/auth/exchange", {
        code: url.searchParams.get("code"),
        nonce,
      })
    ).json()
  ).token;
  const another = (
    await pool.query(
      "INSERT INTO lessons(title,status,youtube_url,transcript_source,subtitles_json) SELECT 'Second price fixture',status,youtube_url,transcript_source,subtitles_json FROM lessons WHERE id=$1 RETURNING id",
      [lessonId],
    )
  ).rows[0].id;
  await fetch(base + "/api/platform/catalog");
  async function price(id: string, value: number) {
    const p = await (await fetch(base + "/api/platform/products/" + id)).json();
    return fetch(base + "/api/platform/admin/products/" + id, {
      method: "PATCH",
      headers: { ...headers, "x-platform-session": token },
      body: JSON.stringify({
        title: p.title,
        description: p.description,
        priceCoins: value,
        durationDays: 30,
        maxAttempts: null,
        demoRef: "source-demo",
        status: "published",
      }),
    });
  }
  assert.equal((await price(productId, 0)).status, 400);
  const results = await Promise.all([
    price(productId, 11),
    price("tube-" + another, 12),
  ]);
  for (const response of results) assert.equal(response.status, 200);
  const final = await getCommerceSettings();
  assert.equal(final.recipientName, "Payment settings invariant");
  assert.equal(final.lessonPrices[String(lessonId)], 11);
  assert.equal(final.lessonPrices[String(another)], 12);
});

test("verified legacy import never changes coins; qualified native IDs and permanent delivery rollback stay scoped", async () => {
  const { hashPassword } = await import("../server/auth");
  const { createHash } = await import("node:crypto");
  const { processPlatformAction, provisionOrder, queuePlatformAction } =
    await import("../server/marketplace");
  const username = "linked_" + randomUUID(),
    loginPassword = "private-fixture-password";
  const uid = (
    await pool.query(
      "INSERT INTO users(full_name,username,password_hash,email_verified) VALUES('Linked fixture',$1,$2,true) RETURNING id",
      [username, hashPassword(loginPassword)],
    )
  ).rows[0].id;
  const logged = await (
      await post("/api/platform/auth/password", {
        username,
        password: loginPassword,
      })
    ).json(),
    session = { "x-platform-session": logged.token };
  const legacyOrder = randomUUID(),
    sourceId = "quiz:legacy",
    pid =
      "quiz-" +
      createHash("sha256").update(sourceId).digest("hex").slice(0, 32);
  const oldFetch = globalThis.fetch;
  process.env.PLATFORM_QUIZ_SECRET = randomBytes(32).toString("hex");
  let revokeDown = true,
    proxySeen = false;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    if (!url.startsWith("https://web-production-73482.up.railway.app/"))
      return oldFetch(input, init);
    const path = new URL(url).pathname,
      body = init?.body ? JSON.parse(String(init.body)) : {};
    assert.equal(
      init?.headers["x-platform-key"],
      process.env.PLATFORM_QUIZ_SECRET,
    );
    if (path.endsWith("/legacy/link")) {
      if (body.password !== "proof-password")
        return Response.json({ message: "wrong" }, { status: 401 });
      assert.equal(body.externalUserId, uid);
      return Response.json({
        linked: true,
        grants: [
          {
            orderId: legacyOrder,
            sourceId,
            kind: "test",
            title: "Old assessment",
            description: "Preserved",
            sourceVersion: "v1",
            expiresAt: new Date(Date.now() + 86400000).toISOString(),
            maxAttempts: 2,
            attemptsRemaining: 1,
          },
        ],
      });
    }
    if (path.includes("/native/course-exams/quiz:legacy/start")) {
      assert.equal(init.headers["x-platform-order"], legacyOrder);
      assert.equal(init.headers["x-platform-user"], uid);
      proxySeen = true;
      return Response.json({ id: randomUUID(), status: "started" });
    }
    if (path.endsWith("/history"))
      return Response.json({
        attempts: [
          {
            id: "historic-result",
            status: "submitted",
            result: { score: 1, totalPoints: 2, percentage: 50 },
          },
        ],
      });
    if (path.endsWith("/library"))
      return Response.json({
        grants: [
          {
            orderId: legacyOrder,
            sourceId,
            attemptsRemaining: 1,
            maxAttempts: 2,
          },
        ],
      });
    if (path.endsWith("/grants"))
      return Response.json({ message: "changed version" }, { status: 409 });
    if (path.endsWith("/manage"))
      return revokeDown
        ? Response.json({ message: "temporary" }, { status: 503 })
        : Response.json({
            orderId: path.split("/").at(-2),
            active: false,
            expiresAt: null,
          });
    return Response.json({ message: "not found" }, { status: 404 });
  }) as any;
  try {
    const before = (
      await pool.query("SELECT coins FROM users WHERE id=$1", [uid])
    ).rows[0].coins;
    const wrong = await post(
      "/api/platform/links/quiz",
      { username: "old", password: "incorrect" },
      session,
    );
    assert.equal(wrong.status, 400);
    assert.equal(
      (
        await fetch(base + "/api/platform/me", {
          headers: { ...headers, ...session },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await post(
          "/api/platform/links/quiz",
          {
            username: "old",
            password: "proof-password",
            externalUserId: "forged",
          },
          session,
        )
      ).status,
      400,
    );
    for (let n = 0; n < 2; n++)
      assert.equal(
        (
          await post(
            "/api/platform/links/quiz",
            { username: "old", password: "proof-password" },
            session,
          )
        ).status,
        200,
      );
    assert.equal(
      (await pool.query("SELECT coins FROM users WHERE id=$1", [uid])).rows[0]
        .coins,
      before,
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM platform_orders WHERE id=$1",
          [legacyOrder],
        )
      ).rows[0].n,
      1,
    );
    const proxied = await post(
      `/api/platform/owned/${pid}/order/${legacyOrder}/native/course-exams/quiz:legacy/start`,
      {},
      session,
    );
    assert.equal(proxied.status, 200);
    assert.equal(proxySeen, true);
    const history = await fetch(base + `/api/platform/results/${pid}`, {
      headers: { ...headers, ...session },
    });
    assert.equal((await history.json()).attempts[0].id, "historic-result");
    const walletRows = (
      await pool.query(
        "SELECT count(*)::int AS n FROM coin_transactions WHERE user_id=$1",
        [uid],
      )
    ).rows[0].n;
    assert.equal(walletRows, 1);
    const admin = (
      await pool.query(
        "SELECT id FROM users WHERE username='platform_admin_fixture'",
      )
    ).rows[0];
    await assert.rejects(
      () =>
        queuePlatformAction(admin.id, legacyOrder, randomUUID(), {
          action: "refund",
          reason: "Not a coin purchase",
        }),
      (e: any) => e.status === 409,
    );
    await pool.query(
      "INSERT INTO platform_products(id,provider,source_id,kind,title,price_coins,duration_days,max_attempts,demo_ref,source_version,status) VALUES('version-rollback','quiz','quiz:changed','test','Rollback fixture',5,30,1,'sample','v1','published')",
    );
    const purchase = await post(
      "/api/platform/products/version-rollback/purchase",
      { requestKey: randomUUID(), expectedPrice: 5 },
      session,
    );
    assert.equal(purchase.status, 200);
    const order = await purchase.json();
    assert.equal(order.status, "pending");
    assert.equal(
      (await pool.query("SELECT coins FROM users WHERE id=$1", [uid])).rows[0]
        .coins,
      before - 5,
    );
    const action = (
      await pool.query(
        "SELECT * FROM platform_admin_actions WHERE order_id=$1",
        [order.id],
      )
    ).rows[0];
    assert.equal(action.input.automatic, true);
    revokeDown = false;
    await processPlatformAction(action.id);
    await processPlatformAction(action.id);
    await provisionOrder(order.id);
    assert.equal(
      (
        await pool.query("SELECT status FROM platform_orders WHERE id=$1", [
          order.id,
        ])
      ).rows[0].status,
      "refunded",
    );
    assert.equal(
      (await pool.query("SELECT coins FROM users WHERE id=$1", [uid])).rows[0]
        .coins,
      before,
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM coin_transactions WHERE user_id=$1 AND type='product_refund'",
          [uid],
        )
      ).rows[0].n,
      1,
    );
  } finally {
    globalThis.fetch = oldFetch;
    delete process.env.PLATFORM_QUIZ_SECRET;
  }
});

test("archiving a Tube source hides new sales while keeping the purchaser library and published snapshot", async () => {
  const { storage } = await import("../server/storage");
  const source = await storage.getLessonById(lessonId);
  assert.ok(source);
  const nativeGrant = (
    await pool.query(
      "SELECT * FROM lesson_access WHERE user_id=$1 AND lesson_id=$2 LIMIT 1",
      [userId, lessonId],
    )
  ).rows[0];
  assert.ok(nativeGrant);
  await pool.query(
    "UPDATE lesson_access SET revoked_at=NULL,expires_at=now()+interval '1 day' WHERE id=$1",
    [nativeGrant.id],
  );
  try {
    await storage.updateLesson(lessonId, { status: "archived" });
    const h = { ...headers, "x-platform-session": accessToken };
    const library = await (
      await fetch(base + "/api/platform/library", { headers: h })
    ).json();
    assert.ok(library.products.some((p: any) => p.id === productId));
    assert.equal(
      (await fetch(base + "/api/learn/lessons/" + lessonId, { headers: h }))
        .status,
      200,
    );
    const catalog = await (await fetch(base + "/api/platform/catalog")).json();
    assert.ok(!catalog.products.some((p: any) => p.id === productId));
  } finally {
    await pool.query("UPDATE lessons SET status=$2 WHERE id=$1", [
      lessonId,
      source.status,
    ]);
    await pool.query(
      "UPDATE lesson_access SET revoked_at=$2,expires_at=$3 WHERE id=$1",
      [nativeGrant.id, nativeGrant.revoked_at, nativeGrant.expires_at],
    );
  }
});

test("PDF offers publish without quiz sale hooks and keep coin delivery, private ranges and manage payload scoped", async () => {
  const {
    syncProviderCatalog,
    provisionOrder,
    queuePlatformAction,
    processPlatformAction,
  } = await import("../server/marketplace");
  const { finishPlatformLogin } = await import("../server/platform-bridge"),
    { storage } = await import("../server/storage");
  const admin = (await storage.getUserByUsername("platform_admin_fixture"))!,
    nonce = randomBytes(32).toString("base64url"),
    url = new URL((await finishPlatformLogin(admin, nonce))!),
    token = (
      await (
        await post("/api/platform/auth/exchange", {
          code: url.searchParams.get("code"),
          nonce,
        })
      ).json()
    ).token;
  process.env.PLATFORM_QUIZ_SECRET = randomBytes(32).toString("hex");
  const native = globalThis.fetch;
  let saleHook = false,
    rangeSeen = false,
    managed = false;
  const expiresAt = new Date(Date.now() + 86400000).toISOString();
  globalThis.fetch = (async (input: any, init: any) => {
    if (
      !String(input).startsWith("https://web-production-73482.up.railway.app/")
    )
      return native(input, init);
    const p = new URL(String(input)).pathname,
      b = init?.body ? JSON.parse(String(init.body)) : {};
    if (p.endsWith("/catalog"))
      return Response.json({
        products: [
          {
            sourceId: "pdf:contract",
            kind: "pdf",
            title: "PDF contract",
            sourceVersion: "v1",
            demoRef: "pdf:contract",
            readyForSale: true,
            recommendedDurationDays: 30,
            recommendedMaxAttempts: 2,
          },
        ],
      });
    if (p.endsWith("/sale")) {
      saleHook = true;
      return Response.json({ message: "quiz only" }, { status: 400 });
    }
    if (p.endsWith("/demo"))
      return Response.json({ kind: "pdf", pdfPreview: true, previewPages: 1 });
    if (p.endsWith("/grants")) {
      assert.equal(b.kind, "pdf");
      assert.equal(b.maxAttempts, 2);
      return Response.json({ orderId: b.orderId, active: true, expiresAt });
    }
    if (p.endsWith("/manage")) {
      assert.equal(b.kind, "pdf");
      assert.equal(b.sourceId, "pdf:contract");
      managed = true;
      return Response.json({
        orderId: p.split("/").at(-2),
        active: false,
        expiresAt,
      });
    }
    if (p.endsWith("/demo-file")) {
      assert.equal(init.headers["x-platform-user"], undefined);
      assert.equal(init.headers.Range, "bytes=0-4");
      return new Response("%PDF-", {
        status: 206,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Range": "bytes 0-4/10",
          "Content-Length": "5",
          "Accept-Ranges": "bytes",
        },
      });
    }
    if (p.endsWith("/file")) {
      assert.equal(init.headers["x-platform-user"], userId);
      assert.equal(init.headers.Range, "bytes=0-4");
      rangeSeen = true;
      return new Response("%PDF-", {
        status: 206,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Range": "bytes 0-4/10",
          "Content-Length": "5",
          "Accept-Ranges": "bytes",
        },
      });
    }
    return Response.json({ message: "no path" }, { status: 404 });
  }) as typeof fetch;
  try {
    assert.equal((await syncProviderCatalog("quiz")).count, 1);
    const p = (
      await pool.query(
        "SELECT * FROM platform_products WHERE source_id='pdf:contract'",
      )
    ).rows[0];
    const privatePreview = await fetch(
      base + "/api/platform/admin/products/" + p.id + "/preview",
      { headers: { ...headers, "x-platform-session": token } },
    );
    assert.equal(privatePreview.status, 200);
    assert.match(
      (await privatePreview.json()).pdfUrl,
      /platform\/admin\/products\/.+\/demo-file$/,
    );
    const demoFile = await fetch(
      base + "/api/platform/admin/products/" + p.id + "/demo-file",
      {
        headers: {
          ...headers,
          "x-platform-session": token,
          Range: "bytes=0-4",
        },
      },
    );
    assert.equal(demoFile.status, 206);
    assert.equal(await demoFile.text(), "%PDF-");
    assert.match(demoFile.headers.get("cache-control")!, /private.*no-store/);
    const adminCatalog = await (
      await fetch(base + "/api/platform/admin/products", {
        headers: { ...headers, "x-platform-session": token },
      })
    ).json();
    assert.equal(
      adminCatalog.providers.find((v: any) => v.id === "quiz").lastSync.status,
      "ok",
    );
    assert.equal(
      adminCatalog.products.find((v: any) => v.id === p.id).demoRef,
      p.demo_ref,
    );
    const patched = await fetch(base + "/api/platform/admin/products/" + p.id, {
      method: "PATCH",
      headers: { ...headers, "x-platform-session": token },
      body: JSON.stringify({
        title: p.title,
        description: "PDF",
        priceCoins: 1,
        durationDays: 30,
        maxAttempts: 2,
        demoRef: p.demo_ref,
        status: "published",
      }),
    });
    assert.equal(patched.status, 200, await patched.text());
    assert.equal(saleHook, false);
    const demo = await (
      await fetch(base + "/api/platform/products/" + p.id + "/demo")
    ).json();
    assert.match(demo.pdfUrl, /demo-file$/);
    await pool.query("UPDATE users SET coins=GREATEST(coins,5) WHERE id=$1", [
      userId,
    ]);
    const bought = await post(
      "/api/platform/products/" + p.id + "/purchase",
      { requestKey: randomUUID(), expectedPrice: 1 },
      { "x-platform-session": accessToken },
    );
    assert.equal(bought.status, 200);
    const o = await bought.json();
    await provisionOrder(o.id);
    assert.equal(
      (
        await pool.query("SELECT status FROM platform_orders WHERE id=$1", [
          o.id,
        ])
      ).rows[0].status,
      "active",
    );
    const reader = randomUUID(),
      file = await fetch(
        base +
          "/api/platform/owned/" +
          p.id +
          "/order/" +
          o.id +
          "/pdf/" +
          reader +
          "/file",
        {
          headers: {
            ...headers,
            "x-platform-session": accessToken,
            Range: "bytes=0-4",
          },
        },
      );
    assert.equal(file.status, 206, await file.text());
    assert.equal(file.headers.get("content-range"), "bytes 0-4/10");
    assert.equal(rangeSeen, true);
    const a = await queuePlatformAction(admin.id, o.id, randomUUID(), {
      action: "revoke",
      reason: "Contract test",
    });
    await processPlatformAction(a.id);
    assert.equal(managed, true);
  } finally {
    globalThis.fetch = native;
  }
});

test("admin desk reports exact Tashkent date boundaries, keeps UZS separate from coin refunds, and protects private accounts", async () => {
  const { storage } = await import("../server/storage");
  const { finishPlatformLogin } = await import("../server/platform-bridge");
  const admin = (await storage.getUserByUsername("platform_admin_fixture"))!;
  const nonce = randomBytes(32).toString("base64url"),
    url = new URL((await finishPlatformLogin(admin, nonce))!);
  const token = (
    await (
      await post("/api/platform/auth/exchange", {
        code: url.searchParams.get("code"),
        nonce,
      })
    ).json()
  ).token;
  const h = { ...headers, "x-platform-session": token };
  const packageId = (
    await pool.query(
      "INSERT INTO coin_packages(name,coins,price_uzs,is_active) VALUES('Report fixture',100,2000000000,false) RETURNING id",
    )
  ).rows[0].id;
  const ids: string[] = [];
  for (const [status, time] of [
    ["approved", "2024-01-01 19:00:00"],
    ["refunded", "2024-01-02 18:59:59.999999"],
    ["approved", "2024-01-01 18:59:59.999999"],
    ["approved", "2024-01-02 19:00:00"],
    ["rejected", "2024-01-02 10:00:00"],
  ]) {
    const id = randomUUID();
    ids.push(id);
    await pool.query(
      "INSERT INTO payment_orders(id,user_id,package_id,package_name,coins,price_uzs,status,instructions,reviewed_at,expires_at) VALUES($1,$2,$3,'Report fixture',100,2000000000,$4,'{}',$5,now())",
      [id, userId, packageId, status, time],
    );
  }
  await pool.query(
    "INSERT INTO coin_transactions(user_id,amount,type,created_at) VALUES($1,-80,'payment_refund','2024-01-02 10:00:00')",
    [userId],
  );
  const studentHeaders = { ...headers, "x-platform-session": accessToken };
  for (const path of [
    "/api/platform/admin/desk/summary",
    "/api/platform/admin/desk/users",
    "/api/platform/admin/desk/users/" + userId,
    "/api/platform/admin/products/" + productId + "/preview",
  ]) {
    assert.equal(
      (await fetch(base + path, { headers: studentHeaders })).status,
      403,
      path,
    );
  }
  const r = await fetch(
    base + "/api/platform/admin/desk/summary?from=2024-01-02&to=2024-01-02",
    { headers: h },
  );
  assert.equal(r.status, 200, await r.clone().text());
  const report = await r.json();
  assert.equal(report.payment.gross_uzs, "4000000000");
  assert.equal(report.payment.issued_coins, "200");
  assert.equal(
    report.ledger.find((t: any) => t.type === "payment_refund").amount,
    "-80",
  );
  assert.equal(report.cashRefundsTracked, false);
  assert.equal(typeof report.counts.students, "number");
  for (const range of [
    "from=2024-02-30",
    "from=2024-01-03&to=2024-01-02",
    "from=2020-01-01&to=2024-01-01",
  ])
    assert.equal(
      (
        await fetch(base + "/api/platform/admin/desk/summary?" + range, {
          headers: h,
        })
      ).status,
      400,
    );
  const users = await (
    await fetch(base + "/api/platform/admin/desk/users?q=platform_test", {
      headers: h,
    })
  ).json();
  assert.ok(users.users.some((u: any) => u.id === userId));
  assert.equal(users.users[0].password_hash, undefined);
  assert.equal(users.users[0].google_id, undefined);
  const wildcard = await (
    await fetch(base + "/api/platform/admin/desk/users?q=%25", { headers: h })
  ).json();
  assert.equal(wildcard.total, 0);
  const detail = await fetch(
    base + "/api/platform/admin/desk/users/" + userId,
    { headers: h },
  );
  assert.equal(detail.status, 200, await detail.clone().text());
  assert.equal((await detail.json()).user.password_hash, undefined);
  const invalid = await post(
    "/api/platform/admin/desk/validate-lesson",
    { package: {} },
    { "x-platform-session": token },
  );
  assert.equal(invalid.status, 400);
  assert.ok((await invalid.json()).issues.length);
  assert.equal(
    (
      await post(
        "/api/platform/admin/desk/validate-lesson",
        { package: {} },
        { "x-platform-session": accessToken },
      )
    ).status,
    403,
  );
  const preview = await fetch(
    base + "/api/platform/admin/products/" + productId + "/preview",
    { headers: h },
  );
  assert.equal(preview.status, 200, await preview.clone().text());
  assert.match((await preview.json()).youtubeId, /^[\w-]{11}$/);
  await pool.query(
    "DELETE FROM coin_transactions WHERE user_id=$1 AND created_at='2024-01-02 10:00:00'",
    [userId],
  );
  await pool.query("DELETE FROM payment_orders WHERE id=ANY($1::varchar[])", [
    ids,
  ]);
  await pool.query("DELETE FROM coin_packages WHERE id=$1", [packageId]);
});
test("arabictest collections publish free in one step and new tests auto-publish on sync", async () => {
  const { syncProviderCatalog, publishCollection, UNLIMITED_ATTEMPTS } = await import("../server/marketplace");
  process.env.PLATFORM_ARABICTEST_SECRET = randomBytes(32).toString("hex");
  const nativeFetch = globalThis.fetch;
  const item = (sourceId: string, collection: string, extra: any = {}) => ({
    sourceId,
    kind: "test",
    title: sourceId,
    description: "",
    sourceVersion: "v1",
    demoRef: sourceId,
    recommendedMaxAttempts: 2,
    features: { collection, section: "reading", openPractice: false, ...extra },
  });
  let products: any[] = [
    item("test:reading", "milliy"),
    item("test:essay", "milliy", { section: "writing", openPractice: true }),
    item("skill:a1", "daraja"),
  ];
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    if (!url.startsWith("https://arabictestuz.up.railway.app/")) return nativeFetch(input, init);
    if (new URL(url).pathname.endsWith("/catalog")) return Response.json({ products });
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  try {
    assert.equal((await syncProviderCatalog("arabictest")).count, 3);
    const rows = async () =>
      Object.fromEntries(
        (
          await pool.query(
            "SELECT source_id,status,price_coins,duration_days,max_attempts FROM platform_products WHERE provider='arabictest'",
          )
        ).rows.map((r: any) => [r.source_id, r]),
      );
    assert.equal((await rows())["test:reading"].status, "draft");
    const result = await publishCollection("arabictest", "milliy", userId);
    assert.deepEqual(result, { published: 2, skipped: 0, total: 2 });
    const r = await rows();
    assert.equal(r["test:reading"].status, "published");
    assert.equal(r["test:reading"].price_coins, 0);
    assert.equal(r["test:reading"].duration_days, null);
    assert.equal(r["test:reading"].max_attempts, UNLIMITED_ATTEMPTS);
    assert.equal(r["skill:a1"].status, "draft", "boshqa to'plamga tegilmaydi");
    // Avtomatik nashr: yangi kelgan test sinxronlashda o'zi chiqadi.
    await pool.query(
      "INSERT INTO system_settings(key,value) VALUES('collection_autopublish',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [JSON.stringify({ "arabictest:daraja": true })],
    );
    products = [...products, item("skill:b1", "daraja")];
    await syncProviderCatalog("arabictest");
    const after = await rows();
    assert.equal(after["skill:a1"].status, "published");
    assert.equal(after["skill:b1"].status, "published");
    assert.equal(after["test:reading"].status, "published");
  } finally {
    globalThis.fetch = nativeFetch;
    await pool.query("DELETE FROM system_settings WHERE key='collection_autopublish'");
  }
});
test("arabictest one-click sign-in sends the account identity only in service headers and maps results to products", async () => {
  const { syncProviderCatalog } = await import("../server/marketplace");
  process.env.PLATFORM_ARABICTEST_SECRET = randomBytes(32).toString("hex");
  const nativeFetch = globalThis.fetch;
  const calls: { path: string; user: string | null; key: string | null; body?: any }[] = [];
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    if (!url.startsWith("https://arabictestuz.up.railway.app/")) return nativeFetch(input, init);
    const path = new URL(url).pathname.replace("/api/platform/", "");
    const h = new Headers(init?.headers);
    calls.push({ path, user: h.get("x-platform-user"), key: h.get("x-platform-key"), body: init?.body ? JSON.parse(init.body) : undefined });
    if (path === "catalog")
      return Response.json({
        products: [
          {
            sourceId: "test:sso1",
            kind: "test",
            title: "SSO test",
            description: "",
            sourceVersion: "v1",
            demoRef: "test:sso1",
            recommendedMaxAttempts: 2,
            features: { collection: "sso", takeUrl: "https://arabictestuz.up.railway.app/reading-test/sso1", takePath: "/reading-test/sso1" },
          },
        ],
      });
    if (path === "student-sso") return Response.json({ code: "c".repeat(43), expiresIn: 120 });
    if (path === "student-results")
      return Response.json({
        results: [
          { id: "test:a1", testId: "sso1", title: "SSO test", type: "reading", status: "completed", score: 8, maxScore: 10, level: "B1", at: "2026-11-12T10:00:00Z" },
          { id: "test:a2", testId: "zzz", title: "Boshqa", type: "writing", status: "grading", score: null, maxScore: null, level: null, at: "2026-11-11T10:00:00Z" },
        ],
      });
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  try {
    await syncProviderCatalog("arabictest");
    const productId = (
      await pool.query("UPDATE platform_products SET status='published' WHERE provider='arabictest' AND source_id='test:sso1' RETURNING id")
    ).rows[0].id;
    const login = await (await post("/api/platform/auth/password", { username: "platform_test", password })).json();
    const session = { "x-platform-session": login.token };
    assert.equal((await post("/api/platform/arabictest/start", { productId })).status, 401);
    const start = await post(
      "/api/platform/arabictest/start",
      { productId, returnUrl: "https://www.zamonaviytalim.uz/testlar/milliy" },
      session,
    );
    assert.equal(start.status, 200);
    const url = new URL((await start.json()).url);
    assert.equal(url.origin + url.pathname, "https://arabictestuz.up.railway.app/zt-kirish");
    assert.equal(url.searchParams.get("next"), "/reading-test/sso1");
    assert.equal(url.searchParams.get("zt_return"), "https://www.zamonaviytalim.uz/testlar/milliy");
    assert.equal(url.searchParams.get("code"), "c".repeat(43));
    const sso = calls.find((c) => c.path === "student-sso")!;
    assert.equal(sso.user, userId);
    assert.equal(sso.key, process.env.PLATFORM_ARABICTEST_SECRET);
    assert.equal(sso.body.fullName, "Platform test");
    assert.equal(
      (await post("/api/platform/arabictest/start", { productId: "missing" }, session)).status,
      404,
    );
    const results = await fetch(base + "/api/platform/arabictest/results", { headers: { ...headers, ...session } });
    assert.equal(results.status, 200);
    const list = (await results.json()).results;
    assert.equal(list.length, 2);
    assert.deepEqual(
      { score: list[0].score, maxScore: list[0].maxScore, productId: list[0].productId, status: list[0].status },
      { score: 8, maxScore: 10, productId, status: "completed" },
    );
    assert.equal(list[1].status, "grading");
    assert.equal(list[1].productId, null);
    assert.equal(calls.find((c) => c.path === "student-results")!.user, userId);
  } finally {
    globalThis.fetch = nativeFetch;
  }
});
test("mini-tests list, hide answers, check on the server and never trigger paid audio generation", async () => {
  const { resetMiniTestCache, weekStart } = await import("../server/mini-tests");
  resetMiniTestCache();
  process.env.PLATFORM_OBHAVO_SECRET = randomBytes(32).toString("hex");
  const nativeFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    if (!url.startsWith("https://web-production-d1f0.up.railway.app/")) return nativeFetch(input, init);
    const path = new URL(url).pathname;
    seen.push(path + (new Headers(init?.headers).get("x-platform-key") === process.env.PLATFORM_OBHAVO_SECRET ? "#key" : ""));
    if (path === "/api/platform/mini-tests")
      return Response.json({
        tests: [
          { id: "l1", type: "listening", level: "A1A2", titleAr: "ع", titleUz: "Tinglash", testDate: "2026-11-12", hasAudio: true },
          { id: "l2", type: "listening", level: "B1B2", titleAr: "ع", titleUz: "Audiosiz", testDate: "2026-11-10", hasAudio: false },
          { id: "r1", type: "reading", level: "B1B2", titleAr: "ع", titleUz: "O'qish", testDate: "2026-11-03", hasAudio: false },
          { id: "../x", type: "reading", level: "A1A2", titleAr: "", titleUz: "", testDate: "2026-11-01" },
        ],
      });
    if (path === "/api/platform/mini-tests/r1")
      return Response.json({
        test: {
          id: "r1",
          type: "reading",
          level: "B1B2",
          paragraphsAr: ["نص"],
          questions: [{ question: "س", options: ["a", "b", "c", "d"], correctIndex: 3, explanation: "izoh" }],
        },
      });
    if (path === "/api/tests/l1/audio") return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "audio/mpeg" } });
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  try {
    assert.equal(weekStart("2026-11-13"), "2026-11-09");
    assert.equal(weekStart("2026-11-09"), "2026-11-09");
    assert.equal(weekStart("2026-11-08"), "2026-11-02");
    const list = await (await fetch(base + "/api/platform/mini/tests", { headers })).json();
    assert.equal(list.tests.length, 3, "noto'g'ri identifikatorli test tashlab yuboriladi");
    assert.equal(list.latestWeek, "2026-11-09");
    assert.deepEqual(list.tests.map((t: any) => t.isNew), [true, true, false]);
    const one = await (await fetch(base + "/api/platform/mini/tests/r1", { headers })).json();
    assert.equal(one.test.questions[0].correctIndex, undefined);
    assert.equal(one.test.questions[0].explanation, undefined);
    const wrong = await (await post("/api/platform/mini/tests/r1/check", { question: 0, choice: 1 })).json();
    assert.deepEqual(wrong, { correct: false, correctIndex: 3, explanation: "izoh" });
    assert.equal((await (await post("/api/platform/mini/tests/r1/check", { question: 0, choice: 3 })).json()).correct, true);
    assert.equal((await post("/api/platform/mini/tests/r1/check", { question: 5, choice: 0 })).status, 400);
    const audio = await fetch(base + "/api/platform/mini/tests/l1/audio", { headers });
    assert.equal(audio.status, 200);
    assert.deepEqual([...new Uint8Array(await audio.arrayBuffer())], [1, 2, 3]);
    assert.equal((await fetch(base + "/api/platform/mini/tests/l2/audio", { headers })).status, 404);
    assert.equal(seen.filter((p) => p.startsWith("/api/tests/l2")).length, 0, "audiosiz test uchun ovoz yaratilmaydi");
    assert.ok(seen.includes("/api/platform/mini-tests#key"));
    assert.equal((await fetch(base + "/api/platform/mini/tests/..%2Fx", { headers })).status, 404);
  } finally {
    globalThis.fetch = nativeFetch;
    resetMiniTestCache();
  }
});
test("mini-test folders track new tests per student and queue one Telegram message for linked subscribers", async () => {
  const { resetMiniTestCache, recordNewTests, folderMatches, folderTitle } = await import("../server/mini-tests");
  const { miniTestsMessage } = await import("../server/payment-bot");
  resetMiniTestCache();
  process.env.PLATFORM_OBHAVO_SECRET = randomBytes(32).toString("hex");
  await pool.query("DELETE FROM mini_known_tests");
  const nativeFetch = globalThis.fetch;
  const t = (id: string, type: string, level: string) => ({ id, type, level, titleAr: "ع", titleUz: "Test " + id, testDate: "2026-11-12", hasAudio: true });
  let tests = [t("a1", "listening", "A1A2"), t("b1", "reading", "B1B2")];
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    if (!url.startsWith("https://web-production-d1f0.up.railway.app/")) return nativeFetch(input, init);
    return Response.json({ tests });
  }) as typeof fetch;
  try {
    assert.equal(folderMatches("A1A2-listening", { type: "listening", level: "A1A2" }), true);
    assert.equal(folderMatches("A1A2-listening", { type: "reading", level: "A1A2" }), false);
    assert.equal(folderMatches("reading", { type: "reading", level: "B1B2" }), true);
    assert.equal(folderTitle("B1B2-reading"), "B1/B2 · O‘qish");
    const login = await (await post("/api/platform/auth/password", { username: "platform_test", password })).json();
    const session = { ...headers, "x-platform-session": login.token };
    assert.equal((await fetch(base + "/api/platform/mini/folders", { headers })).status, 401);
    // Birinchi sinxronlash: mavjud testlar eski hisoblanadi, xabar yuborilmaydi.
    await (await fetch(base + "/api/platform/mini/tests", { headers })).json();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM mini_known_tests")).rows[0].n, 2);
    assert.equal((await post("/api/platform/mini/folders", { folder: "../x" }, session)).status, 400);
    assert.equal((await post("/api/platform/mini/folders", { folder: "A1A2-listening" }, session)).status, 200);
    assert.equal((await post("/api/platform/mini/folders", { folder: "A1A2-listening" }, session)).status, 200, "takror qo'shish xato bermaydi");
    await pool.query("INSERT INTO telegram_bot_links(user_id,telegram_user_id,chat_id) VALUES($1,'777001','777001') ON CONFLICT DO NOTHING", [userId]);
    let view = await (await fetch(base + "/api/platform/mini/folders", { headers: session })).json();
    assert.equal(view.folders.length, 1);
    assert.deepEqual([view.folders[0].total, view.folders[0].fresh, view.fresh, view.telegramLinked], [1, 0, 0, true]);
    // Yangi testlar keldi: biri papkaga mos, biri emas.
    await new Promise((r) => setTimeout(r, 20));
    tests = [...tests, t("a2", "listening", "A1A2"), t("b2", "reading", "B1B2")];
    resetMiniTestCache();
    await fetch(base + "/api/platform/mini/tests", { headers });
    await new Promise((r) => setTimeout(r, 80));
    view = await (await fetch(base + "/api/platform/mini/folders", { headers: session })).json();
    assert.deepEqual([view.folders[0].total, view.folders[0].fresh, view.folders[0].freshIds[0], view.fresh], [2, 1, "a2", 1]);
    const queued = (await pool.query("SELECT payload FROM notification_outbox WHERE kind='mini_new_tests'")).rows;
    assert.equal(queued.length, 1);
    assert.equal(queued[0].payload.count, 1);
    assert.match(miniTestsMessage(queued[0].payload), /1 ta yangi test[\s\S]*Test a2 \(Tinglash, A1\/A2\)/);
    // Qayta sinxronlash yangi xabar qo'shmaydi.
    assert.deepEqual(await recordNewTests(tests as any), []);
    assert.equal((await post("/api/platform/mini/folders/A1A2-listening/seen", {}, session)).status, 200);
    view = await (await fetch(base + "/api/platform/mini/folders", { headers: session })).json();
    assert.equal(view.fresh, 0);
    const del = await fetch(base + "/api/platform/mini/folders/A1A2-listening", { method: "DELETE", headers: session, body: "{}" });
    assert.equal(del.status, 200);
    assert.equal((await (await fetch(base + "/api/platform/mini/folders", { headers: session })).json()).folders.length, 0);
  } finally {
    globalThis.fetch = nativeFetch;
    resetMiniTestCache();
    await pool.query("DELETE FROM notification_outbox WHERE kind='mini_new_tests'");
    await pool.query("DELETE FROM telegram_bot_links WHERE user_id=$1", [userId]);
  }
});
test("classroom: invite, approval, scheduled unlock, shuffled quiz with hidden answers, retake limit and ranking", async () => {
  const { hashPassword } = await import("../server/auth");
  const adminPass = randomBytes(24).toString("hex");
  await pool.query(
    "INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES('Teacher','cls_teacher',$1,true,'admin')",
    [hashPassword(adminPass)],
  );
  const adminLogin = await (await post("/api/platform/auth/password", { username: "cls_teacher", password: adminPass })).json();
  const T = { "x-platform-session": adminLogin.token };
  const studentLogin = await (await post("/api/platform/auth/password", { username: "platform_test", password })).json();
  const S = { "x-platform-session": studentLogin.token };
  const get = async (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });

  assert.equal((await call("/admin/courses", { title: "A1" }, S)).status, 403, "o'quvchi kurs yarata olmaydi");
  const course = (await (await call("/admin/courses", { title: "A1 arab tili", level: "A1" }, T)).json()).course;
  const l1 = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T)).json()).lesson;
  const l2 = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "2-dars" }, T)).json()).lesson;
  assert.equal(l2.position, 2);
  assert.equal((await call(`/admin/lessons/${l1.id}/quiz`, { questions: [{ q: "س1", options: ["a", "b"], correct: 5 }] }, T, "PUT")).status, 400);
  const questions = [
    { q: "ما اسمك؟", options: ["أحمد", "كتاب", "قلم"], correct: 0, explanation: "Ism so'raladi" },
    { q: "أين البيت؟", options: ["هناك", "أمس"], correct: 0 },
  ];
  assert.equal((await call(`/admin/lessons/${l1.id}/quiz`, { questions, maxAttempts: 2 }, T, "PUT")).status, 200);
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "1-guruh" }, T)).json()).group;
  const past = new Date(Date.now() - 3600e3).toISOString(), future = new Date(Date.now() + 86400e3).toISOString();
  await call(`/admin/groups/${group.id}/schedule`, { items: [{ lessonId: l1.id, opensAt: past, dueAt: future }, { lessonId: l2.id, opensAt: past, dueAt: null }] }, T, "PUT");

  // Taklif havolasi: ochiq ma'lumot, qo'shilish tasdiqni kutadi.
  const invite = await (await get(`/invite/${group.invite_code}`, {})).json();
  assert.equal(invite.group.name, "1-guruh");
  assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: "+998 90 123 45 67", name: "Aziza", agreement: await agreement() }, {})).status, 401);
  assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: "12", name: "Aziza", agreement: await agreement() }, S)).status, 400);
  const joined = await (await call(`/invite/${group.invite_code}/join`, { phone: "+998 90 123 45 67", name: "Aziza", agreement: await agreement() }, S)).json();
  assert.equal(joined.status, "pending");
  assert.equal((await get(`/groups/${group.id}/lessons`, S)).status, 403);
  assert.equal((await call(`/admin/groups/${group.id}/members/${userId}`, { action: "approve" }, T)).status, 200);
  assert.equal((await (await get("/my", S)).json()).groups[0].status, "active");

  let lessons = (await (await get(`/groups/${group.id}/lessons`, S)).json()).lessons;
  assert.deepEqual(lessons.map((l: any) => [l.unlocked, l.reason]), [[true, "open"], [false, "previous"]]);
  assert.equal((await get(`/groups/${group.id}/lessons/${l2.id}`, S)).status, 403);

  // 1-urinish: savollarda to'g'ri javob yo'q; xato javob → javoblar ochilmaydi.
  const a1 = await (await call(`/groups/${group.id}/lessons/${l1.id}/attempts`, {}, S)).json();
  assert.equal(a1.questions.length, 2);
  assert.equal(JSON.stringify(a1.questions).includes("correct"), false);
  const layout1 = (await pool.query("SELECT layout FROM cls_attempts WHERE id=$1", [a1.attemptId])).rows[0].layout;
  const wrong = layout1.map((l: any) => l.o.findIndex((orig: number) => orig !== questions[l.q].correct));
  const r1 = await (await call(`/attempts/${a1.attemptId}/submit`, { answers: wrong }, S)).json();
  assert.deepEqual([r1.percent, r1.passed, r1.review], [0, false, null]);
  assert.equal((await call(`/attempts/${a1.attemptId}/submit`, { answers: wrong }, S)).status, 409);

  // 2-urinish: to'g'ri → o'tdi, izohlar ko'rinadi, keyingi dars ochildi.
  const a2 = await (await call(`/groups/${group.id}/lessons/${l1.id}/attempts`, {}, S)).json();
  const layout2 = (await pool.query("SELECT layout FROM cls_attempts WHERE id=$1", [a2.attemptId])).rows[0].layout;
  const right = layout2.map((l: any) => l.o.indexOf(questions[l.q].correct));
  const r2 = await (await call(`/attempts/${a2.attemptId}/submit`, { answers: right }, S)).json();
  // Hisobli urinishda javoblar ko'rsatilmaydi; tabrik va keyingi topshiriq ochildi.
  assert.deepEqual([r2.percent, r2.passed, r2.review, r2.passedNow, r2.nextOpen, r2.counted, r2.left], [100, true, null, true, true, 2, r2.attemptsMax - 2]);
  assert.equal((await call(`/groups/${group.id}/lessons/${l1.id}/attempts`, {}, S)).status, 200, "o‘tgandan keyin mashq uchun qayta ishlash mumkin");
  lessons = (await (await get(`/groups/${group.id}/lessons`, S)).json()).lessons;
  assert.deepEqual(lessons.map((l: any) => l.unlocked), [true, true]);

  const home = await (await get(`/groups/${group.id}/home`, S)).json();
  assert.equal(home.progress.done, 2);
  const results = await (await get(`/groups/${group.id}/results`, S)).json();
  assert.deepEqual([results.me.rank, results.me.points, results.leaderboard[0].me], [1, 100, true]);
  const book = await (await get(`/admin/groups/${group.id}/gradebook`, T)).json();
  assert.equal(book.cells.find((c: any) => c.user_id === userId).value, 100);

  // Avtomatik jadval: dushanbadan, dush/chor/juma kunlari.
  const auto = await (await call(`/admin/groups/${group.id}/schedule`, { auto: { startDate: "2026-11-16", weekdays: [1, 3, 5], openTime: "09:00", dueHours: 48 } }, T, "PUT")).json();
  assert.deepEqual(auto.items.map((i: any) => i.opensAt), ["2026-11-16T04:00:00.000Z", "2026-11-18T04:00:00.000Z"]);
  assert.equal((await call(`/admin/lessons/${l1.id}`, {}, T, "DELETE")).status, 409, "natijasi bor dars o'chmaydi");
});

test("classroom live: chat permissions, Zoom join and recording import, recitation AI check and notifications", async () => {
  const { hashPassword } = await import("../server/auth");
  const { createHmac } = await import("node:crypto");
  const { Readable } = await import("node:stream");
  const { setZoomTransport } = await import("../server/classroom-zoom");
  const { setClassStore } = await import("../server/class-storage");
  const { setTranscriber, compareRecitation } = await import("../server/classroom-tasks");
  const { setPushSender, processClassNotices, quietDelaySeconds } = await import("../server/classroom-notify");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    const id = (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id;
    return { h: { "x-platform-session": login.token }, id };
  };
  const T = await mk("live_teacher", "admin"), S = await mk("live_student"), P = await mk("live_peer");
  const get = async (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });

  const course = (await (await call("/admin/courses", { title: "Jonli kurs" }, T.h)).json()).course;
  const lesson = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "Yodlash darsi" }, T.h)).json()).lesson;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Kechki guruh" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true }, T.h, "PATCH");
  await call(`/admin/groups/${group.id}/schedule`, { items: [{ lessonId: lesson.id, opensAt: new Date(Date.now() - 60000).toISOString(), dueAt: null }] }, T.h, "PUT");
  for (const u of [S, P]) assert.equal((await (await call(`/invite/${group.invite_code}/join`, { phone: u === S ? "+998901112233" : "+998901112244", name: u === S ? "Ali" : "Vali", agreement: await agreement() }, u.h)).json()).status, "active");

  /* ---------- Chat ---------- */
  const outbox = async () => (await pool.query("SELECT payload FROM notification_outbox WHERE kind='class_notice'")).rows.map((r: any) => r.payload);
  const before = (await outbox()).length;
  assert.equal((await call(`/groups/${group.id}/chat`, { body: "Assalomu alaykum" }, S.h)).status, 200);
  assert.equal((await outbox()).length, before, "o'quvchining guruh xabari hammaga bildirishnoma yubormaydi");
  const tmsg = (await (await call(`/groups/${group.id}/chat`, { body: "Bugun soat 19:00 da dars" }, T.h)).json()).message;
  assert.equal(tmsg.teacher, true);
  assert.deepEqual((await outbox()).slice(before).map((p: any) => p.userId).sort(), [S.id, P.id].sort());
  assert.equal((await (await get(`/groups/${group.id}/chat/unread`, P.h)).json()).unread, 2);
  const feed = await (await get(`/groups/${group.id}/chat`, P.h)).json();
  assert.deepEqual(feed.messages.map((m: any) => m.body), ["Assalomu alaykum", "Bugun soat 19:00 da dars"]);
  assert.equal((await (await get(`/groups/${group.id}/chat/unread`, P.h)).json()).unread, 0);
  assert.equal((await (await get(`/groups/${group.id}/chat?after=${tmsg.id}`, P.h)).json()).messages.length, 0);

  /* reaksiya, tahrirlash va o'zgarishlarni boshqalarga yetkazish */
  const t0 = feed.serverTime;
  assert.ok(t0, "serverTime qaytadi");
  assert.equal((await call(`/messages/${tmsg.id}/react`, { emoji: "🙈" }, S.h)).status, 400, "ro'yxatda yo'q emoji");
  let rx = (await (await call(`/messages/${tmsg.id}/react`, { emoji: "👍" }, S.h)).json()).message;
  assert.deepEqual(rx.reactions.map((r: any) => [r.emoji, r.count, r.mine]), [["👍", 1, true]]);
  await call(`/messages/${tmsg.id}/react`, { emoji: "👍" }, P.h);
  rx = (await (await call(`/messages/${tmsg.id}/react`, { emoji: "❤️" }, S.h)).json()).message;
  assert.deepEqual(rx.reactions.map((r: any) => [r.emoji, r.count, r.mine]), [["👍", 1, false], ["❤️", 1, true]], "bitta kishi — bitta reaksiya");
  const smsg = feed.messages[0];
  assert.equal((await call(`/messages/${smsg.id}`, { body: "O'zgartirdim" }, P.h, "PATCH")).status, 403, "boshqaning xabarini tahrirlab bo'lmaydi");
  const edited = (await (await call(`/messages/${smsg.id}`, { body: "Assalomu alaykum, ustoz!" }, S.h, "PATCH")).json()).message;
  assert.equal(edited.edited, true);
  const upd = await (await get(`/groups/${group.id}/chat?after=${tmsg.id}&since=${encodeURIComponent(t0)}`, P.h)).json();
  assert.equal(upd.messages.length, 0);
  assert.deepEqual(upd.updates.map((m: any) => m.id).sort(), [smsg.id, tmsg.id].sort(), "o'zgargan eski xabarlar keladi");
  assert.equal(upd.updates.find((m: any) => m.id === smsg.id).body, "Assalomu alaykum, ustoz!");
  assert.equal((await call(`/messages/${tmsg.id}/react`, { emoji: null }, P.h)).status, 200);
  await pool.query("UPDATE cls_messages SET created_at=now()-interval '3 days' WHERE id=$1", [smsg.id]);
  assert.equal((await call(`/messages/${smsg.id}`, { body: "Kech" }, S.h, "PATCH")).status, 400, "48 soatdan keyin tahrirlab bo'lmaydi");

  assert.equal((await call(`/groups/${group.id}/chat`, { body: "Salom", to: P.id }, S.h)).status, 403, "guruhdoshga yozish yopiq");
  assert.equal((await call(`/groups/${group.id}/chat`, { body: "Ustoz, savol bor", to: T.id }, S.h)).status, 200);
  const threads = await (await get(`/groups/${group.id}/chat/threads`, S.h)).json();
  assert.deepEqual(threads.people.map((p: any) => [p.name, p.teacher]), [["live_teacher", true]]);
  const tThreads = await (await get(`/groups/${group.id}/chat/threads`, T.h)).json();
  assert.equal(tThreads.people.find((p: any) => p.userId === S.id).unread, 1);

  await call(`/admin/groups/${group.id}`, { allowPeerDm: true }, T.h, "PATCH");
  const dm = (await (await call(`/groups/${group.id}/chat`, { body: "Salom, Vali", to: P.id }, S.h)).json()).message;
  assert.equal((await (await get(`/groups/${group.id}/chat?with=${S.id}`, P.h)).json()).messages[0].body, "Salom, Vali");
  assert.equal((await get(`/groups/${group.id}/chat?with=${S.id}`, T.h)).status, 200);
  assert.equal((await (await get(`/groups/${group.id}/chat?with=${S.id}`, T.h)).json()).messages.length, 1, "o'qituvchi faqat o'z suhbatini ko'radi");
  assert.equal((await call(`/messages/${dm.id}/report`, {}, P.h)).status, 200);
  assert.equal((await call(`/groups/${group.id}/block`, { userId: S.id, blocked: true }, P.h)).status, 200);
  assert.equal((await call(`/groups/${group.id}/chat`, { body: "Yana salom", to: P.id }, S.h)).status, 403, "bloklangan");
  assert.equal((await call(`/groups/${group.id}/block`, { userId: T.id, blocked: true }, P.h)).status, 400);
  const reports = await (await get(`/groups/${group.id}/chat/reports`, T.h)).json();
  assert.deepEqual(reports.reports.map((r: any) => [r.body, r.reports]), [["Salom, Vali", 1]]);
  assert.equal((await get(`/groups/${group.id}/chat/reports`, S.h)).status, 403);
  assert.equal((await call(`/messages/${tmsg.id}`, {}, S.h, "DELETE")).status, 403);
  assert.equal((await call(`/messages/${dm.id}`, {}, T.h, "DELETE", {})).status, 200);
  // O'qituvchi o'chirgan xabar o'quvchilarga umuman ko'rinmaydi: na ro'yxatda, na suhbatlar ro'yxatidagi oxirgi xabarda.
  const beforeDel = new Date(Date.now() - 60_000).toISOString();
  assert.equal((await (await get(`/groups/${group.id}/chat?with=${P.id}`, S.h)).json()).messages.some((m: any) => m.id === dm.id), false);
  assert.equal((await (await get(`/groups/${group.id}/chat?with=${S.id}`, P.h)).json()).messages.some((m: any) => m.id === dm.id), false);
  const goneUpd = (await (await get(`/groups/${group.id}/chat?with=${S.id}&after=${dm.id}&since=${encodeURIComponent(beforeDel)}`, P.h)).json()).updates;
  assert.deepEqual(goneUpd.find((u: any) => u.id === dm.id), { id: dm.id, gone: true }, "ochiq oynadan jimgina olib tashlanadi, matnsiz");
  const thr0 = await (await get(`/groups/${group.id}/chat/threads`, P.h)).json();
  assert.notEqual(thr0.people.find((t: any) => t.userId === S.id)?.last?.id, dm.id);
  // Guruh chatida ham: o'qituvchi o'chirsa — o'quvchilarda yo'q, o'qituvchida «o'chirilgan» belgisi bilan.
  const gm = (await (await call(`/groups/${group.id}/chat`, { body: "Guruhdagi xato xabar" }, T.h)).json()).message;
  assert.equal((await call(`/messages/${gm.id}`, {}, T.h, "DELETE", {})).status, 200);
  assert.equal((await (await get(`/groups/${group.id}/chat`, S.h)).json()).messages.some((m: any) => m.id === gm.id), false);
  assert.notEqual((await (await get(`/groups/${group.id}/chat/threads`, S.h)).json()).group.last?.id, gm.id);
  assert.equal((await (await get(`/groups/${group.id}/chat`, T.h)).json()).messages.find((m: any) => m.id === gm.id)?.kept, true);
  // O'quvchi o'z xabarini o'chirsa ham o'qituvchi asl matnini «o'chirilgan» belgisi bilan ko'radi; o'quvchida esa yo'qoladi.
  const sq = (await (await call(`/groups/${group.id}/chat`, { body: "O'chiriladigan savol", to: T.id }, S.h)).json()).message;
  assert.equal((await call(`/messages/${sq.id}`, {}, S.h, "DELETE", {})).status, 200);
  const tView = (await (await get(`/groups/${group.id}/chat?with=${S.id}`, T.h)).json()).messages.find((m: any) => m.id === sq.id);
  assert.deepEqual([tView.deleted, tView.kept, tView.body], [true, true, "O'chiriladigan savol"]);
  assert.equal((await (await get(`/groups/${group.id}/chat?with=${T.id}`, S.h)).json()).messages.some((m: any) => m.id === sq.id), false);
  await call(`/admin/groups/${group.id}/members/${S.id}`, { action: "mute", hours: 1 }, T.h);
  const muted = await call(`/groups/${group.id}/chat`, { body: "?" }, S.h);
  assert.equal(muted.status, 403);
  assert.equal((await (await get(`/groups/${group.id}/chat`, S.h)).json()).canSend, false);
  await call(`/admin/groups/${group.id}/members/${S.id}`, { action: "unmute" }, T.h);

  /* ---------- Zoom ---------- */
  Object.assign(process.env, { ZOOM_ACCOUNT_ID: "acc", ZOOM_CLIENT_ID: "cid", ZOOM_CLIENT_SECRET: "csecret", ZOOM_SDK_KEY: "sdkkey", ZOOM_SDK_SECRET: "sdksecret", ZOOM_WEBHOOK_SECRET: "whsecret" });
  const zoomCalls: string[] = [];
  let meetingNo = 900000000;
  setZoomTransport({
    api: async (method, path, body: any) => {
      zoomCalls.push(`${method} ${path}`);
      if (method === "POST" && path === "/users/me/meetings") {
        assert.equal(body.settings.auto_recording, "cloud");
        return { id: ++meetingNo, password: body.password, join_url: `https://zoom.us/j/${meetingNo}` };
      }
      if (path.startsWith("/users/me/token")) return { token: "zak-token" };
      return {};
    },
    download: async () => ({ stream: Readable.from([Buffer.from("MP4DATA")]), length: 7, type: "video/mp4" }),
  });
  const blobs = new Map<string, Buffer>();
  setClassStore({
    put: async (k, d) => void blobs.set(k, d),
    get: async (k) => (blobs.has(k) ? { data: blobs.get(k)!, mime: "audio/webm" } : null),
    remove: async (k) => void blobs.delete(k),
    putStream: async (k, stream) => {
      const parts: Buffer[] = [];
      for await (const c of stream) parts.push(Buffer.from(c));
      blobs.set(k, Buffer.concat(parts));
    },
    url: (k) => `https://bucket.example/${k}?signed`,
  });
  const later = (await (await call(`/admin/groups/${group.id}/live`, { title: "Kelasi dars", startsAt: new Date(Date.now() + 2 * 3600e3).toISOString(), durationMinutes: 60 }, T.h)).json()).session;
  assert.equal((await call(`/live/${later.id}/join`, {}, S.h)).status, 409, "15 daqiqadan oldin kirib bo'lmaydi");
  const now = (await (await call(`/admin/groups/${group.id}/live`, { title: "Hozirgi dars", startsAt: new Date(Date.now() + 5 * 60000).toISOString(), durationMinutes: 45, lessonId: lesson.id }, T.h)).json()).session;
  const join = await (await call(`/live/${now.id}/join`, {}, S.h)).json();
  const [h, b, sig] = join.signature.split(".");
  assert.equal(createHmac("sha256", "sdksecret").update(`${h}.${b}`).digest("base64url"), sig);
  const claims = JSON.parse(Buffer.from(b, "base64url").toString());
  assert.deepEqual([claims.appKey, claims.mn, claims.role], ["sdkkey", join.meetingNumber, 0]);
  assert.equal(join.userName, "Ali");
  assert.equal((await call(`/live/${now.id}/join`, {}, { "x-platform-session": "bad" })).status, 401);
  const start = await (await call(`/admin/live/${now.id}/start`, {}, T.h)).json();
  assert.deepEqual([start.zak, JSON.parse(Buffer.from(start.signature.split(".")[1], "base64url").toString()).role, start.sessionId], ["zak-token", 1, now.id]);
  assert.ok(zoomCalls.includes(`PATCH /meetings/${start.meetingNumber}`), "kirganda mikrofon o'chiq — eski uchrashuvlarda ham");
  /* savol-javob: yozuv pauza va davom */
  assert.deepEqual(await (await call(`/admin/live/${now.id}/qa`, { on: true }, T.h)).json(), { recording: "paused" });
  assert.deepEqual(await (await call(`/admin/live/${now.id}/qa`, { on: false }, T.h)).json(), { recording: "recording" });
  assert.ok(zoomCalls.includes(`PATCH /live_meetings/${start.meetingNumber}/events`));
  assert.equal((await call(`/admin/live/${now.id}/qa`, { on: true }, S.h)).status, 403);
  const listed = await (await get(`/groups/${group.id}/live`, P.h)).json();
  assert.deepEqual(listed.upcoming.map((s: any) => [s.title, s.canJoin]), [["Hozirgi dars", true], ["Kelasi dars", false]]);
  /* tayyor video dars (jonli darsi yo'q) «O'tgan darslar»da ham chiqadi; jonli darsi bor dars takrorlanmaydi */
  {
    const vl = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "4-dars. Video" }, T.h)).json()).lesson;
    await pool.query("UPDATE cls_lessons SET source_key='vid-test-4' WHERE id=$1", [vl.id]);
    await pool.query("INSERT INTO cls_video_files(source_key,storage_key,mime,size,sha) VALUES('vid-test-4','class/video/x.mp4','video/mp4',10,'abc') ON CONFLICT DO NOTHING");
    await pool.query("UPDATE cls_lessons SET source_key='vid-test-1' WHERE id=$1", [lesson.id]);
    await pool.query("INSERT INTO cls_video_files(source_key,storage_key,mime,size,sha) VALUES('vid-test-1','class/video/y.mp4','video/mp4',10,'abd') ON CONFLICT DO NOTHING");
    await call(`/admin/groups/${group.id}/schedule`, { items: [{ lessonId: lesson.id, opensAt: new Date(Date.now() - 60000).toISOString(), dueAt: null }, { lessonId: vl.id, opensAt: new Date(Date.now() - 3600e3).toISOString(), dueAt: null }] }, T.h, "PUT");
    const l2 = await (await get(`/groups/${group.id}/live`, P.h)).json();
    assert.deepEqual(l2.videoLessons.map((x: any) => [x.lessonId, x.title]), [[vl.id, "4-dars. Video"]]);
    // jonli dars o'rnidagi tayyor video dars — sanasi kelganda ochiq, oldingi dars testidan o'tish shart emas
    const ls = await (await get(`/groups/${group.id}/lessons`, P.h)).json();
    const v4 = (ls.lessons || ls).find((x: any) => x.id === vl.id);
    assert.equal(v4.unlocked, true, JSON.stringify(v4));
    await pool.query("UPDATE cls_lessons SET source_key=NULL WHERE id=$1", [lesson.id]);
  }
  /* eslatmalar: 1 soat, 30 va 15 daqiqa oldin — har biri bir marta */
  {
    const { remindLiveSessions } = await import("../server/classroom-notify");
    const titles = async (id: string) =>
      (await pool.query("SELECT DISTINCT ON (payload->>'title') payload->>'title' AS t, id FROM notification_outbox WHERE kind='class_notice' AND reference_id LIKE $1 ORDER BY payload->>'title', id", [`remind-%-${id}:%`])).rows.map((r: any) => r.t);
    await remindLiveSessions();
    assert.deepEqual(await titles(now.id), ["Jonli darsga 15 daqiqa qoldi"]);
    await pool.query("UPDATE cls_live_sessions SET starts_at=now()+interval '45 minutes' WHERE id=$1", [later.id]);
    await remindLiveSessions();
    await pool.query("UPDATE cls_live_sessions SET starts_at=now()+interval '25 minutes' WHERE id=$1", [later.id]);
    await remindLiveSessions();
    await remindLiveSessions();
    assert.deepEqual((await titles(later.id)).filter((t: string) => !t.startsWith("Bugun")), ["Jonli darsga 1 soat qoldi", "Jonli darsga 30 daqiqa qoldi"], "har bosqich bir marta");
    assert.deepEqual(await titles(now.id), ["Jonli darsga 15 daqiqa qoldi"], "qayta yuborilmaydi");
    await pool.query("UPDATE cls_live_sessions SET starts_at=now()+interval '2 hours' WHERE id=$1", [later.id]);
  }
  const att = await (await get(`/admin/live/${now.id}/attendance`, T.h)).json();
  assert.deepEqual(att.people.filter((p: any) => p.joined_at).map((p: any) => p.name), ["Ali"]);

  const hook = async (payload: any, valid = true) => {
    const raw = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = "v0=" + createHmac("sha256", valid ? "whsecret" : "nope").update(`v0:${ts}:${raw}`).digest("hex");
    return fetch(base + "/api/zoom/webhook", { method: "POST", headers: { "Content-Type": "application/json", "x-zm-request-timestamp": ts, "x-zm-signature": signature }, body: raw });
  };
  const validation = await (await hook({ event: "endpoint.url_validation", payload: { plainToken: "abc" } }, false)).json();
  assert.equal(validation.encryptedToken, createHmac("sha256", "whsecret").update("abc").digest("hex"));
  assert.equal((await hook({ event: "meeting.started", payload: { object: { id: join.meetingNumber } } }, false)).status, 401);
  await hook({ event: "meeting.started", payload: { object: { id: Number(join.meetingNumber), uuid: "u/1==" } } });
  assert.equal((await pool.query("SELECT status FROM cls_live_sessions WHERE id=$1", [now.id])).rows[0].status, "live");
  await hook({ event: "meeting.ended", payload: { object: { id: Number(join.meetingNumber), uuid: "u/1==" } } });
  await hook({
    event: "recording.completed",
    download_token: "dl",
    payload: { object: { id: Number(join.meetingNumber), uuid: "u/1==", recording_files: [{ file_type: "M4A", download_url: "https://zoom/a" }, { file_type: "MP4", recording_type: "active_speaker", download_url: "https://zoom/v", file_size: 7 }] } },
  });
  for (let i = 0; i < 100 && !zoomCalls.some((c) => c.endsWith("recordings?action=trash")); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await pool.query("SELECT recording_state FROM cls_live_sessions WHERE id=$1", [now.id])).rows[0].recording_state, "ready");
  assert.equal(blobs.get(`class/recordings/${group.id}/${now.id}.mp4`)?.toString(), "MP4DATA");
  assert.ok(zoomCalls.includes("DELETE /meetings/u%2F1%3D%3D/recordings?action=trash"), "Zoom nusxasi savatga");
  // Dars tugagach yozuvni guruhning har bir o'quvchisi ko'radi: kirmagan (P) ham — avval yozuv, keyin topshiriqlar.
  assert.equal((await fetch(base + `/api/platform/class/live/${now.id}/recording`, { headers: { ...headers, ...P.h } })).status, 200);
  const rec = await (await get(`/live/${now.id}/recording`, S.h)).json();
  assert.match(rec.url, /^https:\/\/bucket\.example\/class\/recordings\//);
  assert.equal((await call(`/admin/live/${later.id}`, {}, T.h, "DELETE", {})).status, 200);
  assert.ok(zoomCalls.includes(`DELETE /meetings/${meetingNo - 1}`));

  /* ---------- Yodlash vazifasi ---------- */
  const text = "بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ الْحَمْدُ لِلَّهِ";
  assert.deepEqual(compareRecitation(text, "بسم الله الرحمن الرحيم الحمد لله").percent, 100);
  assert.equal(compareRecitation(text, "بسم الله الرحيم الحمد لله").percent, 83);
  const task = (await (await call(`/admin/lessons/${lesson.id}/tasks`, { title: "Basmalani yodlang", textAr: text, maxSeconds: 60, maxScore: 10 }, T.h)).json()).task;
  assert.equal((await call(`/admin/groups/${group.id}`, { cameraStrict: true }, T.h, "PATCH")).status, 200, "qat'iy kamera rejimi");
  assert.deepEqual([task.proctor, task.pass_percent], ["required", 80]);
  const words = (list: string[], gapAfter = -1) => {
    let t = 0;
    return list.map((word, i) => ({ word, start: (t += i === gapAfter + 1 && gapAfter >= 0 ? 3.5 : 0.2), end: (t += 0.5) }));
  };
  setTranscriber(async () => ({ text: "بسم الله الرحيم الحمد لله", words: words(["بسم", "الله", "الرحيم", "الحمد", "لله"], 2) }));
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), randomBytes(400)]);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(300)]);
  const good = { enabled: true, supported: true, duration: 12, awaySeconds: 1.6, noFaceSeconds: 0, multiSeconds: 0, events: [{ t: 4, kind: "side", seconds: 1.6 }] };
  const submit = (extra: any) => call(`/groups/${group.id}/tasks/${task.id}/submit`, { audio: webm.toString("base64"), mime: "audio/webm", seconds: 12, ...extra }, S.h);
  assert.equal((await call(`/groups/${group.id}/tasks/${task.id}/submit`, { audio: randomBytes(300).toString("base64"), mime: "audio/webm", seconds: 5, proctor: good }, S.h)).status, 415);
  assert.equal((await submit({ seconds: 200, proctor: good })).status, 400);
  assert.equal((await submit({})).status, 400, "kamerasiz qabul qilinmaydi");
  const cheat = await submit({ proctor: { ...good, awaySeconds: 6, events: [1, 4, 8].map((t) => ({ t, kind: "down", seconds: 2 })) } });
  assert.equal(cheat.status, 422);
  assert.match((await cheat.json()).message, /Qayta yozing: 3 marta kameraga qaralmadi/);
  const sub = await (await submit({ proctor: good, snapshots: [jpeg.toString("base64")] })).json();
  // O'quvchiga baho ko'rsatilmaydi: yozuv o'qituvchiga yuborildi. AI faqat taklif (83% → 8 ball; to'xtalish uchun kamaytirilmaydi, kamera −5 → 78%).
  assert.deepEqual([sub.received, sub.status, sub.score, sub.aiPercent], [true, "submitted", undefined, undefined]);
  const row = (await pool.query("SELECT status, ai_percent, final_percent, suggested_score, score FROM cls_submissions WHERE id=$1", [sub.id])).rows[0];
  assert.deepEqual([row.status, row.ai_percent, row.final_percent, row.suggested_score, row.score], ["submitted", 83, 78, 8, null]);
  // Bitta vazifaga bitta yozuv: ikkinchisi qabul qilinmaydi.
  setTranscriber(async () => ({ text: "بسم الله الرحمن الرحيم الحمد لله", words: words(["بسم", "الله", "الرحمن", "الرحيم", "الحمد", "لله"]) }));
  const again = await submit({ proctor: { ...good, awaySeconds: 0, events: [] } });
  assert.equal(again.status, 409);
  assert.equal((await get(`/submissions/${sub.id}/audio`, P.h)).status, 404, "boshqa o'quvchi eshita olmaydi");
  assert.equal(Buffer.from(await (await get(`/submissions/${sub.id}/audio`, S.h)).arrayBuffer()).length, webm.length);
  assert.equal((await get(`/submissions/${sub.id}/snap/0`, S.h)).status, 404, "kamera suratini faqat o'qituvchi ko'radi");
  assert.equal((await get(`/submissions/${sub.id}/snap/0`, T.h)).status, 404, "yuz suratlari serverda saqlanmaydi");
  assert.equal((await get(`/groups/${group.id}/review`, S.h)).status, 403);
  // O'quvchi darsda «tekshirilmoqda» ko'radi, ball va AI tafsiloti yo'q.
  let view = (await (await get(`/groups/${group.id}/lessons/${lesson.id}`, S.h)).json()).tasks.find((t: any) => t.id === task.id).submission;
  assert.deepEqual([view.status, view.score, view.ai_percent, view.final_percent], ["submitted", null, null, null]);
  let res = await (await get(`/groups/${group.id}/results`, S.h)).json();
  assert.equal(res.me.points, 0, "tasdiqlanmaguncha reytingga qo'shilmaydi");
  // O'qituvchi: navbatda taklif bilan; qaytarish → o'quvchi qayta yozadi.
  const queue = await (await get(`/staff/submissions?group=${group.id}`, T.h)).json();
  assert.deepEqual(queue.items.map((i: any) => [i.id, i.suggested, i.warnings]), [[sub.id, 8, 1]]);
  assert.equal(queue.counts.pending, 1);
  assert.equal((await call(`/staff/submissions/${sub.id}/return`, { comment: "Oxirgi gapni unutdingiz" }, T.h)).status, 200);
  view = (await (await get(`/groups/${group.id}/lessons/${lesson.id}`, S.h)).json()).tasks.find((t: any) => t.id === task.id).submission;
  assert.deepEqual([view.status, view.comment], ["returned", "Oxirgi gapni unutdingiz"]);
  // Bir martalik xabar: «Qayta yozing» — o'quvchida bor, o'qituvchida yo'q.
  let nt = await (await get(`/groups/${group.id}/notices`, S.h)).json();
  assert.deepEqual(nt.items.map((n: any) => [n.kind, n.taskId, n.lessonId, n.comment]), [["returned", task.id, lesson.id, "Oxirgi gapni unutdingiz"]]);
  assert.deepEqual((await (await get(`/groups/${group.id}/notices`, T.h)).json()).items, []);
  const sub2 = await (await submit({ proctor: { ...good, awaySeconds: 0, events: [] } })).json();
  assert.equal(sub2.status, "submitted");
  assert.deepEqual((await (await get(`/groups/${group.id}/notices`, S.h)).json()).items, [], "qayta topshirgach eski «qayta yozing» xabari eskiradi");
  assert.equal((await pool.query("SELECT count(*)::int n FROM cls_student_notices WHERE user_id=$1", [S.id])).rows[0].n, 0, "eskirgani o'chiriladi");
  // Guruh bo'yicha tasdiqlash (taklif bilan); ball o'zgartirish ham mumkin.
  assert.equal((await call(`/staff/submissions/approve`, { items: [{ id: sub2.id }] }, P.h)).status, 403);
  const ok = await (await call(`/staff/submissions/approve`, { items: [{ id: sub2.id }] }, T.h)).json();
  assert.deepEqual([ok.approved, ok.skipped], [1, []]);
  view = (await (await get(`/groups/${group.id}/lessons/${lesson.id}`, S.h)).json()).tasks.find((t: any) => t.id === task.id).submission;
  assert.deepEqual([view.status, view.score, view.final_percent], ["graded", 10, 100]);
  nt = await (await get(`/groups/${group.id}/notices`, S.h)).json();
  assert.deepEqual(nt.items.map((n: any) => [n.kind, n.score, n.maxScore, n.percent]), [["graded", 10, 10, 100]]);
  res = await (await get(`/groups/${group.id}/results`, S.h)).json();
  assert.deepEqual([res.me.points, res.tasks.length, res.tasks[0].score], [10, 1, 10]);
  assert.equal((await submit({ proctor: { ...good, events: [] } })).status, 409, "baholangandan keyin qayta yuborilmaydi");
  assert.equal((await call(`/submissions/${sub2.id}/grade`, { score: 11 }, T.h)).status, 400);
  assert.equal((await call(`/submissions/${sub2.id}/grade`, { score: 10, comment: "Barakalla" }, T.h)).status, 200);
  nt = await (await get(`/groups/${group.id}/notices`, S.h)).json();
  assert.equal(nt.items.length, 1, "qayta baholansa yangi xabar qo'shilmaydi — yangilanadi");
  assert.equal(nt.items[0].comment, "Barakalla");
  assert.equal((await (await call(`/groups/${group.id}/notices/seen`, { ids: [nt.items[0].id] }, P.h)).json()).removed, 0, "boshqa o'quvchi o'chira olmaydi");
  assert.equal((await (await call(`/groups/${group.id}/notices/seen`, { ids: [nt.items[0].id] }, S.h)).json()).removed, 1);
  assert.deepEqual((await (await get(`/groups/${group.id}/notices`, S.h)).json()).items, [], "ko'rilgach saqlanmaydi");
  res = await (await get(`/groups/${group.id}/results`, S.h)).json();
  assert.equal(res.me.points, 10);
  assert.deepEqual(res.me.sections.find((x: any) => x.key === "oral"), { key: "oral", label: "Og‘zaki", points: 10, rank: 1 }, "bo'lim bo'yicha o'rin");
  assert.ok(res.sections.some((x: any) => x.key === "oral" && x.leaderboard[0].me));
  assert.equal((await call(`/admin/tasks/${task.id}`, {}, T.h, "DELETE")).status, 409);
  /* yumshoq kamera rejimi: ogohlantirish bor, lekin yozuv qabul qilinadi */
  assert.equal((await call(`/admin/groups/${group.id}`, { cameraStrict: false }, T.h, "PATCH")).status, 200);
  const lessonView = await (await get(`/groups/${group.id}/lessons/${lesson.id}`, S.h)).json();
  assert.equal(lessonView.tasks.find((t: any) => t.id === task.id).strict, false);
  await pool.query("UPDATE cls_submissions SET status='returned' WHERE id=$1", [sub2.id]);
  const soft = await submit({ proctor: { ...good, awaySeconds: 6, events: [1, 4, 8].map((t) => ({ t, kind: "down", seconds: 2 })) } });
  assert.equal(soft.status, 200);
  const softRow = (await pool.query("SELECT final_percent, flagged FROM cls_submissions WHERE id=$1", [(await soft.json()).id])).rows[0];
  assert.deepEqual([softRow.final_percent, softRow.flagged], [100, true], "ball kamaymaydi, lekin o'qituvchi e'tiboriga");

  /* ---------- Push bildirishnoma ---------- */
  assert.equal(quietDelaySeconds(new Date("2026-11-17T18:30:00Z")), 7 * 3600 + 30 * 60, "23:30 → 07:00");
  assert.equal(quietDelaySeconds(new Date("2026-11-17T06:00:00Z")), 0, "11:00 → darhol");
  const endpoint = "https://push.example/sub/1";
  assert.equal((await call("/push/subscribe", { endpoint, keys: { p256dh: "p".repeat(40), auth: "a".repeat(16) } }, S.h)).status, 200);
  await pool.query("UPDATE notification_outbox SET state='sent' WHERE kind='class_notice'");
  const pushed: string[] = [];
  setPushSender(async (s, payload) => void pushed.push(`${s.endpoint} ${payload}`));
  await call("/push/test", { groupId: group.id }, S.h);
  await processClassNotices();
  assert.equal(pushed.length, 1);
  assert.match(pushed[0], /Bildirishnoma yoqildi/);
  assert.match(pushed[0], new RegExp(`/sinfxona/${group.id}`));
  setPushSender(undefined);
  setZoomTransport(undefined);
  setClassStore(undefined);
  setTranscriber(undefined);
});

test("ustoz: teacher and assistant roles, scoped groups, inbox, broadcast, voice messages, student card and today view", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    const id = (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id;
    return { h: { "x-platform-session": login.token }, id };
  };
  const A = await mk("u_admin", "admin"), T = await mk("u_teacher"), T2 = await mk("u_teacher2"), H = await mk("u_helper"), S = await mk("u_student"), S2 = await mk("u_student2");
  const get = async (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });

  // Faqat admin rol beradi; o'quvchi o'qituvchi xonasiga kira olmaydi.
  assert.equal((await get("/staff/me", T.h)).status, 403);
  assert.equal((await call("/admin/staff", { login: "u_teacher", role: "teacher" }, T.h)).status, 403);
  for (const [login, role] of [["u_teacher", "teacher"], ["u_teacher2", "teacher"], ["u_helper", "assistant"]])
    assert.equal((await call("/admin/staff", { login, role }, A.h)).status, 200);
  assert.equal((await call("/admin/staff", { login: "nobody_here", role: "teacher" }, A.h)).status, 404);
  assert.equal((await (await get("/staff/me", T.h)).json()).role, "teacher");

  // O'qituvchi o'z kursi va guruhini yaratadi; boshqa o'qituvchi uni ko'rmaydi.
  const course = (await (await call("/admin/courses", { title: "Ustoz kursi" }, T.h)).json()).course;
  const lesson = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T.h)).json()).lesson;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Ustoz guruhi" }, T.h)).json()).group;
  assert.equal((await get(`/admin/groups/${group.id}`, T2.h)).status, 404, "boshqa o'qituvchining guruhi ko'rinmaydi");
  assert.equal((await get(`/admin/courses/${course.id}`, T2.h)).status, 404);
  assert.deepEqual((await (await get("/admin/groups", T2.h)).json()).groups, []);
  assert.equal((await call("/admin/groups", { courseId: course.id, name: "O'g'irlangan" }, T2.h)).status, 404);
  assert.ok((await (await get("/admin/groups", A.h)).json()).groups.some((g: any) => g.id === group.id), "admin hamma guruhni ko'radi");
  assert.equal((await call("/admin/courses", { title: "Yordamchi kursi" }, H.h)).status, 403);

  // Yordamchini guruhga biriktirish: ko'radi, lekin sozlamani o'zgartira olmaydi.
  assert.equal((await call(`/admin/groups/${group.id}/staff`, { userId: S.id, role: "assistant" }, T.h, "PUT")).status, 400, "o'quvchi xodim emas");
  assert.equal((await call(`/admin/groups/${group.id}/staff`, { userId: H.id, role: "assistant" }, T.h, "PUT")).status, 200);
  assert.equal((await call(`/admin/groups/${group.id}/staff`, { userId: T.id, role: null }, T.h, "PUT")).status, 400, "oxirgi o'qituvchini olib bo'lmaydi");
  const detail = await (await get(`/admin/groups/${group.id}`, H.h)).json();
  assert.deepEqual([detail.myRole, detail.staff.map((x: any) => x.role)], ["assistant", ["teacher", "assistant"]]);
  assert.equal((await call(`/admin/groups/${group.id}`, { autoApprove: true }, H.h, "PATCH")).status, 403);
  assert.equal((await call(`/admin/groups/${group.id}`, { autoApprove: false }, T.h, "PATCH")).status, 200);

  // O'quvchi qo'shilish so'rovi → o'qituvchining "Bugun"ida va bildirishnomasi /ustoz ga boradi.
  await call(`/invite/${group.invite_code}/join`, { phone: "+998 90 123-45-67", name: "Aziza", agreement: await agreement() }, S.h);
  const today = await (await get("/staff/today", T.h)).json();
  assert.deepEqual(today.pending.map((p: any) => [p.name, p.phone]), [["Aziza", "+998901234567"]]);
  const joinNotice = (await pool.query("SELECT payload FROM notification_outbox WHERE kind='class_notice' AND reference_id LIKE $1", [`join-${group.id}-%`])).rows.map((r: any) => [r.payload.userId, r.payload.path]);
  assert.deepEqual(joinNotice.sort(), [[T.id, `/ustoz/guruh/${group.id}`], [H.id, `/ustoz/guruh/${group.id}`]].sort());
  await call(`/admin/groups/${group.id}/members/${S.id}`, { action: "approve" }, T.h);

  // Telefon raqami bo'yicha qo'shish: avval boshqa guruhda raqam qoldirgan o'quvchi.
  const other = (await (await call("/admin/groups", { courseId: course.id, name: "Boshqa guruh" }, T.h)).json()).group;
  await call(`/invite/${other.invite_code}/join`, { phone: "+998 91 777 66 55", name: "Bobur", agreement: await agreement() }, S2.h);
  { const r0 = await call(`/admin/groups/${group.id}/add-member`, { phone: "000000000" }, T.h); assert.equal(r0.status, 404, await r0.text()); }
  const added = await (await call(`/admin/groups/${group.id}/add-member`, { phone: "91 777-66-55" }, T.h)).json();
  assert.deepEqual([added.member.userId, added.member.name], [S2.id, "Bobur"]);

  // Chat: o'quvchi o'qituvchi va yordamchini ko'radi; ovozli xabar; qadash.
  const threads = await (await get(`/groups/${group.id}/chat/threads`, S.h)).json();
  assert.deepEqual(threads.people.filter((p: any) => p.teacher).map((p: any) => p.name).sort(), ["u_helper", "u_teacher"]);
  const ogg = Buffer.concat([Buffer.from("OggS"), randomBytes(2000)]);
  const voice = (await (await call(`/groups/${group.id}/chat`, { to: T.id, file: { data: ogg.toString("base64"), mime: "audio/ogg", seconds: 7 } }, S.h)).json()).message;
  assert.deepEqual([voice.kind, voice.file.seconds, voice.file.mime], ["voice", 7, "audio/ogg"]);
  assert.equal((await call(`/groups/${group.id}/chat`, { file: { data: randomBytes(500).toString("base64"), mime: "application/zip" } }, S.h)).status, 415);
  assert.equal(Buffer.from(await (await get(`/messages/${voice.id}/file`, T.h)).arrayBuffer()).length, ogg.length);
  assert.equal((await get(`/messages/${voice.id}/file`, S2.h)).status, 404, "boshqa o'quvchi shaxsiy ovozni eshitmaydi");
  const hello = (await (await call(`/groups/${group.id}/chat`, { body: "Salom, ustoz!" }, S.h)).json()).message;
  assert.equal((await call(`/groups/${group.id}/chat/pin`, { messageId: hello.id }, S.h)).status, 403);
  assert.equal((await call(`/groups/${group.id}/chat/pin`, { messageId: hello.id }, H.h)).status, 200);
  assert.equal((await (await get(`/groups/${group.id}/chat`, S2.h)).json()).pinned.body, "Salom, ustoz!");

  // Xabarlar markazi: barcha guruhlar, o'qilmaganlar, shaxsiy suhbat telefon bilan.
  const inbox = await (await get("/staff/inbox", T.h)).json();
  const dm = inbox.threads.find((t: any) => t.type === "dm");
  assert.deepEqual([dm.title, dm.phone, dm.unread, dm.last.kind], ["Aziza", "+998901234567", 1, "voice"]);
  assert.ok(inbox.threads.some((t: any) => t.type === "group" && t.groupId === group.id && t.unread === 1));
  assert.equal((await (await get("/staff/inbox?filter=dm", T.h)).json()).threads.length, 1);
  assert.deepEqual((await (await get("/staff/inbox", T2.h)).json()).threads, []);

  // Bir nechta guruhga e'lon (begona guruh tashlab ketiladi) va tayyor javoblar.
  const t2group = (await (await call("/admin/groups", { courseId: (await (await call("/admin/courses", { title: "T2 kursi" }, T2.h)).json()).course.id, name: "T2 guruhi" }, T2.h)).json()).group;
  const bc = await (await call("/staff/broadcast", { groupIds: [group.id, other.id, t2group.id], body: "Ertaga dars yo‘q" }, T.h)).json();
  assert.equal(bc.sent, 2);
  assert.equal((await (await get(`/groups/${t2group.id}/chat`, T2.h)).json()).messages.length, 0);
  const qr = (await (await call("/staff/quick-replies", { body: "Vazifa 3-sahifada" }, T.h)).json()).reply;
  assert.deepEqual((await (await get("/staff/quick-replies", T.h)).json()).replies.map((r: any) => r.body), ["Vazifa 3-sahifada"]);
  assert.equal((await call(`/staff/quick-replies/${qr.id}`, {}, T.h, "DELETE", {})).status, 200);

  // O'quvchi kartasi: telefon, guruhlar, eslatmalar (faqat xodimlarga).
  const card = await (await get(`/staff/students/${S2.id}`, H.h)).json();
  assert.deepEqual([card.student.name, card.student.phone, card.groups.length], ["Bobur", "+998917776655", 1], "yordamchi faqat o‘z guruhini ko‘radi");
  assert.equal((await (await get(`/staff/students/${S2.id}`, T.h)).json()).groups.length, 2);
  assert.equal(card.groups[0].canManage, false);
  assert.equal((await get(`/staff/students/${S2.id}`, T2.h)).status, 404);
  assert.equal((await get(`/staff/students/${S2.id}`, S.h)).status, 403);
  const note = (await (await call(`/staff/students/${S2.id}/notes`, { body: "ه va ح ni aralashtiradi" }, T.h)).json()).note;
  assert.equal((await (await get(`/staff/students/${S2.id}`, H.h)).json()).notes[0].body, "ه va ح ni aralashtiradi");
  assert.equal((await call(`/staff/notes/${note.id}`, {}, H.h, "DELETE")).status, 404, "boshqaning eslatmasini o'chirib bo'lmaydi");
  assert.equal((await (await get("/staff/students?q=bob", T.h)).json()).students.length, 2);

  // Taqvim va vazifalar ro'yxati ishlaydi.
  await call(`/admin/groups/${group.id}/schedule`, { items: [{ lessonId: lesson.id, opensAt: new Date(Date.now() + 3600e3).toISOString(), dueAt: null }] }, T.h, "PUT");
  const cal = await (await get(`/staff/calendar?from=${encodeURIComponent(new Date(Date.now() - 86400e3).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 7 * 86400e3).toISOString())}`, T.h)).json();
  assert.deepEqual(cal.lessons.map((l: any) => l.title), ["1-dars"]);
  assert.deepEqual((await (await get("/staff/submissions", T.h)).json()).items, []);
  // O'qituvchi o'z guruhidagi o'quvchi nomidan ko'radi (faqat o'qish, faqat shu guruh).
  const viewAs = (body: unknown, h: Record<string, string>) => post("/api/platform/auth/view-as", body, h);
  const tv = await viewAs({ userId: S2.id, groupId: group.id }, T.h);
  assert.equal(tv.status, 200, await tv.clone().text());
  const V = { "x-platform-session": (await tv.json()).token };
  assert.equal((await get(`/groups/${group.id}/news`, V)).status, 200);
  assert.equal((await get(`/groups/${other.id}/news`, V)).status, 403, "boshqa guruh ko'rinmaydi");
  assert.equal((await call(`/groups/${group.id}/chat`, { body: "x" }, V)).status, 403, "ko'rish rejimida yozib bo'lmaydi");
  // Yagona istisno — video darsdagi «Savol berish»: ko'rish rejimi to'smaydi (javob saqlanmaydi, o'quvchi limiti kamaymaydi).
  const demoAsk = await call(`/groups/${group.id}/lessons/${lesson.id}/video/ask`, { question: "Sinov savoli" }, V);
  const demoBody = await demoAsk.json();
  assert.ok(!demoBody.viewOnly && !/Ko‘rish rejimi/.test(demoBody.message || ""), JSON.stringify(demoBody));
  assert.equal(demoBody.message, "Bu dars hali ochilmagan", "so'rov darsning o'ziga yetib boradi");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_video_questions WHERE user_id=$1", [S2.id])).rows[0].n, 0);
  assert.equal((await viewAs({ userId: S2.id, groupId: group.id }, H.h)).status, 403, "yordamchi ocha olmaydi");
  assert.equal((await viewAs({ userId: S2.id, groupId: group.id }, T2.h)).status, 403, "boshqa o'qituvchi ocha olmaydi");
  assert.equal((await viewAs({ userId: S2.id }, T.h)).status, 403, "guruhsiz bo'lmaydi");
  assert.equal((await viewAs({ userId: S.id, groupId: group.id }, A.h)).status, 200, "admin har qanday o'quvchini");
});
test("phone + passcode signup/login, 90-day sessions, lockout, admin student mode", async () => {
  const phone = "+998 90 123-45-67", passcode = "Mening kod 7!";
  const reg = await post("/api/platform/auth/phone/register", { phone, fullName: "  Aziza   Karimova ", passcode });
  assert.equal(reg.status, 200);
  const r = await reg.json();
  assert.equal(r.user.fullName, "Aziza Karimova");
  assert.equal(r.user.phone, "+998901234567");
  assert.equal(r.user.coins, 0, "telefon hisobiga xush kelibsiz bonusi berilmaydi");
  const exp = await pool.query("SELECT expires_at FROM platform_sessions WHERE user_id=$1", [r.user.id]);
  assert.ok(new Date(exp.rows[0].expires_at).getTime() > Date.now() + 89 * 86400000);
  assert.equal((await post("/api/platform/auth/phone/register", { phone: "901234567", fullName: "Boshqa", passcode: "1234" })).status, 409);
  const me = await fetch(base + "/api/platform/me", { headers: { ...headers, "x-platform-session": r.token } });
  assert.equal((await me.json()).user.id, r.user.id);
  // sirpanuvchi muddat: eskirayotgan sessiya uzayadi
  await pool.query("UPDATE platform_sessions SET expires_at=now()+interval '2 days' WHERE user_id=$1", [r.user.id]);
  await fetch(base + "/api/platform/me", { headers: { ...headers, "x-platform-session": r.token } });
  const ext = await pool.query("SELECT expires_at FROM platform_sessions WHERE user_id=$1", [r.user.id]);
  assert.ok(new Date(ext.rows[0].expires_at).getTime() > Date.now() + 89 * 86400000);
  const ok = await post("/api/platform/auth/phone/login", { phone: "998901234567", passcode });
  assert.equal(ok.status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await post("/api/platform/auth/phone/login", { phone, passcode: "wrong" + i })).status, 401);
  assert.equal((await post("/api/platform/auth/phone/login", { phone, passcode })).status, 429);
  // admin: o'quvchi rejimi va kodni tiklash
  const { hashPassword } = await import("../server/auth");
  const admin = await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES('Admin','admin_pm',$1,true,'admin') RETURNING id", [hashPassword("adminpass123")]);
  const adminLogin = await (await post("/api/platform/auth/password", { username: "admin_pm", password: "adminpass123" })).json();
  const sm1 = await (await post("/api/platform/auth/student-mode", {}, { "x-platform-session": adminLogin.token })).json();
  const sm2 = await (await post("/api/platform/auth/student-mode", {}, { "x-platform-session": adminLogin.token })).json();
  assert.equal(sm1.user.role, "student");
  assert.equal(sm1.user.isTest, true);
  assert.equal(sm1.user.id, sm2.user.id, "bitta sinov hisobi qayta ishlatiladi");
  assert.equal((await post("/api/platform/auth/student-mode", {}, { "x-platform-session": sm1.token })).status, 403);
  const reset = await post("/api/platform/admin/users/" + r.user.id + "/reset-passcode", {}, { "x-platform-session": adminLogin.token });
  assert.equal(reset.status, 200);
  const { passcode: fresh } = await reset.json();
  assert.equal((await post("/api/platform/auth/phone/login", { phone, passcode: fresh })).status, 200);
  assert.equal(admin.rowCount, 1);
  // Admin: o'quvchi nomidan ko'rish — faqat o'qish, 2 soat, jurnalga yoziladi.
  const va = await post("/api/platform/auth/view-as", { userId: r.user.id }, { "x-platform-session": adminLogin.token });
  assert.equal(va.status, 200);
  const v = await va.json();
  assert.equal(v.user.id, r.user.id);
  assert.equal(v.user.viewAs.name, "Admin");
  const vme = await (await fetch(base + "/api/platform/me", { headers: { ...headers, "x-platform-session": v.token } })).json();
  assert.equal(vme.user.id, r.user.id);
  assert.ok(vme.user.viewAs, "ko'rish rejimi belgisi");
  const vs = await pool.query("SELECT expires_at,viewed_by FROM platform_sessions WHERE token_hash=encode(sha256($1::bytea),'hex') OR viewed_by IS NOT NULL", [v.token]);
  assert.ok(vs.rows.some((x: any) => x.viewed_by === admin.rows[0].id && new Date(x.expires_at).getTime() < Date.now() + 3 * 3600e3));
  assert.equal((await post("/api/platform/auth/phone/change", { current: "x", next: "yyyy" }, { "x-platform-session": v.token })).status, 403, "ko'rish rejimida hech narsa o'zgartirilmaydi");
  assert.equal((await post("/api/platform/auth/view-as", { userId: admin.rows[0].id }, { "x-platform-session": adminLogin.token })).status, 400);
  assert.equal((await post("/api/platform/auth/view-as", { userId: admin.rows[0].id }, { "x-platform-session": sm1.token })).status, 403, "o'quvchi boshqa hisobni ocha olmaydi");
  assert.equal((await pool.query("SELECT count(*)::int n FROM platform_view_log WHERE admin_id=$1 AND user_id=$2", [admin.rows[0].id, r.user.id])).rows[0].n, 1);
  // logout ishlaydi
  assert.equal((await post("/api/platform/auth/logout", {}, { "x-platform-session": v.token })).status, 200);
});
test("class enrollment: offer agreement, minors, preapproved phones, bulk approve, agreement copies", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (u: string, role = "student") => {
    const id = (await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3) RETURNING id", [u, hashPassword("pass-" + u), role])).rows[0].id;
    const t = (await (await post("/api/platform/auth/password", { username: u, password: "pass-" + u })).json()).token;
    return { id, h: { "x-platform-session": t } };
  };
  const T = await mk("enr_admin", "admin"), A = await mk("enr_a"), B = await mk("enr_b"), C = await mk("enr_c"), D = await mk("enr_d");
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const course = (await (await call("/admin/courses", { title: "Oferta kursi" }, T.h)).json()).course;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Oferta guruhi" }, T.h)).json()).group;
  const inv = await (await fetch(base + "/api/platform/class/invite/" + group.invite_code, { headers })).json();
  assert.ok(inv.offer.body.includes("ommaviy oferta") && inv.offer.body.includes("312 316 714") && inv.offer.consents.length === 4);
  // Roziliksiz yoki bandlardan biri yo'q — qo'shilib bo'lmaydi.
  assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: "+998901000001", name: "Anvar" }, A.h)).status, 400);
  const partial = await agreement(); delete (partial.consents as any).payment;
  assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: "+998901000001", name: "Anvar", agreement: partial }, A.h)).status, 400);
  // 18 yoshdan kichik: ota-ona ma'lumotisiz rad etiladi.
  const young = await agreement(new Date().getFullYear() - 15);
  assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: "+998901000002", name: "Bola", agreement: young }, B.h)).status, 400);
  const ja = await (await call(`/invite/${group.invite_code}/join`, { phone: "+998901000001", name: "Anvar", agreement: await agreement() }, A.h)).json();
  assert.equal(ja.status, "pending"); assert.ok(ja.agreementId);
  const jb = await (await call(`/invite/${group.invite_code}/join`, { phone: "+998901000002", name: "Bola", agreement: { ...young, guardianName: "Otasi Karimov", guardianPhone: "+998 93 111 22 33" } }, B.h)).json();
  assert.equal(jb.status, "pending");
  // Oldindan ruxsat: C ning raqami ro'yxatda — darhol qabul qilinadi.
  const pre = await (await call(`/admin/groups/${group.id}/preapproved`, { phones: ["+998 90 100 00 03", "bad"] }, T.h, "PUT")).json();
  assert.deepEqual(pre.phones, ["+998901000003"]);
  assert.equal((await (await call(`/invite/${group.invite_code}/join`, { phone: "90 100-00-03", name: "Cho'lpon", agreement: await agreement() }, C.h)).json()).status, "active");
  // Oferta yangilansa eski versiya bilan rozilik rad etiladi (409).
  const oldAgreement = await agreement();
  const cur = await (await fetch(base + "/api/platform/class/admin/offer", { headers: { ...headers, ...T.h } })).json();
  assert.equal((await call("/admin/offer", { body: cur.body + "\n\n16. Qo'shimcha band." }, T.h, "PUT")).status, 200);
  assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: "+998901000004", name: "Dilnoza", agreement: oldAgreement }, D.h)).status, 409);
  assert.equal((await (await call(`/invite/${group.invite_code}/join`, { phone: "+998901000004", name: "Dilnoza", agreement: await agreement() }, D.h)).json()).status, "pending");
  // Birdan tasdiqlash.
  const bulk = await (await call(`/admin/groups/${group.id}/members/bulk`, { action: "approve", userIds: [A.id, B.id, D.id, C.id] }, T.h)).json();
  assert.equal(bulk.changed, 3);
  assert.ok([403, 404].includes((await call(`/admin/groups/${group.id}/members/bulk`, { action: "approve", userIds: [A.id] }, A.h)).status));
  // Shartnoma nusxasi: o'quvchi o'zinikini, o'qituvchi guruhdagini ko'radi, begona ko'rmaydi.
  const mine = (await (await fetch(base + "/api/platform/class/my/agreements", { headers: { ...headers, ...B.h } })).json()).agreements;
  assert.equal(mine.length, 1); assert.equal(mine[0].guardianName, "Otasi Karimov"); assert.match(mine[0].number, /^ZT-\d{4}-\d{6}$/);
  assert.equal((await fetch(base + "/api/platform/class/agreements/" + mine[0].id, { headers: { ...headers, ...T.h } })).status, 200);
  assert.ok([403, 404].includes((await fetch(base + "/api/platform/class/agreements/" + mine[0].id, { headers: { ...headers, ...A.h } })).status));
  const detail = await (await fetch(base + "/api/platform/class/admin/groups/" + group.id, { headers: { ...headers, ...T.h } })).json();
  assert.ok(detail.members.every((m: any) => m.agreement_id));
});
test("class flow: zoom attendance 70%, late/absent points, excuses, recording access, watch gate, quick task, thresholds, order questions", async () => {
  const { hashPassword } = await import("../server/auth");
  const flow = await import("../server/classroom-flow");
  const mk = async (u: string, role = "student") => {
    const id = (await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3) RETURNING id", [u, hashPassword("pass-" + u), role])).rows[0].id;
    const t = (await (await post("/api/platform/auth/password", { username: u, password: "pass-" + u })).json()).token;
    return { id, h: { "x-platform-session": t } };
  };
  const T = await mk("flow_admin", "admin"), A = await mk("flow_a"), B = await mk("flow_b"), C = await mk("flow_c"), D = await mk("flow_d");
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const get = async (path: string, extra: Record<string, string>) => (await fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } })).json();
  const course = (await (await call("/admin/courses", { title: "Oqim kursi" }, T.h)).json()).course;
  const l1 = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T.h)).json()).lesson;
  const l2 = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "2-dars" }, T.h)).json()).lesson;
  // Asosiy test: gap tuzish + oddiy savol, mavzu belgisi bilan.
  assert.equal((await call(`/admin/lessons/${l1.id}/quiz`, { questions: [
    { type: "order", q: "Gap tuzing", words: ["هذا", "كتاب", "جديد"], topic: "ism jumla" },
    { q: "ما هذا؟", options: ["كتاب", "قلم"], correct: 0, topic: "ism jumla" },
  ], maxAttempts: 3 }, T.h, "PUT")).status, 200);
  assert.equal((await call(`/admin/lessons/${l1.id}/quick`, { questions: [{ q: "س", options: ["a", "b"], correct: 0 }, { q: "ص", options: ["a", "b"], correct: 1 }] }, T.h, "PUT")).status, 200);
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Oqim guruhi" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true, offerRequired: false }, T.h, "PATCH");
  const past = new Date(Date.now() - 3 * 3600e3).toISOString(), soon = new Date(Date.now() + 2 * 86400e3).toISOString();
  await call(`/admin/groups/${group.id}/schedule`, { items: [{ lessonId: l1.id, opensAt: past, dueAt: null }, { lessonId: l2.id, opensAt: soon, dueAt: null }] }, T.h, "PUT");
  for (const [u, n] of [[A, "Anvar"], [B, "Botir"], [C, "Charos"], [D, "Dilshod"]] as const)
    assert.equal((await (await call(`/invite/${group.invite_code}/join`, { phone: "+99890" + String(Math.random()).slice(2, 9), name: n }, u.h)).json()).status, "active");
  await pool.query("UPDATE cls_members SET joined_at=now()-interval '1 day' WHERE group_id=$1", [group.id]);
  // 60 daqiqalik dars, 2 soat oldin boshlangan, tugagan.
  const start = new Date(Date.now() - 2 * 3600e3), end = new Date(start.getTime() + 60 * 60000);
  const s = (await pool.query("INSERT INTO cls_live_sessions(group_id,lesson_id,title,starts_at,duration_minutes,status,started_at,ended_at,recording_state,recording_key) VALUES($1,$2,'1-dars jonli',$3,60,'ended',$3,$4,'ready','rec.mp4') RETURNING *", [group.id, l1.id, start, end])).rows[0];
  const at = (min: number) => new Date(start.getTime() + min * 60000).toISOString();
  // A: to'liq; B: 20-daqiqada kirgan (kechikdi); C: 30 daqiqa (<70%) — kelmadi; D: uzr so'ragan (o'qituvchi tasdiqlaydi).
  await flow.onParticipant(s, "meeting.participant_joined", { customer_key: A.id, join_time: at(0) });
  await flow.onParticipant(s, "meeting.participant_left", { customer_key: A.id, leave_time: at(60) });
  await flow.onParticipant(s, "meeting.participant_joined", { user_name: "Botir", join_time: at(20) });
  await flow.onParticipant(s, "meeting.participant_left", { user_name: "botir", leave_time: at(65) });
  await flow.onParticipant(s, "meeting.participant_joined", { customer_key: C.id, join_time: at(0) });
  await flow.onParticipant(s, "meeting.participant_left", { customer_key: C.id, leave_time: at(30) });
  assert.equal((await call(`/live/${s.id}/excuse`, { reason: "Kasal edim" }, D.h)).status, 200);
  await flow.finalizeSessions();
  const marks = Object.fromEntries((await pool.query("SELECT user_id,status FROM cls_marks WHERE session_id=$1", [s.id])).rows.map((r: any) => [r.user_id, r.status]));
  assert.deepEqual([marks[A.id], marks[B.id], marks[C.id], marks[D.id]], ["present", "late", "absent", "pending"]);
  assert.equal(await flow.monthPoints(group.id, B.id), 1);
  assert.equal(await flow.monthPoints(group.id, C.id), 3);
  assert.equal(await flow.monthPoints(group.id, D.id), 0, "uzr ko'rib chiqilguncha ball yo'q");
  // Sinov davri hodisa vaqti bo'yicha: davr tugagach ham, davr ichidagi dars/topshiriq uchun ball yozilmaydi.
  process.env.CLASS_PENALTY_GRACE_UNTIL = String(Date.now() - 1000);
  assert.equal(await flow.addPenalty(group.id, D.id, "main", "sinov-davridagi-dars", "", Date.now() - 3600e3), "preview");
  assert.equal(await flow.monthPoints(group.id, D.id), 0);
  assert.equal(flow.graceText(), `${new Date(Date.now() - 1000 + 5 * 3600e3).getUTCDate()}-${["yanvar", "fevral", "mart", "aprel", "may", "iyun", "iyul", "avgust", "sentabr", "oktabr", "noyabr", "dekabr"][new Date(Date.now() - 1000 + 5 * 3600e3).getUTCMonth()]}dan`);
  process.env.CLASS_PENALTY_GRACE_UNTIL = "0";
  // Yozuv: dars tugagach hamma ko'radi, kelmagan C ham (jarima balli saqlanadi).
  assert.equal((await flow.canWatch({ ...s, finalized_at: new Date() }, C.id, false)).ok, true);
  // O'qituvchi bir tugma bilan almashtiradi: «ruxsat so'rab ko'radi» rejimida kelmagan C ko'ra olmaydi, qatnashgan A ko'radi.
  assert.equal((await call(`/admin/groups/${group.id}`, { freeRecording: false }, T.h, "PATCH")).status, 200);
  assert.equal((await flow.canWatch({ ...s, finalized_at: new Date() }, C.id, false)).ok, false);
  assert.equal((await flow.canWatch({ ...s, finalized_at: new Date() }, A.id, false)).ok, true);
  assert.equal((await call(`/admin/groups/${group.id}`, { freeRecording: true }, T.h, "PATCH")).status, 200);
  assert.equal(await flow.monthPoints(group.id, C.id), 3);
  const ex = (await get(`/admin/groups/${group.id}/excuses`, T.h)).excuses;
  assert.equal(ex.length, 1);
  await call(`/admin/excuses/${ex[0].id}`, { approve: true }, T.h);
  assert.equal((await pool.query("SELECT status FROM cls_marks WHERE session_id=$1 AND user_id=$2", [s.id, D.id])).rows[0].status, "excused");
  assert.equal((await flow.canWatch({ ...s, finalized_at: new Date() }, D.id, false)).ok, true);
  // C ruxsat so'raydi → o'qituvchi rad etadi → ball qoladi.
  await call(`/live/${s.id}/excuse`, { reason: "Internet yo'q edi" }, C.h);
  const ex2 = (await get(`/admin/groups/${group.id}/excuses`, T.h)).excuses;
  await call(`/admin/excuses/${ex2[0].id}`, { approve: false }, T.h);
  assert.equal(await flow.monthPoints(group.id, C.id), 3);
  // Kelmagan C: tezkor topshiriq yozuvni ko'rmaguncha yopiq; ko'rgach ochiladi (muddat — 1 kun), tezkor ≥85% bilan yozuvni chetlab o'tolmaydi.
  assert.equal((await call(`/groups/${group.id}/lessons/${l1.id}/quick`, {}, C.h)).status, 403);
  const cq = (await get(`/groups/${group.id}/flow`, C.h)).lessons.find((l: any) => l.id === l1.id).steps.find((x: any) => x.key === "quick");
  assert.deepEqual([cq.state, cq.afterWatch], ["locked", true]);
  for (let t = 0; t < 3600; t += 30) await call(`/live/${s.id}/watch`, { from: t, to: t + 30, duration: 3600 }, C.h);
  assert.equal((await call(`/groups/${group.id}/lessons/${l1.id}/quick`, {}, C.h)).status, 200);
  // Jonli darsi rejalashtirilgan dars Zoom'da dars boshlanmaguncha yopiq (sana o'tgan bo'lsa ham), boshlangach ochiladi.
  const { lessonStates } = await import("../server/classroom");
  await pool.query("UPDATE cls_group_lessons SET opens_at=now()-interval '1 hour' WHERE group_id=$1 AND lesson_id=$2", [group.id, l2.id]);
  const s2 = (await pool.query("INSERT INTO cls_live_sessions(group_id,lesson_id,title,starts_at,duration_minutes,status) VALUES($1,$2,'2-dars jonli',now()+interval '1 hour',60,'scheduled') RETURNING id", [group.id, l2.id])).rows[0];
  const st2 = async () => (await lessonStates(group.id, B.id)).find((l) => l.id === l2.id)!;
  assert.deepEqual([(await st2()).unlocked, (await st2()).reason], [false, "live"]);
  await pool.query("UPDATE cls_live_sessions SET status='live', started_at=now() WHERE id=$1", [s2.id]);
  assert.equal((await st2()).unlocked, true);
  await pool.query("UPDATE cls_live_sessions SET status='cancelled' WHERE id=$1", [s2.id]);
  await pool.query("UPDATE cls_group_lessons SET opens_at=$3 WHERE group_id=$1 AND lesson_id=$2", [group.id, l2.id, soon]);
  // Asosiy topshiriq: yozuv ko'rilmaguncha yopiq.
  assert.equal((await call(`/groups/${group.id}/lessons/${l1.id}/attempts`, {}, A.h)).status, 403);
  // A tezkor topshiriqni 100% ishlaydi → asosiy ochiladi (o'tkazib yuborish).
  const qa = await (await call(`/groups/${group.id}/lessons/${l1.id}/quick`, {}, A.h)).json();
  const ans = qa.questions.map((q: any) => q.options.indexOf(q.q === "س" ? "a" : "b"));
  const qr = await (await call(`/quick-attempts/${qa.attemptId}/submit`, { answers: ans }, A.h)).json();
  assert.equal(qr.percent, 100); assert.equal(qr.skip, true);
  const att = await (await call(`/groups/${group.id}/lessons/${l1.id}/attempts`, {}, A.h)).json();
  const answers = att.questions.map((q: any) => (q.type === "order" ? ["هذا", "كتاب", "جديد"].map((w) => q.words.indexOf(w)) : q.options.indexOf("كتاب")));
  const sub = await (await call(`/attempts/${att.attemptId}/submit`, { answers }, A.h)).json();
  assert.equal(sub.percent, 100);
  // B yozuvni 90% ko'radi → asosiy ochiladi.
  for (let t = 0; t < 3600; t += 30) await call(`/live/${s.id}/watch`, { from: t, to: t + 30, duration: 3600 }, B.h);
  assert.equal((await pool.query("SELECT percent FROM cls_watch WHERE session_id=$1 AND user_id=$2", [s.id, B.id])).rows[0].percent, 100);
  // Zanjir: tezkor topshiriq bajarilmaguncha asosiy test yopiq (yozuv ko'rilgan bo'lsa ham).
  const lockedB = await call(`/groups/${group.id}/lessons/${l1.id}/attempts`, {}, B.h);
  assert.equal(lockedB.status, 403);
  assert.match((await lockedB.json()).message, /Tezkor topshiriq/);
  const qb = await (await call(`/groups/${group.id}/lessons/${l1.id}/quick`, {}, B.h)).json();
  assert.equal(qb.counted, 0); assert.equal(qb.attemptsMax, 3);
  const qbr = await (await call(`/quick-attempts/${qb.attemptId}/submit`, { answers: qb.questions.map((q: any) => q.options.indexOf(q.q === "س" ? "a" : "b")) }, B.h)).json();
  assert.deepEqual([qbr.percent, qbr.review, qbr.passedNow], [100, null, true]);
  assert.equal((await call(`/groups/${group.id}/lessons/${l1.id}/attempts`, {}, B.h)).status, 200);
  // Oqim: A uchun 3 yulduz, bosqichlar bajarilgan.
  const fa = await get(`/groups/${group.id}/flow`, A.h);
  const first = fa.lessons.find((l: any) => l.id === l1.id);
  assert.equal(first.stars, 3);
  assert.deepEqual(first.steps.map((x: any) => [x.key, x.state]), [["live", "done"], ["quick", "done"], ["watch", "done"], ["main", "done"]]);
  const fc = await get(`/groups/${group.id}/flow`, C.h);
  assert.equal(fc.points, 3);
  assert.equal(fc.lessons.find((l: any) => l.id === l1.id).steps[0].state, "overdue");
  // Tezkor topshiriq muddati o'tdi (dars tugagach 1 soat; hozir 2 soat) → D ga emas (uzrli), B ga 1 ball; asosiy vazifalar muddati (48 soat) hali bor.
  await pool.query("UPDATE cls_live_sessions SET ended_at=now()-interval '2 hours', started_at=now()-interval '3 hours', starts_at=now()-interval '3 hours' WHERE id=$1", [s.id]);
  assert.equal(Math.round(((await get(`/groups/${group.id}/flow`, B.h)).lessons.find((l: any) => l.id === l1.id).steps.find((x: any) => x.key === "main").dueAt - Date.now()) / 3600000), 46, "vazifalar muddati: dars tugagach 48 soat (yangi guruh standarti)");
  await flow.penalizeOverdue();
  assert.equal(await flow.monthPoints(group.id, B.id), 2);
  assert.equal(await flow.monthPoints(group.id, D.id), 0);
  // Chegaralar: C ga qo'lda 3 ball (chat odobi) → 6 → 1-ogohlantirish; yana 2 marta → 12.
  for (let i = 0; i < 3; i++) assert.equal((await call(`/admin/groups/${group.id}/penalties`, { userId: C.id, note: "Chatda haqorat " + i }, T.h)).status, 200);
  assert.equal(await flow.monthPoints(group.id, C.id), 12, "3 kelmadi + 9 chat (kelmagan o'quvchiga tezkor topshiriq uchun alohida ball yozilmaydi)");
  const levels = (await pool.query("SELECT level FROM cls_warnings WHERE group_id=$1 AND user_id=$2 ORDER BY level", [group.id, C.id])).rows.map((r: any) => r.level);
  assert.deepEqual(levels, [6, 10, 12]);
  // 12 ball → darslar avtomatik bloklanadi («Intizom» sahifasi ochiq), o'qituvchi ochadi.
  const lockedC = await fetch(base + `/api/platform/class/groups/${group.id}/lessons/${l1.id}`, { headers: { ...headers, ...C.h } });
  assert.equal(lockedC.status, 403);
  assert.equal((await lockedC.json()).code, "discipline_locked");
  const fcb = await get(`/groups/${group.id}/flow`, C.h);
  assert.equal(fcb.blocked, true);
  assert.equal((await call(`/admin/groups/${group.id}/members/${C.id}/discipline`, { blocked: false }, T.h)).status, 200);
  assert.equal((await get(`/groups/${group.id}/flow`, C.h)).blocked, false);
  assert.notEqual((await fetch(base + `/api/platform/class/groups/${group.id}/lessons/${l1.id}`, { headers: { ...headers, ...C.h } })).status, 403);
  // Sinov haftasi: ball yozilmaydi, faqat bir martalik ogohlantirish.
  process.env.CLASS_PENALTY_GRACE_UNTIL = String(Date.now() + 86400e3);
  const pv = await call(`/admin/groups/${group.id}/penalties`, { userId: B.id, note: "Sinov haftasida" }, T.h);
  assert.equal(pv.status, 200);
  assert.equal((await pv.json()).preview, true);
  assert.equal(await flow.monthPoints(group.id, B.id), 2, "sinov haftasida ball qo'shilmaydi");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_penalty_previews WHERE group_id=$1 AND user_id=$2", [group.id, B.id])).rows[0].n, 1);
  process.env.CLASS_PENALTY_GRACE_UNTIL = "0";
  const disc = await get(`/admin/groups/${group.id}/discipline`, T.h);
  assert.equal(disc.students[0].user_id, C.id);
  const del = await fetch(base + `/api/platform/class/admin/penalties/${disc.students[0].items[0].id}`, { method: "DELETE", headers: { ...headers, ...T.h }, body: "{}" });
  assert.equal(del.status, 200, await del.text());
  assert.equal(await flow.monthPoints(group.id, C.id), 9);
  // O'qituvchi hisoboti: dars bo'yicha kim nima qildi + reyting (tezkor topshiriq ham ballga qo'shiladi).
  const rep = await get(`/admin/groups/${group.id}/report?lessonId=${l1.id}`, T.h);
  assert.equal(rep.lesson.id, l1.id);
  const ra = rep.rows.find((r: any) => r.userId === A.id), rc = rep.rows.find((r: any) => r.userId === C.id);
  assert.deepEqual([ra.mark, ra.quick, ra.main, ra.status], ["present", 100, 100, "done"]);
  assert.equal(rc.mark, "absent"); assert.ok(rc.penalties >= 3);
  assert.equal(rep.ranking[0].userId, A.id); assert.equal(rep.ranking[0].points, 200);
  assert.equal((await fetch(base + `/api/platform/class/admin/groups/${group.id}/report`, { headers: { ...headers, ...A.h } })).status, 403);
  const res = await get(`/groups/${group.id}/results`, B.h);
  assert.ok(res.leaderboard.some((r: any) => typeof r.penalties === "number"));
  // Mavzular va cheklist.
  const topics = await get(`/admin/groups/${group.id}/topics`, T.h);
  assert.equal(topics.topics[0].topic, "ism jumla");
  const cl = await get(`/admin/groups/${group.id}/checklist`, T.h);
  assert.equal(cl.rows[0].overdue >= 1, true);
});

test("AI xizmati: admin almashtiradi, sayt serveri kaliti bilan ishlaydi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (u: string, role: string) => {
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [u, hashPassword("pass-" + u), role]);
    return { h: { "x-platform-session": (await (await post("/api/platform/auth/password", { username: u, password: "pass-" + u })).json()).token } };
  };
  const T = await mk("ai_admin", "admin"), S = await mk("ai_student", "student");
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const get = async (path: string, extra: Record<string, string>) => (await fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } })).json();
  // AI xizmati: faqat admin ko'radi; kalitsiz xizmatga o'tib bo'lmaydi; xizmat yo'li kalitsiz yopiq.
  const aiState = await get("/admin/ai", T.h);
  assert.equal(aiState.provider, "claude");
  assert.equal(typeof aiState.pending, 'number');
  assert.equal((await call("/admin/ai", { provider: "claude" }, T.h, "PUT")).status, 400);
  assert.equal((await call("/admin/ai", { provider: "claude" }, S.h, "PUT")).status, 403);
  process.env.AI_INTEGRATIONS_OPENAI_API_KEY = "x"; process.env.AI_INTEGRATIONS_OPENAI_BASE_URL = "http://127.0.0.1:9/v1";
  const swapped = await (await call("/admin/ai", { provider: "openai" }, T.h, "PUT")).json();
  delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY; delete process.env.AI_INTEGRATIONS_OPENAI_BASE_URL;
  assert.deepEqual([swapped.provider, swapped.openai.ok], ["openai", false]);
  assert.equal((await pool.query("SELECT provider FROM cls_ai_settings")).rows[0].provider, "openai");
  // Sayt serveri yo'li: kalit noto'g'ri — 403; AI ishlamasa — sababi bilan 502.
  const svc = { kind: "chat", body: { messages: [{ role: "user", content: "x" }] } };
  assert.equal((await fetch(base + "/api/platform/class/service/ai", { method: "POST", headers: { "content-type": "application/json", "x-platform-key": "y".repeat(40) }, body: JSON.stringify(svc) })).status, 403);
  assert.equal((await call("/service/ai", svc, {})).status, 502);
});

test("A1 lesson import: parts, match questions, vocab learn+exam, oral judge, test account unlocks everything and resets", async () => {
  const { hashPassword } = await import("../server/auth");
  const { setTranscriber, setJudge } = await import("../server/classroom-tasks");
  const mk = async (u: string, role = "student", isTest = false) => {
    const id = (await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role,is_test) VALUES($1,$1,$2,true,$3,$4) RETURNING id", [u, hashPassword("pass-" + u), role, isTest])).rows[0].id;
    const t = (await (await post("/api/platform/auth/password", { username: u, password: "pass-" + u })).json()).token;
    return { id, h: { "x-platform-session": t } };
  };
  const T = await mk("a1_admin", "admin"), S = await mk("a1_student"), X = await mk("a1_tester", "student", true);
  // Prod'dagi sinov hisobi kabi: tasdiqlangan email yo'q — baribir barcha o'quvchi yo'llari ishlashi kerak.
  await pool.query("UPDATE users SET email_verified=false, email=NULL WHERE id=$1", [X.id]);
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const get = async (path: string, extra: Record<string, string>) => (await fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } })).json();
  const course = (await (await call("/admin/courses", { title: "A1 sinov" }, T.h)).json()).course;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const words = ["قلم:Qalam", "كتاب:Kitob", "باب:Eshik", "بيت:Uy", "ولد:O‘g‘il"].map((x, i) => ({ ar: x.split(":")[0], uz: x.split(":")[1], def: "تعريف " + i, ...(i === 0 ? { imageData: png.toString("base64") } : {}) }));
  const content = {
    key: "a1-01", position: 1, title: "1-dars", passPercent: 80,
    quiz: { questions: [{ q: "أنا ... (طالب)", options: ["طالب", "طالبة"], correct: 0 }], maxAttempts: 2 },
    quick: { questions: Array.from({ length: 20 }, (_, i) => ({ q: "S" + i, options: ["a", "b"], correct: 0 })) },
    parts: [
      { kind: "quiz", title: "Mustahkamlash", questions: [{ type: "match", q: "Moslang", pairs: [{ a: "هو", b: "u (erkak)" }, { a: "هي", b: "u (ayol)" }, { a: "أنا", b: "men" }] }] },
      { kind: "vocab", title: "So‘zlar", words },
    ],
    tasks: [{ title: "Og‘zaki: Ana va anta", textAr: "أنا أحمد. أنا طالب.", promptAr: "من أنت؟", maxSeconds: 60, proctor: "off" }],
  };
  assert.equal((await call(`/admin/courses/${course.id}/import-lesson`, content, S.h)).status, 403);
  const imp = await (await call(`/admin/courses/${course.id}/import-lesson`, content, T.h)).json();
  assert.equal(imp.created, true);
  const again = await (await call(`/admin/courses/${course.id}/import-lesson`, { ...content, title: "1-dars: Tanishuv" }, T.h)).json();
  assert.deepEqual([again.lessonId, again.created], [imp.lessonId, false], "qayta import o'sha darsni yangilaydi");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_parts WHERE lesson_id=$1", [imp.lessonId])).rows[0].n, 2);
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "A1 sinov guruhi" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true, offerRequired: false }, T.h, "PATCH");
  for (const u of [S, X]) assert.equal((await (await call(`/invite/${group.invite_code}/join`, { phone: "+99890" + String(Math.random()).slice(2, 9), name: "O‘quvchi" }, u.h)).json()).status, "active");
  // Dars rejalashtirilmagan: oddiy o'quvchiga yopiq, sinov hisobiga ochiq.
  assert.equal((await fetch(base + `/api/platform/class/groups/${group.id}/lessons/${imp.lessonId}`, { headers: { ...headers, ...S.h } })).status, 403);
  const lesson = await get(`/groups/${group.id}/lessons/${imp.lessonId}`, X.h);
  assert.deepEqual(lesson.parts.map((p: any) => [p.kind, p.count, p.passed]), [["quiz", 1, false], ["vocab", 5, false]]);
  assert.deepEqual([lesson.tasks[0].shadow, lesson.tasks[0].prompt_ar], [true, "من أنت؟"]);
  // Tezkor topshiriq (jonli darssiz ham sinov hisobida ochiq), 20 ta savol.
  const qa = await (await call(`/groups/${group.id}/lessons/${imp.lessonId}/quick`, {}, X.h)).json();
  assert.equal(qa.questions.length, 20);
  // Moslashtirish: javoblar ko'rsatilmaydi, faqat serverda tekshiriladi.
  const mustah = lesson.parts[0], vocab = lesson.parts[1];
  const ma = await (await call(`/groups/${group.id}/parts/${mustah.id}/attempts`, {}, X.h)).json();
  const mq = ma.questions[0];
  assert.equal(mq.type, "match");
  assert.equal(JSON.stringify(ma).includes("correct"), false);
  const truth: Record<string, string> = { "هو": "u (erkak)", "هي": "u (ayol)", "أنا": "men" };
  const wrong = await (await call(`/part-attempts/${ma.attemptId}/submit`, { answers: [[0, 0, 0]] }, X.h)).json();
  assert.equal(wrong.percent, 0);
  const ma2 = await (await call(`/groups/${group.id}/parts/${mustah.id}/attempts`, {}, X.h)).json();
  const right = await (await call(`/part-attempts/${ma2.attemptId}/submit`, { answers: [ma2.questions[0].left.map((l: string) => ma2.questions[0].right.indexOf(truth[l]))] }, X.h)).json();
  assert.deepEqual([right.percent, right.passed], [100, true]);
  // So'zlar: yodlamasdan imtihon yo'q (oddiy o'quvchi uchun), yodlagach — 5 ta savol, hammasi to'g'ri → o'tdi.
  const byAr = Object.fromEntries(words.map((w) => [w.ar, w.uz])), byUz = Object.fromEntries(words.map((w) => [w.uz, w.ar]));
  const wl = (await get(`/groups/${group.id}/parts/${vocab.id}/words`, X.h)).words;
  assert.deepEqual([wl.length, wl[0].def, typeof wl[0].img, "imageData" in wl[0]], [5, "تعريف 0", "string", false]);
  const media = await fetch(base + "/api/platform/class/media/" + wl[0].img, { headers: { ...headers, ...X.h } });
  assert.deepEqual([media.status, Buffer.from(await media.arrayBuffer()).equals(png)], [200, true]);
  await call(`/groups/${group.id}/parts/${vocab.id}/learned`, {}, X.h);
  const va = await (await call(`/groups/${group.id}/parts/${vocab.id}/attempts`, {}, X.h)).json();
  assert.equal(va.questions.length, 5);
  const vAns = va.questions.map((q: any) => {
    const m = q.q.match(/«(.+?)»/)[1];
    const byDef = Object.fromEntries(words.map((w) => [w.def, w.ar]));
    return q.options.indexOf(byAr[m] ?? byUz[m] ?? byDef[m]);
  });
  assert.equal(vAns.includes(-1), false);
  assert.equal((await (await call(`/part-attempts/${va.attemptId}/submit`, { answers: vAns }, X.h)).json()).percent, 100);
  // So'z testi vaqtli: savol uzunligiga qarab (qisqasiga 20 s); umumiy vaqt (+30 s) o'tgach javoblar hisoblanmaydi.
  assert.deepEqual(va.perQuestion, [20, 20, 20, 20, 20], "qisqa savollar — 20 soniya");
  const vb = await (await call(`/groups/${group.id}/parts/${vocab.id}/attempts`, {}, X.h)).json();
  await pool.query("UPDATE cls_part_attempts SET started_at=now()-interval '131 seconds' WHERE id=$1", [vb.attemptId]);
  const late = await (await call(`/part-attempts/${vb.attemptId}/submit`, { answers: vAns }, X.h)).json();
  assert.deepEqual([late.percent, late.overtime], [0, true]);
  // Og'zaki: ChatGPT hakami foizni beradi, yuz suratlari saqlanmaydi.
  setTranscriber(async () => ({ text: "انا احمد انا طالب" }));
  setJudge(async () => ({ percent: 92, missing: [], wrong: [], extra: [], note: "Yaxshi" }));
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), randomBytes(400)]);
  const oral = await (await call(`/groups/${group.id}/tasks/${lesson.tasks[0].id}/submit`, { audio: webm.toString("base64"), mime: "audio/webm", seconds: 8 }, X.h)).json();
  const oralRow = (await pool.query("SELECT ai_percent, ai_judge FROM cls_submissions WHERE id=$1", [oral.id])).rows[0];
  assert.deepEqual([oral.status, oralRow.ai_percent, oralRow.ai_judge.note], ["submitted", 92, "Yaxshi"]);
  setTranscriber(undefined); setJudge(undefined);
  // Ovoz: kalit sozlanmagan — 503 (sayt brauzer ovoziga o'tadi); begona matn so'rab bo'lmaydi.
  assert.equal((await call(`/groups/${group.id}/tts`, { source: "word", id: vocab.id, index: 0 }, X.h)).status, 503);
  // Eleven v4: arabcha va o'zbekcha alohida til kodi bilan (klon ovoz), har matn bir marta yaratiladi.
  {
    const realFetch = globalThis.fetch, sent: any[] = [];
    process.env.ELEVENLABS_API_KEY = "k"; process.env.ELEVENLABS_VOICE_ID = "v";
    globalThis.fetch = (async (u: any, init?: any) => {
      if (String(u).startsWith("https://api.elevenlabs.io/")) return (sent.push(JSON.parse(init.body)), new Response(Buffer.from([0xff, 0xf3, 1, 2])));
      return realFetch(u, init);
    }) as typeof fetch;
    try {
      for (const source of ["word", "uz", "uz"]) assert.equal((await call(`/groups/${group.id}/tts`, { source, id: vocab.id, index: 0 }, X.h)).status, 200);
      assert.deepEqual(sent.map((b) => [b.model_id, b.language_code, b.text]), [["eleven_v4", "ar", words[0].ar], ["eleven_v4", "uz", words[0].uz]]);
    } finally {
      globalThis.fetch = realFetch; delete process.env.ELEVENLABS_API_KEY; delete process.env.ELEVENLABS_VOICE_ID;
    }
  }
  assert.equal((await call(`/groups/${group.id}/tts`, { source: "task", id: lesson.tasks[0].id, index: 9 }, X.h)).status, 404);
  // Oqim: sinov hisobida asosiy topshiriq ochiq, qismlar hisobga olinadi.
  const f = await get(`/groups/${group.id}/flow`, X.h);
  const main = f.lessons[0].steps.find((x: any) => x.key === "main");
  assert.deepEqual(main.parts, { total: 2, done: 2 });
  // Tozalash: faqat sinov hisobi.
  assert.equal((await call(`/groups/${group.id}/test-reset`, {}, S.h)).status, 403);
  assert.equal((await call(`/groups/${group.id}/test-reset`, {}, X.h)).status, 200);
  const after = await get(`/groups/${group.id}/lessons/${imp.lessonId}`, X.h);
  assert.deepEqual(after.parts.map((p: any) => [p.attempts, p.learned]), [[0, false], [0, false]]);
  // Qo'llanmadagi tayyor test, video darslar va tarjimalar.
  const exam = [
    { q: "Rasmga mos so‘zni toping", options: ["قلم", "باب"], correct: 0, imgWord: 1 },
    { q: "«Kitob» arabchada?", options: ["كتاب", "بيت"], correct: 0 },
  ];
  const v2 = {
    ...content,
    parts: [content.parts[0], { ...content.parts[1], videos: [{ id: "words", title: "So‘zlar", youtube: "aZ6pS19s4kQ", ratio: "984/880" }], exam, words: words.map((w) => ({ ...w, defUz: "ta’rif " + w.uz })) }],
    tasks: [{ ...content.tasks[0], promptUz: "Sen kimsan?", textUz: ["Men Ahmadman.", "Men talabaman."] }],
  };
  await call(`/admin/courses/${course.id}/import-lesson`, v2, T.h);
  const l2 = await get(`/groups/${group.id}/lessons/${imp.lessonId}`, X.h);
  assert.deepEqual(l2.parts[1].videos.map((v: any) => v.youtube), ["aZ6pS19s4kQ"]);
  assert.deepEqual([l2.tasks[0].prompt_uz, l2.tasks[0].text_uz], ["Sen kimsan?", ["Men Ahmadman.", "Men talabaman."]]);
  await call(`/groups/${group.id}/parts/${vocab.id}/learned`, {}, X.h);
  const ex = await (await call(`/groups/${group.id}/parts/${vocab.id}/attempts`, {}, X.h)).json();
  assert.equal(ex.questions.length, 2, "faqat tayyor test (tasodifiy ta’rif savollari qo‘shilmaydi)");
  const pic = ex.questions.find((q: any) => q.q.startsWith("Rasmga"));
  assert.equal(pic.img, wl[0].img, "rasm savoliga so'z rasmi biriktiriladi");
  assert.equal(JSON.stringify(ex).includes("correct"), false);
});

test("listening part: audio stored once, questions keep audio order, preview-only for test accounts and teachers", async () => {
  const { hashPassword } = await import("../server/auth");
  const { partsFor } = await import("../server/classroom-a1");
  const mk = async (u: string, role = "student", isTest = false) => {
    const id = (await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role,is_test) VALUES($1,$1,$2,true,$3,$4) RETURNING id", [u, hashPassword("pass-" + u), role, isTest])).rows[0].id;
    const t = (await (await post("/api/platform/auth/password", { username: u, password: "pass-" + u })).json()).token;
    return { id, h: { "x-platform-session": t } };
  };
  const T = await mk("ls_admin", "admin"), S = await mk("ls_student"), X = await mk("ls_tester", "student", true);
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const course = (await (await call("/admin/courses", { title: "Tinglash" }, T.h)).json()).course;
  const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(200, 7)]).toString("base64");
  const q = (n: number) => ({ q: "Savol " + n, options: ["to‘g‘ri " + n, "xato", "yana xato"], correct: 0, topic: "so‘z" });
  const content = {
    key: "ls-01", position: 1, title: "1-dars", passPercent: 80,
    parts: [{ kind: "listening", title: "Tinglash", previewOnly: true, sections: [
      { title: "Dialog", audioData: mp3, questions: [1, 2, 3, 4, 5].map(q) },
      { title: "Monolog", audioData: mp3, questions: [6, 7, 8, 9, 10].map(q) },
    ] }],
  };
  assert.equal((await call(`/admin/courses/${course.id}/import-lesson`, { ...content, parts: [{ ...content.parts[0], sections: [{ title: "x", audioData: Buffer.from("not audio").toString("base64"), questions: [q(1)] }] }] }, T.h)).status, 400, "mp3 bo'lmasa rad etiladi");
  const imp = await (await call(`/admin/courses/${course.id}/import-lesson`, content, T.h)).json();
  const stored = (await pool.query("SELECT data FROM cls_parts WHERE lesson_id=$1", [imp.lessonId])).rows[0].data;
  assert.equal(stored.sections[0].audio, stored.sections[1].audio, "bir xil audio bir marta saqlanadi");
  assert.equal(JSON.stringify(stored).includes("audioData"), false);
  assert.deepEqual(stored.sections.map((x: any) => x.count), [5, 5]);
  const known = await (await fetch(base + "/api/platform/class/service/media-known", { method: "POST", headers, body: JSON.stringify({ hashes: [stored.sections[0].audio, "0".repeat(40)] }) })).json();
  assert.deepEqual(known.known, [stored.sections[0].audio], "sayt faqat yangi audioni yuboradi");
  const up = await (await fetch(base + "/api/platform/class/service/media-audio", { method: "POST", headers, body: JSON.stringify({ audioData: mp3 }) })).json();
  assert.equal(up.hash, stored.sections[0].audio, "alohida yuklangan audio xuddi shu xeshni beradi");
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Tinglash guruhi" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true, offerRequired: false }, T.h, "PATCH");
  for (const u of [S, X]) await call(`/invite/${group.invite_code}/join`, { phone: "+99890" + String(Math.random()).slice(2, 9), name: "O‘quvchi" }, u.h);
  assert.equal((await partsFor(imp.lessonId, group.id, S.id)).length, 0, "oddiy o'quvchiga ko'rinmaydi");
  const xp = await partsFor(imp.lessonId, group.id, X.id);
  assert.deepEqual(xp.map((p: any) => [p.kind, p.count, p.preview]), [["listening", 10, true]]);
  assert.equal((await partsFor(imp.lessonId, group.id, T.id)).length, 1, "admin ko'radi");
  const at = await (await call(`/groups/${group.id}/parts/${xp[0].id}/attempts`, {}, X.h)).json();
  assert.deepEqual(at.questions.map((x: any) => x.q), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => "Savol " + n), "audio tartibida");
  assert.deepEqual([at.plays, at.sections.map((x: any) => [x.title, x.count])], [2, [["Dialog", 5], ["Monolog", 5]]]);
  assert.equal(JSON.stringify(at).includes("correct"), false);
  const audio = await fetch(base + at.sections[0].audio, { headers: { ...headers, ...X.h } });
  assert.deepEqual([audio.status, audio.headers.get("content-type")], [200, "audio/mpeg"]);
  const answers = at.questions.map((x: any) => x.options.findIndex((o: string) => o.startsWith("to‘g‘ri")));
  const r = await (await call(`/part-attempts/${at.attemptId}/submit`, { answers }, X.h)).json();
  assert.deepEqual([r.percent, r.passed], [100, true]);
  await pool.query("UPDATE cls_parts SET data = data || '{\"previewOnly\": false}'::jsonb WHERE lesson_id=$1", [imp.lessonId]);
  assert.equal((await partsFor(imp.lessonId, group.id, S.id)).length, 1, "hammaga ochilganda ko'rinadi");
});

test("A1 pilot seed: service key only, creates course, group, lesson and the admin's test student once", async () => {
  const lesson = { key: "a1-01", position: 1, title: "1-dars", quick: { questions: [{ q: "S", options: ["a", "b"], correct: 0 }] }, parts: [{ kind: "vocab", title: "So‘zlar", words: ["قلم:Qalam", "كتاب:Kitob", "باب:Eshik", "بيت:Uy"].map((x) => ({ ar: x.split(":")[0], uz: x.split(":")[1] })) }] };
  const url = base + "/api/platform/class/service/a1-pilot";
  assert.equal((await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lessons: [lesson] }) })).status, 403);
  const first = await (await fetch(url, { method: "POST", headers, body: JSON.stringify({ lessons: [lesson] }) })).json();
  assert.equal(first.createdLessons, 1);
  const again = await (await fetch(url, { method: "POST", headers, body: JSON.stringify({ lessons: [{ ...lesson, title: "o‘zgardi" }] }) })).json();
  assert.deepEqual([again.groupId, again.courseId, again.createdLessons], [first.groupId, first.courseId, 0], "qayta chaqiruv hech narsani qayta yozmaydi");
  assert.equal((await pool.query("SELECT title FROM cls_lessons WHERE course_id=$1", [first.courseId])).rows[0].title, "1-dars");
  const bumped = await (await fetch(url, { method: "POST", headers, body: JSON.stringify({ lessons: [{ ...lesson, version: 2, title: "1-dars: Oila" }] }) })).json();
  assert.equal(bumped.createdLessons, 1, "versiya oshsa dars yangilanadi");
  assert.equal((await pool.query("SELECT title FROM cls_lessons WHERE course_id=$1", [first.courseId])).rows[0].title, "1-dars: Oila");
  const m = (await pool.query("SELECT u.is_test, m.status FROM cls_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1", [first.groupId])).rows;
  assert.deepEqual(m.map((r: any) => [r.is_test, r.status]), [[true, "active"]]);
  const st = await (await fetch(url, { headers })).json();
  assert.equal(st.group.lessons, 1);
  // Boshqa admin "O'quvchi sifatida kirish"ni bossa ham, uning sinov o'quvchisi sinov guruhida bo'ladi.
  const { hashPassword } = await import("../server/auth");
  await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES('Ikkinchi admin','pilot_admin2',$1,true,'admin')", [hashPassword("pass-pilot2")]);
  const adm = (await (await post("/api/platform/auth/password", { username: "pilot_admin2", password: "pass-pilot2" })).json()).token;
  const sm = await (await post("/api/platform/auth/student-mode", {}, { "x-platform-session": adm })).json();
  const groups = await (await fetch(base + "/api/platform/class/my", { headers: { ...headers, "x-platform-session": sm.token } })).json();
  assert.ok(groups.groups.some((g: any) => g.id === first.groupId), "sinov guruhi o'quvchi rejimida ko'rinadi");
});

test("qo'llanma kodlari, o'qituvchi biriktirish va faqat o'qituvchiga materiallar", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student", phone?: string) => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role,phone) VALUES($1,$1,$2,true,$3,$4)", [username, hashPassword(pass), role, phone ?? null]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    const id = (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id;
    return { h: { "x-platform-session": login.token }, id };
  };
  const A = await mk("g_admin", "admin"), S = await mk("g_student", "student", "+998901110001"), S2 = await mk("g_student2", "student", "+998901110002"), T = await mk("g_teacher", "student", "+998901110003");
  const req = (path: string, extra: Record<string, string>, method = "GET", body?: unknown) =>
    fetch(base + "/api/platform" + path, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });

  // Faqat admin kod yaratadi.
  assert.equal((await req("/admin/guides/cefrVocab1/codes", S.h, "POST", { count: 3 })).status, 403);
  const made = await (await req("/admin/guides/cefrVocab1/codes", A.h, "POST", { count: 3, batch: "1-partiya" })).json();
  assert.equal(made.codes.length, 3);
  assert.ok(made.codes.every((c: string) => /^ZT-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(c)));
  const csv = await (await req("/admin/guides/cefrVocab1/codes.csv?batch=1-partiya", A.h)).text();
  assert.ok(csv.includes(made.codes[0]));

  // O'quvchi kodni kichik harf va bo'sh joy bilan kiritsa ham ishlaydi; kod ikkinchi hisobda ishlamaydi.
  const loose = made.codes[0].toLowerCase().replace(/-/g, " ");
  const ok = await req("/guides/redeem", S.h, "POST", { code: loose });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).guideId, "cefrVocab1");
  assert.equal((await req("/guides/redeem", S.h, "POST", { code: made.codes[0] })).status, 200, "o'z kodini qayta kiritish xato emas");
  assert.equal((await req("/guides/redeem", S2.h, "POST", { code: made.codes[0] })).status, 409);
  assert.equal((await req("/guides/redeem", S2.h, "POST", { code: "ZT-AAAA-AAAA" })).status, 404);
  const access = await (await req("/guides/access", S.h)).json();
  assert.deepEqual(access.owned.map((g: any) => [g.guideId, g.source]), [["cefrVocab1", "code"]]);
  const saved = await (await req("/guides", S.h)).json();
  assert.ok(saved.guides.some((g: any) => g.id === "cefrVocab1"), "kod kiritilgan qo'llanma kabinetga ham qo'shiladi");
  const sum = await (await req("/admin/guides/summary", A.h)).json();
  assert.deepEqual([sum.guides.cefrVocab1.codes, sum.guides.cefrVocab1.used, sum.guides.cefrVocab1.learners], [3, 1, 1]);

  // Taxmin qilib terish: soatiga 10 ta xato urinishdan keyin to'xtatiladi.
  for (let i = 0; i < 9; i++) await req("/guides/redeem", S2.h, "POST", { code: "ZT-BBBB-BBB" + "CDEFGHJKM"[i] });
  assert.equal((await req("/guides/redeem", S2.h, "POST", { code: made.codes[1] })).status, 429);

  // Sotuvchi telefon orqali biriktiradi.
  assert.equal((await req("/admin/guides/a1/grant", A.h, "POST", { phone: "90 111 00 02" })).status, 200);
  assert.ok((await (await req("/guides/access", S2.h)).json()).owned.some((g: any) => g.guideId === "a1"));
  assert.equal((await req("/admin/guides/a1/grant", A.h, "POST", { phone: "+998 99 000 00 00" })).status, 404);

  // O'qituvchi materiali: faqat biriktirilgan o'qituvchi va admin ochadi.
  const pdf = Buffer.from("%PDF-1.4\n% sinov\n");
  const up = await fetch(base + "/api/platform/admin/guides/cefrVocab1/materials?kind=test&title=" + encodeURIComponent("1-dars testi (A variant)"), {
    method: "POST", headers: { "x-platform-key": key, ...A.h, "Content-Type": "application/pdf" }, body: pdf,
  });
  assert.equal(up.status, 200);
  const mid = (await up.json()).id;
  assert.equal((await fetch(base + "/api/platform/admin/guides/cefrVocab1/materials?kind=test&title=xx", {
    method: "POST", headers: { "x-platform-key": key, ...A.h, "Content-Type": "application/pdf" }, body: Buffer.from("nope!"),
  })).status, 400);
  assert.equal((await req(`/guides/cefrVocab1/materials/${mid}`, S.h)).status, 404, "kitobni sotib olgan o'quvchi ham o'qituvchi materialini ololmaydi");
  assert.equal((await req(`/guides/cefrVocab1/materials/${mid}`, T.h)).status, 404);
  assert.equal((await req("/admin/guides/cefrVocab1/teachers", A.h, "POST", { phone: "+998901110003", tier: "free" })).status, 200);
  const mine = await (await req("/guides/teacher", T.h)).json();
  assert.deepEqual(mine.guides.map((g: any) => [g.guideId, g.tier, g.materials.length]), [["cefrVocab1", "free", 1]]);
  const file = await req(`/guides/cefrVocab1/materials/${mid}`, T.h);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("content-type"), "application/pdf");
  assert.equal(Buffer.from(await file.arrayBuffer()).toString(), pdf.toString());
  assert.equal((await req(`/guides/a1/materials/${mid}`, T.h)).status, 404, "boshqa qo'llanma yo'lidan ochilmaydi");
  const detail = await (await req("/admin/guides/cefrVocab1", A.h)).json();
  assert.deepEqual([detail.batches.length, detail.access.length, detail.teachers.length, detail.materials.length], [1, 1, 1, 1]);
  assert.equal((await req(`/admin/guides/cefrVocab1/teachers/${T.id}`, A.h, "DELETE", {})).status, 200);
  assert.equal((await req(`/guides/cefrVocab1/materials/${mid}`, T.h)).status, 404, "biriktirish olib tashlansa material yopiladi");
});

test("o'qituvchilar guruhi: qo'llanma biriktirish hammaga Bepul, Pro faqat tanlanganga, guruhdan chiqsa kirish yopiladi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student", phone?: string) => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role,phone) VALUES($1,$1,$2,true,$3,$4)", [username, hashPassword(pass), role, phone ?? null]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    const id = (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id;
    return { h: { "x-platform-session": login.token }, id };
  };
  const A = await mk("tg_admin", "admin"), T1 = await mk("tg_t1"), T2 = await mk("tg_t2");
  const req = (path: string, extra: Record<string, string>, method = "GET", body?: unknown) =>
    fetch(base + "/api/platform" + path, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });

  const created = await req("/class/admin/groups", A.h, "POST", { name: "O‘qituvchilar — Fonetika", audience: "teachers" });
  assert.equal(created.status, 200);
  const g = (await created.json()).group;
  assert.deepEqual([g.audience, g.offer_required, g.discipline], ["teachers", false, false]);
  const courses = await (await req("/class/admin/courses", A.h)).json();
  assert.ok(!courses.courses.some((c: any) => c.level === "teachers"), "ichki kurs kurslar ro'yxatida ko'rinmaydi");
  assert.equal((await req("/class/admin/groups", A.h, "POST", { name: "kurssiz o‘quvchilar" })).status, 400);

  // O'qituvchilar havola orqali qo'shiladi (oferta so'ralmaydi), admin tasdiqlaydi.
  const inv = await (await req("/class/invite/" + g.invite_code, T1.h)).json();
  assert.equal(inv.group.audience, "teachers");
  assert.equal(inv.offer, null);
  for (const T of [T1, T2]) {
    assert.equal((await req(`/class/invite/${g.invite_code}/join`, T.h, "POST", { name: "Ustoz", phone: T === T1 ? "+998901234567" : "+998901234568" })).status, 200);
    assert.equal((await req(`/class/admin/groups/${g.id}/members/${T.id}`, A.h, "POST", { action: "approve" })).status, 200);
  }

  // Qo'llanma biriktirish: faqat admin, faqat o'qituvchilar guruhiga.
  assert.equal((await req(`/class/admin/groups/${g.id}/guides`, T1.h, "PUT", { guides: ["fonetika"] })).status, 403);
  assert.equal((await req(`/class/admin/groups/${g.id}/guides`, A.h, "PUT", { guides: ["fonetika", "kids1"] })).status, 200);
  const detail = await (await req(`/class/admin/groups/${g.id}`, A.h)).json();
  assert.deepEqual(detail.guides.sort(), ["fonetika", "kids1"]);
  for (const T of [T1, T2]) {
    const mine = await (await req("/guides/teacher", T.h)).json();
    assert.deepEqual(mine.guides.map((x: any) => [x.guideId, x.tier]).sort(), [["fonetika", "free"], ["kids1", "free"]]);
    assert.deepEqual(mine.groups.map((x: any) => x.id), [g.id]);
  }

  // Pro faqat tanlangan a'zoga va guruhga biriktirilgan qo'llanma bo'yicha.
  assert.equal((await req(`/class/admin/groups/${g.id}/pro`, A.h, "PUT", { userId: T1.id, guideId: "a1", on: true })).status, 400);
  assert.equal((await req(`/class/admin/groups/${g.id}/pro`, T1.h, "PUT", { userId: T1.id, guideId: "fonetika", on: true })).status, 403);
  assert.equal((await req(`/class/admin/groups/${g.id}/pro`, A.h, "PUT", { userId: T1.id, guideId: "fonetika", on: true })).status, 200);
  const t1 = await (await req("/guides/access", T1.h)).json();
  assert.deepEqual(t1.teacher.map((x: any) => [x.guideId, x.tier]).sort(), [["fonetika", "pro"], ["kids1", "free"]]);
  const t2 = await (await req("/guides/access", T2.h)).json();
  assert.ok(t2.teacher.every((x: any) => x.tier === "free"), "Pro boshqa a'zoga o'tmaydi");

  // Guruh orqali biriktirilgan o'qituvchi materialni ochadi; guruhdan chiqsa yopiladi.
  const up = await fetch(base + "/api/platform/admin/guides/fonetika/materials?kind=test&title=" + encodeURIComponent("1-dars"), {
    method: "POST", headers: { "x-platform-key": key, ...A.h, "Content-Type": "application/pdf" }, body: Buffer.from("%PDF-1.4\n% t\n"),
  });
  const mid = (await up.json()).id;
  assert.equal((await req(`/guides/fonetika/materials/${mid}`, T2.h)).status, 200);
  assert.equal((await req(`/class/admin/groups/${g.id}/members/${T2.id}`, A.h, "POST", { action: "remove" })).status, 200);
  assert.equal((await req(`/guides/fonetika/materials/${mid}`, T2.h)).status, 404);
  assert.deepEqual((await (await req("/guides/teacher", T2.h)).json()).guides, []);

  // Qo'llanma guruhdan olinsa, uning Pro'si ham o'chadi.
  assert.equal((await req(`/class/admin/groups/${g.id}/guides`, A.h, "PUT", { guides: ["kids1"] })).status, 200);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_group_pro WHERE group_id=$1", [g.id])).rows[0].n, 0);
  assert.deepEqual((await (await req("/guides/access", T1.h)).json()).teacher.map((x: any) => x.guideId), ["kids1"]);

  // O'quvchilar guruhiga qo'llanma biriktirilmaydi.
  const course = await (await req("/class/admin/courses", A.h, "POST", { title: "A1" })).json();
  const sg = (await (await req("/class/admin/groups", A.h, "POST", { name: "A1 guruh", courseId: course.course.id })).json()).group;
  assert.equal(sg.audience, "students");
  assert.equal((await req(`/class/admin/groups/${sg.id}/guides`, A.h, "PUT", { guides: ["kids1"] })).status, 400);
});

test("qarzlar: majburiy xabarlar, ro'yxat, muddatda yopish va o'qituvchi ochishi", async () => {
  const { hashPassword } = await import("../server/auth");
  const { runBilling } = await import("../server/classroom-billing");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    const id = (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id;
    return { h: { "x-platform-session": login.token }, id };
  };
  const T = await mk("debt_admin", "admin"), S1 = await mk("debt_s1"), S2 = await mk("debt_s2");
  const get = async (path: string, h: Record<string, string>) => (await fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...h } })).json();
  const call = (path: string, body: unknown, h: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...h }, body: JSON.stringify(body) });
  const camp = await import("../server/classroom-campaign");
  const { billingState } = await import("../server/classroom-billing");
  const course = (await (await call("/admin/courses", { title: "Qarz kursi" }, T.h)).json()).course;
  const lesson = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars. Salom" }, T.h)).json()).lesson;
  const mid = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-oraliq nazorat", kind: "midterm" }, T.h)).json()).lesson;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Qarz guruhi" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true, offerRequired: false }, T.h, "PATCH");
  await pool.query("INSERT INTO cls_group_lessons(group_id,lesson_id,opens_at,due_at) VALUES($1,$2,'2026-12-05T14:00:00Z','2026-12-07T14:00:00Z'),($1,$3,'2026-12-16T14:00:00Z','2026-12-17T14:00:00Z') ON CONFLICT(group_id,lesson_id) DO UPDATE SET opens_at=EXCLUDED.opens_at,due_at=EXCLUDED.due_at", [group.id, lesson.id, mid.id]);
  const task = (await pool.query("INSERT INTO cls_tasks(lesson_id,title,prompt_uz) VALUES($1,'Vazifa 1','x') RETURNING id", [lesson.id])).rows[0].id;
  await pool.query("INSERT INTO cls_tasks(lesson_id,title,prompt_uz) VALUES($1,'Oraliq savol','x')", [mid.id]);
  for (const [u, k] of [[S1, 1], [S2, 2]] as const) await call(`/invite/${group.invite_code}/join`, { phone: "+99890111220" + k, name: "Q" + k }, u.h);
  await pool.query("UPDATE cls_members SET joined_at='2026-12-01T00:00:00Z' WHERE group_id=$1", [group.id]);
  assert.equal((await get(`/groups/${group.id}/campaign`, S1.h)).active, false, "to'lovsiz guruhda ishlamaydi");
  await call(`/admin/groups/${group.id}/billing`, { enabled: true, trialDays: 7, graceDays: 1, monthlyPrice: 300000 }, T.h, "PUT");
  // Faqat 1-dars og'zaki vazifasi qarz; oraliq nazorat og'zakisi hisobga olinmaydi.
  let c = await get(`/groups/${group.id}/campaign`, S1.h);
  assert.deepEqual([c.count, c.debts.length, c.debts[0].label, c.debts[0].items[0].key], [1, 1, "1-dars", "task:" + task]);
  assert.deepEqual(c.items, [], "ishga tushirilmagan");
  assert.equal((await call(`/admin/groups/${group.id}/campaign/launch`, {}, S1.h)).status, 403);
  assert.equal((await call(`/admin/groups/${group.id}/campaign/launch`, {}, T.h)).status, 200);
  assert.equal((await call(`/groups/${group.id}/campaign/dec26-debts/ack`, {}, S1.h)).status, 200);
  const adm = await get(`/admin/groups/${group.id}/debts`, T.h);
  assert.deepEqual(adm.rows.map((r: any) => [r.count, r.read]), [[1, ["dec26-debts"]], [1, []]]);
  // Ochiq oy: Zoom'ga kelmagan, yozuvni ko'rmagan o'quvchida ham hamma topshiriq birdan ochiq; og'zaki savol qayta-qayta boshlanadi.
  const s0 = (await pool.query("INSERT INTO cls_live_sessions(group_id,lesson_id,title,starts_at,status,recording_state) VALUES($1,$2,'x','2026-12-05T14:00:00Z','ended','ready') RETURNING id", [group.id, lesson.id])).rows[0].id;
  await pool.query("INSERT INTO cls_marks(session_id,user_id,status) VALUES($1,$2,'absent')", [s0, S1.id]);
  const t2 = (await pool.query("INSERT INTO cls_tasks(lesson_id,title,prompt_uz) VALUES($1,'Vazifa 2','x') RETURNING id", [lesson.id])).rows[0].id;
  await pool.query("UPDATE cls_tasks SET pool=true WHERE lesson_id=$1", [mid.id]);
  const opened = async () => { const d = await camp.debtsOf(group.id, S1.id); return [!!d[0].watch, d[0].items.map((i: any) => i.open)]; };
  assert.deepEqual(await opened(), [true, [true, false]]);
  process.env.CLASS_OPEN_MONTH = "1";
  assert.deepEqual(await opened(), [false, [true, true]]);
  await pool.query("UPDATE cls_group_lessons SET due_at=now()+interval '1 day' WHERE group_id=$1 AND lesson_id=$2", [group.id, mid.id]);
  for (let i = 0; i < 4; i++) assert.equal((await call(`/groups/${group.id}/lessons/${mid.id}/oral/start`, {}, S1.h)).status, 200);
  process.env.CLASS_OPEN_MONTH = "0";
  assert.equal((await call(`/groups/${group.id}/lessons/${mid.id}/oral/start`, {}, S1.h)).status, 403);
  await pool.query("DELETE FROM cls_tasks WHERE id=$1", [t2]);
  // Yuborilgan (tekshirilmagan) — qarz emas; qaytarilgan — yana qarz.
  const sub = (await pool.query("INSERT INTO cls_submissions(task_id,group_id,user_id,status) VALUES($1,$2,$3,'returned') RETURNING id", [task, group.id, S1.id])).rows[0].id;
  assert.equal((await camp.debtsOf(group.id, S1.id))[0].items[0].returned, true);
  await pool.query("UPDATE cls_submissions SET status='submitted' WHERE id=$1", [sub]);
  assert.deepEqual(await camp.debtsOf(group.id, S1.id), []);
  // Muddat ichida: kabinet yopilmaydi, uzaytirish e'loni guruhga bir marta chiqadi.
  for (let i = 0; i < 2; i++) await camp.runCampaign(Date.parse("2027-01-02T12:00:00+05:00"), true);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_announcements WHERE group_id=$1 AND important", [group.id])).rows[0].n, 1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_members WHERE group_id=$1 AND debt_locked_at IS NOT NULL", [group.id])).rows[0].n, 0);
  // Muddat: faqat qarzdorning kabineti yopiladi, bir marta; o'qituvchi ochsa, qayta yopilmaydi.
  await camp.runCampaign(camp.DEBT_DEADLINE + 1000, true);
  const lessons = (u: any) => fetch(base + `/api/platform/class/groups/${group.id}/lessons`, { headers: { ...headers, ...u.h } });
  assert.equal((await lessons(S1)).status, 200);
  const lk = await lessons(S2);
  assert.deepEqual([lk.status, (await lk.json()).code], [403, "debt_locked"]);
  assert.equal((await get(`/groups/${group.id}/campaign`, S2.h)).locked, true);
  assert.equal((await call(`/admin/groups/${group.id}/members/${S2.id}/debt-lock`, { locked: false }, T.h)).status, 200);
  await camp.runCampaign(camp.DEBT_DEADLINE + 2000, true);
  assert.equal((await lessons(S2)).status, 200);
  // To'lov: 5-yanvargacha yopilmaydi, keyin yopiladi.
  const old = process.env.CLASS_PAY_FLOOR;
  delete process.env.CLASS_PAY_FLOOR;
  const g = { billing_enabled: true, grace_days: 0, trial_days: 7, monthly_price: 1 }, m = { trial_until: null, paid_until: new Date("2026-12-30T19:00:00Z"), promise_until: null, billing_exempt: false };
  assert.deepEqual([billingState(g, m, false, Date.parse("2027-01-05T18:00:00Z")).state, billingState(g, m, false, Date.parse("2027-01-05T19:00:01Z")).state], ["grace", "overdue"]);
  process.env.CLASS_PAY_FLOOR = old;
});

test("sinfxona to'lovi: sinov haftasi, chek, tasdiqlash, nasiya, darslarni yopish va ogohlantirib chiqarish", async () => {
  const { hashPassword } = await import("../server/auth");
  const { runBilling } = await import("../server/classroom-billing");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    const id = (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id;
    return { h: { "x-platform-session": login.token }, id };
  };
  const T = await mk("bill_admin", "admin"), S1 = await mk("bill_s1"), S2 = await mk("bill_s2"), S3 = await mk("bill_s3");
  const get = async (path: string, h: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...h } });
  const call = (path: string, body: unknown, h: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...h }, body: JSON.stringify(body) });

  const course = (await (await call("/admin/courses", { title: "To‘lovli kurs" }, T.h)).json()).course;
  const lesson = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T.h)).json()).lesson;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Sinov guruhi" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true, offerRequired: false }, T.h, "PATCH");
  await call(`/admin/groups/${group.id}/schedule`, { items: [{ lessonId: lesson.id, opensAt: new Date(Date.now() - 60000).toISOString(), dueAt: null }] }, T.h, "PUT");
  for (const [u, n, k] of [[S1, "Ali", 1], [S2, "Vali", 2], [S3, "Soli", 3]] as const)
    assert.equal((await (await call(`/invite/${group.invite_code}/join`, { phone: "+99890111223" + k, name: n }, u.h)).json()).status, "active");

  // To'lov yoqilmagan guruh — hech narsa o'zgarmaydi.
  assert.equal((await (await get(`/groups/${group.id}/home`, S1.h)).json()).billing, null);
  assert.equal((await call(`/admin/groups/${group.id}/billing`, { enabled: true, trialDays: 7, graceDays: 1, monthlyPrice: 300000 }, S1.h, "PUT")).status, 403);
  assert.equal((await call(`/admin/groups/${group.id}/billing`, { enabled: true, trialDays: 7, graceDays: 1, monthlyPrice: 300000 }, T.h, "PUT")).status, 200);

  // Sinov: 7 kun, darslar ochiq.
  const home = await (await get(`/groups/${group.id}/home`, S1.h)).json();
  assert.equal(home.billing.state, "trial");
  assert.equal(home.billing.price, 300000);
  assert.ok(Math.abs(Date.parse(home.billing.trialUntil) - Date.now() - 7 * 86400e3) < 60e3);
  assert.equal((await get(`/groups/${group.id}/lessons`, S1.h)).status, 200);

  // Chek yuborish: faqat rasm/PDF, bittadan.
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]).toString("base64");
  const today = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
  assert.equal((await call(`/groups/${group.id}/payments`, { amount: 300000, paidOn: today, file: { data: Buffer.from("salom dunyo bu matn").toString("base64"), mime: "text/plain", name: "a.txt" } }, S1.h)).status, 415);
  // O'quvchi summani matn bilan va xato yozdi ("500 000"); o'qituvchi tasdiqlashda chekdagi summani ("300 000.00") kiritadi.
  const sent = await call(`/groups/${group.id}/payments`, { amount: "500 000", paidOn: today, file: { data: jpg, mime: "image/jpeg", name: "chek.jpg" } }, S1.h);
  assert.equal(sent.status, 200);
  const pid = (await sent.json()).payment.id;
  assert.equal((await call(`/groups/${group.id}/payments`, { amount: 300000, paidOn: today, file: { data: jpg, mime: "image/jpeg", name: "chek.jpg" } }, S1.h)).status, 409);
  assert.equal((await get(`/payments/${pid}/file`, S2.h)).status, 404, "boshqa o'quvchi chekni ko'rmaydi");
  assert.equal((await get(`/payments/${pid}/file`, T.h)).status, 200);
  assert.equal((await (await get(`/groups/${group.id}/billing`, S1.h)).json()).info.state, "review");

  // Moliya: raqamlar va cheklar navbati.
  let fin = await (await get(`/staff/finance?group=${group.id}`, T.h)).json();
  assert.deepEqual([fin.counts.total, fin.counts.review, fin.counts.trial], [3, 1, 2]);
  assert.equal(fin.payments[0].status, "pending");
  assert.equal((await get(`/staff/finance`, S1.h)).status, 403);

  // Rad etish sababsiz bo'lmaydi; tasdiqlash +1 oy (qo'shilgan kundan).
  assert.equal((await call(`/admin/payments/${pid}/decide`, { action: "reject" }, T.h)).status, 400);
  assert.equal(Number((await pool.query("SELECT amount FROM cls_payments WHERE id=$1", [pid])).rows[0].amount), 500000);
  assert.equal((await call(`/admin/payments/${pid}/decide`, { action: "approve", amount: "12" }, T.h)).status, 400, "1 000 so'mdan kam summa qabul qilinmaydi");
  assert.equal((await call(`/admin/payments/${pid}/decide`, { action: "approve", amount: "300 000.00" }, T.h)).status, 200);
  const decided = (await pool.query("SELECT amount, note, status FROM cls_payments WHERE id=$1", [pid])).rows[0];
  assert.deepEqual([Number(decided.amount), decided.status], [300000, "approved"]);
  assert.match(decided.note, /Summa tuzatildi: 500 000 → 300 000 so‘m/);
  assert.equal((await call(`/admin/payments/${pid}/decide`, { action: "approve" }, T.h)).status, 409);
  const paid = (await (await get(`/groups/${group.id}/billing`, S1.h)).json()).info;
  assert.equal(paid.state, "paid");
  assert.ok(Date.parse(paid.paidUntil) - Date.now() > 27 * 86400e3);
  fin = await (await get(`/staff/finance?group=${group.id}`, T.h)).json();
  assert.equal(fin.monthSum, 300000);

  // Sinov tugadi, imtiyoz kuni ham o'tdi — darslar yopiladi, bosh sahifa, chat va to'lov ochiq.
  await pool.query("UPDATE cls_members SET trial_until=now()-interval '3 days' WHERE group_id=$1 AND user_id IN ($2,$3)", [group.id, S2.id, S3.id]);
  const locked = await get(`/groups/${group.id}/lessons`, S2.h);
  assert.equal(locked.status, 403);
  assert.equal((await locked.json()).code, "billing_locked");
  assert.equal((await get(`/groups/${group.id}/home`, S2.h)).status, 200);
  assert.equal((await get(`/groups/${group.id}/chat`, S2.h)).status, 200);
  assert.equal((await get(`/groups/${group.id}/lessons`, S1.h)).status, 200, "to'lagan o'quvchi ochiq");
  assert.equal((await get(`/groups/${group.id}/lessons`, T.h)).status, 200, "ustoz yopilmaydi");
  // 1 kun imtiyoz: muddati kecha o'tgan bo'lsa hali ochiq.
  await pool.query("UPDATE cls_members SET trial_until=now()-interval '2 hours' WHERE group_id=$1 AND user_id=$2", [group.id, S3.id]);
  assert.equal((await (await get(`/groups/${group.id}/billing`, S3.h)).json()).info.state, "grace");
  assert.equal((await get(`/groups/${group.id}/lessons`, S3.h)).status, 200);

  // Nasiya: belgilangan sanagacha ochiq.
  const later = new Date(Date.now() + 5 * 3600e3 + 5 * 86400e3).toISOString().slice(0, 10);
  assert.equal((await call(`/admin/groups/${group.id}/members/${S2.id}/billing`, { promiseUntil: later }, T.h, "PUT")).status, 200);
  assert.equal((await (await get(`/groups/${group.id}/billing`, S2.h)).json()).info.state, "promise");
  assert.equal((await get(`/groups/${group.id}/lessons`, S2.h)).status, 200);
  assert.equal((await call(`/admin/groups/${group.id}/members/${S2.id}/billing`, { promiseUntil: "2020-01-01" }, T.h, "PUT")).status, 400);

  // Ogohlantirib chiqarish: to'lamagan chiqariladi, nasiyadagi qoladi; bekor qilish ishlaydi.
  await pool.query("UPDATE cls_members SET trial_until=now()-interval '3 days' WHERE group_id=$1 AND user_id=$2", [group.id, S3.id]);
  const warn = await (await call(`/admin/groups/${group.id}/members/remove-unpaid`, { userIds: [S2.id, S3.id] }, T.h)).json();
  assert.equal(warn.warned, 2);
  assert.equal((await call(`/admin/groups/${group.id}/members/remove-unpaid`, { userIds: [S3.id], cancel: true }, T.h)).status, 200);
  assert.equal((await pool.query("SELECT removal_due_at FROM cls_members WHERE group_id=$1 AND user_id=$2", [group.id, S3.id])).rows[0].removal_due_at, null);
  await call(`/admin/groups/${group.id}/members/remove-unpaid`, { userIds: [S2.id, S3.id] }, T.h);
  await pool.query("UPDATE cls_members SET removal_due_at=now()-interval '1 minute' WHERE group_id=$1", [group.id]);
  await runBilling(true);
  const st = Object.fromEntries((await pool.query("SELECT user_id,status FROM cls_members WHERE group_id=$1", [group.id])).rows.map((r: any) => [r.user_id, r.status]));
  assert.deepEqual([st[S1.id], st[S2.id], st[S3.id]], ["active", "active", "removed"]);

  // Eslatmalar bir marta yuboriladi.
  await pool.query("UPDATE cls_members SET paid_until=now()+interval '2 days' WHERE group_id=$1 AND user_id=$2", [group.id, S1.id]);
  await runBilling(true);
  await runBilling(true);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_billing_notices WHERE group_id=$1 AND user_id=$2 AND kind='due-3'", [group.id, S1.id])).rows[0].n, 1);

  // Imtiyozli o'quvchi hech qachon yopilmaydi.
  await pool.query("UPDATE cls_members SET promise_until=NULL, trial_until=now()-interval '30 days' WHERE group_id=$1 AND user_id=$2", [group.id, S2.id]);
  assert.equal((await get(`/groups/${group.id}/lessons`, S2.h)).status, 403);
  await call(`/admin/groups/${group.id}/members/${S2.id}/billing`, { exempt: true }, T.h, "PUT");
  assert.equal((await get(`/groups/${group.id}/lessons`, S2.h)).status, 200);

  // Qo'lda to'lov: chek yo'q, darhol tasdiqlangan; kam summa — «qisman».
  await call(`/admin/groups/${group.id}/members/${S2.id}/billing`, { exempt: false }, T.h, "PUT");
  assert.equal((await get(`/groups/${group.id}/lessons`, S2.h)).status, 403);
  const until = new Date(Date.now() + 5 * 3600e3 + 14 * 86400e3).toISOString().slice(0, 10);
  assert.equal((await call(`/admin/groups/${group.id}/members/${S2.id}/payments`, { amount: 150000, paidOn: today, paidUntil: until, method: "cash" }, S1.h)).status, 403);
  assert.equal((await call(`/admin/groups/${group.id}/members/${S2.id}/payments`, { amount: 150000, paidOn: today, paidUntil: "2020-01-01" }, T.h)).status, 400);
  const man = await (await call(`/admin/groups/${group.id}/members/${S2.id}/payments`, { amount: 150000, paidOn: today, paidUntil: until, method: "cash", note: "naqd" }, T.h)).json();
  assert.equal(man.partial, true);
  assert.equal((await get(`/groups/${group.id}/lessons`, S2.h)).status, 200, "to'lov kiritilgach ochiladi");
  fin = await (await get(`/staff/finance?group=${group.id}`, T.h)).json();
  const v = fin.members.find((m: any) => m.userId === S2.id);
  assert.deepEqual([v.state, v.partial, v.lastPayment.amount, v.lastPayment.source], ["paid", true, 150000, "manual"]);
  assert.equal(fin.counts.partial, 1);
  const hist = await (await get(`/admin/groups/${group.id}/members/${S2.id}/payments`, T.h)).json();
  assert.deepEqual([hist.payments[0].source, hist.payments[0].has_file, hist.perLesson], ["manual", false, 25000]);

  // O'qituvchi bloki: to'langan bo'lsa ham yopiladi; ochish — faqat o'qituvchi (nasiya sanasi bilan).
  assert.equal((await call(`/admin/groups/${group.id}/members/${S2.id}/billing`, { blocked: true }, T.h, "PUT")).status, 200);
  const blk = await get(`/groups/${group.id}/lessons`, S2.h);
  assert.equal(blk.status, 403);
  assert.equal((await (await get(`/groups/${group.id}/billing`, S2.h)).json()).info.state, "blocked");
  assert.equal((await call(`/admin/groups/${group.id}/members/${S2.id}/billing`, { blocked: false, promiseUntil: later }, T.h, "PUT")).status, 200);
  assert.equal((await get(`/groups/${group.id}/lessons`, S2.h)).status, 200);

  // To'lov muddati kuni eslatmalari: kechasi — «ertaga», ertalab 9:00, tushdan keyin 13:00, tugashiga 1 soat qolganda; keyin — yopiladi.
  const due = Date.parse("2030-01-07T18:00:00+05:00");
  await pool.query("DELETE FROM cls_payments WHERE group_id=$1 AND user_id=$2 AND status='pending'", [group.id, S1.id]);
  await pool.query("UPDATE cls_groups SET grace_days=0 WHERE id=$1", [group.id]);
  await pool.query("UPDATE cls_members SET paid_until=NULL, promise_until=NULL, billing_exempt=false, trial_until=$3 WHERE group_id=$1 AND user_id=$2", [group.id, S1.id, new Date(due)]);
  const kinds = async () => (await pool.query("SELECT kind FROM cls_billing_notices WHERE group_id=$1 AND user_id=$2 AND kind LIKE 'trial%' AND ref=$3 ORDER BY kind", [group.id, S1.id, new Date(due).toISOString()])).rows.map((r: any) => r.kind);
  const { setClassNotifier } = await import("../server/classroom");
  const notes: any[] = [];
  setClassNotifier(async (_u, _g, n) => void notes.push(n));
  const at = (h: number, m = 0, dayBefore = false) => Date.parse(`2030-01-0${dayBefore ? 6 : 7}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00+05:00`);
  await runBilling(true, at(10, 0, true));
  await runBilling(true, at(8, 0));
  assert.deepEqual(await kinds(), ["trial-2"]);
  await runBilling(true, at(9, 5));
  await runBilling(true, at(13, 5));
  await runBilling(true, at(13, 30));
  await runBilling(true, at(17, 5));
  assert.deepEqual(await kinds(), ["trial-1h", "trial-2", "trial-am", "trial-noon"]);
  const msg = notes.find((n) => n.ref?.startsWith("trial2-"))!;
  assert.match(msg.title, /ertaga 18:00gacha/);
  assert.match(msg.body, /7-yanvar \(dushanba\), 18:00gacha.*@zamonaviytalimuz/);
  await runBilling(true, at(18, 1));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_billing_notices WHERE group_id=$1 AND user_id=$2 AND kind='locked'", [group.id, S1.id])).rows[0].n, 1);
  setClassNotifier((await import("../server/classroom-notify")).enqueueClassNotice);
});

test("yodlash videosi: o'qituvchi videoni ko'radi, AI faqat bo'laklarni tekshiradi, shubhalilari oldinda, muddat o'tsa video o'chadi", async () => {
  const { hashPassword } = await import("../server/auth");
  const { setTranscriber, setJudge, compareSampled, pruneRecitationVideos } = await import("../server/classroom-tasks");
  const mk = async (u: string, role = "student", isTest = false) => {
    const id = (await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role,is_test) VALUES($1,$1,$2,true,$3,$4) RETURNING id", [u, hashPassword("pass-" + u), role, isTest])).rows[0].id;
    const t = (await (await post("/api/platform/auth/password", { username: u, password: "pass-" + u })).json()).token;
    return { id, h: { "x-platform-session": t } };
  };
  const T = await mk("vid_admin", "admin"), X = await mk("vid_tester", "student", true), O = await mk("vid_other");
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const get = (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const text = "أَسْكُنُ فِي بَيْتٍ صَغِيرٍ مَعَ عَائِلَتِي. البَيْتُ هَادِئٌ وَ جَمِيلٌ، وَ فِيهِ غُرْفَتَانِ وَ مَطْبَخٌ وَ حَمَّامٌ. أُحِبُّ بَيْتِي كَثِيرًا.";
  // Bo'laklar: asl matndan uzluksiz parchalar — yuqori; boshqa gaplar — past.
  assert.ok(compareSampled(text, "اسكن في بيت صغير مع عائلتي البيت هادئ وجميل احب بيتي كثيرا", 15).percent >= 80);
  assert.ok(compareSampled(text, "انا طالب في المدرسة", 15).percent < 30);
  const course = (await (await call("/admin/courses", { title: "Video sinov" }, T.h)).json()).course;
  const content = { key: "v-01", position: 1, title: "1-dars", tasks: [{ title: "Savol-javob 1", textAr: text, promptAr: "أَيْنَ تَسْكُنُ؟", maxSeconds: 90, proctor: "off", video: true }] };
  const imp = await (await call(`/admin/courses/${course.id}/import-lesson`, content, T.h)).json();
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Video guruh" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true, offerRequired: false }, T.h, "PATCH");
  for (const u of [X, O]) await call(`/invite/${group.invite_code}/join`, { phone: "+99890" + String(Math.random()).slice(2, 9), name: "O‘quvchi" }, u.h);
  const lesson = await (await get(`/groups/${group.id}/lessons/${imp.lessonId}`, X.h)).json();
  const task = lesson.tasks[0];
  assert.equal(task.video, true);
  const wav = Buffer.concat([Buffer.from("RIFF"), randomBytes(600)]);
  const webmVideo = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), randomBytes(2000)]);
  const sampled = { total: 40, clips: [[0, 5], [17.5, 22.5], [35, 40]] };
  const submit = (extra: any) => call(`/groups/${group.id}/tasks/${task.id}/submit`, { audio: wav.toString("base64"), mime: "audio/wav", seconds: 40, sampled, ...extra }, X.h);
  assert.equal((await submit({})).status, 400, "video majburiy");
  let judgeSampled: boolean | undefined;
  setTranscriber(async () => ({ text: "اسكن في بيت صغير مع عائلتي البيت هادئ وجميل احب بيتي كثيرا" }));
  setJudge(async (_o: string, _s: string, lcs: number, s?: boolean) => ((judgeSampled = s), { percent: lcs, missing: [], wrong: [], extra: [], note: "" }));
  const row = async (id: string) => (await pool.query("SELECT auto, final_percent, ai_diff, pauses, flagged, (sampled IS NOT NULL) AS sampled, (video_key IS NOT NULL) AS video FROM cls_submissions WHERE id=$1", [id])).rows[0];
  const good = await (await submit({ video: webmVideo.toString("base64") })).json();
  assert.equal(judgeSampled, true, "AI'ga bo'laklar ekani aytiladi");
  const g1 = await row(good.id);
  assert.deepEqual([g1.auto, g1.sampled, g1.video, g1.ai_diff, g1.pauses], [true, true, true, null, null]);
  assert.ok(g1.final_percent >= 90);
  await pool.query("UPDATE cls_submissions SET status='returned' WHERE id=$1", [good.id]);
  setTranscriber(async () => ({ text: "انا طالب في المدرسة" }));
  const weak = await (await submit({ video: webmVideo.toString("base64") })).json();
  assert.ok((await row(weak.id)).final_percent < 50);
  // O'qituvchi: navbatda shubhali (past taklif) belgisi bilan, videoni ko'ra oladi.
  const review = await (await get(`/staff/submissions?group=${group.id}`, T.h)).json();
  assert.equal(review.counts.flagged, 1);
  assert.deepEqual([review.items[0].id, review.items[0].flagged, review.items[0].video, review.items[0].sampled], [weak.id, true, true, true]);
  const v = await (await get(`/submissions/${weak.id}/video`, T.h)).json();
  assert.ok(v.url.endsWith(`/submissions/${weak.id}/video-file`), "bucket bo'lmasa server orqali");
  const file = await get(`/submissions/${weak.id}/video-file`, T.h);
  assert.equal(file.headers.get("content-type"), "video/webm");
  assert.equal(Buffer.from(await file.arrayBuffer()).length, webmVideo.length);
  const part = await get(`/submissions/${weak.id}/video-file`, { ...T.h, Range: "bytes=10-19" });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), `bytes 10-19/${webmVideo.length}`);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), Buffer.from(webmVideo).subarray(10, 20));
  assert.equal((await get(`/submissions/${weak.id}/video`, X.h)).status, 200, "o'quvchi o'z videosini ko'radi");
  assert.equal((await get(`/submissions/${weak.id}/video`, O.h)).status, 404, "boshqa o'quvchi ko'rmaydi");
  // Qo'lda baholash — belgi olinadi.
  assert.equal((await call(`/submissions/${weak.id}/grade`, { score: 6, comment: "Yaxshiroq yodlang" }, T.h)).status, 200);
  assert.equal((await (await get(`/staff/submissions?group=${group.id}`, T.h)).json()).counts.flagged, 0);
  // Muddat: 60 kundan keyin video o'chadi, baho qoladi.
  assert.equal(await pruneRecitationVideos(Date.now() + 61 * 86400000, true), 2);
  assert.equal((await get(`/submissions/${weak.id}/video`, T.h)).status, 410);
  assert.equal((await pool.query("SELECT score FROM cls_submissions WHERE id=$1", [weak.id])).rows[0].score, 6);
  setTranscriber(undefined); setJudge(undefined);
});

test("B1: matnli qism, bo'limlar, iboralar vaqti, erkin gapirish videosi va B1 sinov kursi", async () => {
  const { hashPassword } = await import("../server/auth");
  const { setTranscriber, setSpeakJudge, speakFallback } = await import("../server/classroom-tasks");
  const mk = async (u: string, role = "student", isTest = false) => {
    const id = (await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role,is_test) VALUES($1,$1,$2,true,$3,$4) RETURNING id", [u, hashPassword("pass-" + u), role, isTest])).rows[0].id;
    const t = (await (await post("/api/platform/auth/password", { username: u, password: "pass-" + u })).json()).token;
    return { id, h: { "x-platform-session": t } };
  };
  const T = await mk("b1_admin", "admin"), S = await mk("b1_student");
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const get = (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const text = "يُعَدُّ النَّوْمُ الْمُرِيحُ مِنْ رَكَائِزِ أُسْلُوبِ الْحَيَاةِ الصِّحِّيِّ. تَجَنُّبُ اسْتِخْدَامِ الْأَجْهِزَةِ الْإِلِكْتْرُونِيَّةِ.";
  const words = ["نَوْمٌ مُرِيحٌ:rohatli uyqu", "رَكِيزَةٌ:ustun", "تَهْوِيَةٌ:shamollatish", "عَشَاءٌ خَفِيفٌ:yengil kechki ovqat"].map((x) => ({ ar: x.split(":")[0], uz: x.split(":")[1] }));
  const lesson = {
    key: "b1-01", position: 1, title: "1-dars",
    quick: { questions: [{ q: "S", options: ["a", "b"], correct: 0 }] },
    quiz: { questions: [{ q: "Q", options: ["a", "b"], correct: 0 }] },
    parts: [
      { kind: "quiz", title: "Matnni tushunish", section: "text", text, textTitle: "خَمْسُ نَصَائِحَ", intro: "Matnni o‘qing", questions: [{ q: "T", options: ["a", "b"], correct: 0 }] },
      { kind: "vocab", title: "Iboralar", section: "iboralar", seconds: 20, words, exam: [{ q: "I", options: ["a", "b"], correct: 0 }, { type: "order", q: "Tartiblang", words: ["أ", "ب", "ج"] }] },
    ],
    tasks: [{ title: "Iboralar bilan gapirish", textAr: "مِنْ وِجْهَةِ نَظَرِي، ... / عَلَى سَبِيلِ الْمِثَالِ، ...", promptAr: "تَحَدَّثْ عَنْ أَسَالِيبِ التَّعَلُّمِ", promptUz: "O‘rganish usullari haqida gapiring", mode: "speak", minSeconds: 50, maxSeconds: 75, proctor: "off", shadow: false }],
  };
  // B1 sinov kursi A1 dan alohida yaratiladi.
  const seed = await (await fetch(base + "/api/platform/class/service/a1-pilot", { method: "POST", headers, body: JSON.stringify({ course: "b1", lessons: [lesson] }) })).json();
  const c = (await pool.query("SELECT c.title, c.level, g.name FROM cls_courses c JOIN cls_groups g ON g.course_id=c.id WHERE g.id=$1", [seed.groupId])).rows[0];
  assert.deepEqual([c.title, c.level, c.name], ["B1 kursi (sinov)", "B1", "B1 sinov guruhi"]);
  assert.equal((await pool.query("SELECT task_hours FROM cls_groups WHERE id=$1", [seed.groupId])).rows[0].task_hours, 48, "vazifalar muddati — 48 soat");
  // Haqiqiy kurs guruhi: bir marta yaratiladi, jadval hafta kunlari bo'yicha, yagona sinov sanasi bilan.
  const spec = { key: "b1b2-2026", name: "B1/B2", course: "b1", courseTitle: "Arab tili B1/B2", inviteCode: "b1-b2-test", startDate: "2026-12-02", weekdays: [1, 3, 5], time: "20:00", trialUntil: "2026-12-07" };
  const cg = await (await fetch(base + "/api/platform/class/service/course-groups", { method: "POST", headers, body: JSON.stringify({ groups: [spec] }) })).json();
  assert.equal(cg.groups[0].created, true);
  assert.equal(cg.groups[0].inviteCode, "b1-b2-test");
  const again = await (await fetch(base + "/api/platform/class/service/course-groups", { method: "POST", headers, body: JSON.stringify({ groups: [spec] }) })).json();
  assert.deepEqual([again.groups[0].created, again.groups[0].groupId], [false, cg.groups[0].groupId], "qayta chaqirilsa yangi guruh yaratilmaydi");
  const rg = (await pool.query("SELECT g.billing_enabled,g.auto_approve,g.offer_required,g.grace_days,g.trial_until,c.title FROM cls_groups g JOIN cls_courses c ON c.id=g.course_id WHERE g.id=$1", [cg.groups[0].groupId])).rows[0];
  assert.deepEqual([rg.billing_enabled, rg.auto_approve, rg.offer_required, rg.grace_days, rg.title], [true, true, true, 0, "Arab tili B1/B2"]);
  assert.equal(new Date(rg.trial_until).toISOString(), "2026-12-07T18:59:59.000Z");
  const op = (await pool.query("SELECT opens_at FROM cls_group_lessons WHERE group_id=$1 ORDER BY opens_at", [cg.groups[0].groupId])).rows;
  assert.equal(new Date(op[0].opens_at).toISOString(), "2026-12-02T15:00:00.000Z", "birinchi dars — 2-dekabr chorshanba 20:00");
  await fetch(base + "/api/platform/class/service/course-groups", { method: "POST", headers: { ...headers, "x-platform-key": "wrong" }, body: "{}" }).then((r) => assert.equal(r.status, 403));
  await pool.query("UPDATE cls_courses SET title='B1 kursi (sinov)' WHERE id=$1", [seed.courseId]);
  // Yagona sinov sanasi: qachon qo'shilsa ham sinov shu kuni tugaydi.
  const S2 = await mk("b1_student2");
  const j2 = await (await call(`/invite/b1-b2-test/join`, { phone: "+99891" + String(Math.random()).slice(2, 9), name: "Kech qo‘shilgan", agreement: await agreement() }, S2.h)).json();
  assert.equal(j2.status, "active", "avtomatik qabul");
  const bi = await (await get(`/groups/${cg.groups[0].groupId}/billing`, S2.h)).json();
  assert.equal(new Date(bi.info.trialUntil).toISOString(), "2026-12-07T18:59:59.000Z", "sinov hammaga bitta kunda tugaydi");
  // Oddiy guruh orqali o'quvchi sifatida tekshiramiz.
  const group = (await (await call("/admin/groups", { courseId: seed.courseId, name: "B1 guruh" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true, offerRequired: false }, T.h, "PATCH");
  await call(`/invite/${group.invite_code}/join`, { phone: "+99890" + String(Math.random()).slice(2, 9), name: "B1 o‘quvchi" }, S.h);
  const lessonId = (await pool.query("SELECT id FROM cls_lessons WHERE course_id=$1", [seed.courseId])).rows[0].id;
  await pool.query("INSERT INTO cls_group_lessons(group_id,lesson_id,opens_at) VALUES($1,$2,now()-interval '1 hour') ON CONFLICT (group_id,lesson_id) DO UPDATE SET opens_at=EXCLUDED.opens_at", [group.id, lessonId]);
  const l = await (await get(`/groups/${group.id}/lessons/${lessonId}`, S.h)).json();
  assert.deepEqual(l.parts.map((p: any) => [p.section, p.hasText, p.seconds]), [["text", true, null], ["iboralar", false, 20]]);
  // Zanjir (navbat bilan ochilish) alohida testda — bu yerda qismlarning mazmuni tekshiriladi.
  await pool.query("UPDATE users SET is_test=true WHERE id=$1", [S.id]);
  const ta = await (await call(`/groups/${group.id}/parts/${l.parts[0].id}/attempts`, {}, S.h)).json();
  assert.deepEqual([ta.text, ta.textTitle, ta.intro], [text, "خَمْسُ نَصَائِحَ", "Matnni o‘qing"]);
  const tts = await call(`/groups/${group.id}/tts`, { source: "text", id: l.parts[0].id, index: 1 }, S.h);
  assert.equal(tts.status, 404, "B1 matni ovozlanmaydi — faqat og'zaki matnlar");
  const itts = await call(`/groups/${group.id}/tts`, { source: "word", id: l.parts[1].id, index: 0 }, S.h);
  assert.equal(itts.status, 404, "B1 iboralari ovozlanmaydi");
  await call(`/groups/${group.id}/parts/${l.parts[1].id}/learned`, {}, S.h);
  const ia = await (await call(`/groups/${group.id}/parts/${l.parts[1].id}/attempts`, {}, S.h)).json();
  assert.deepEqual([...ia.perQuestion].sort(), [20, 45], "iboralar: vaqt savol uzunligiga qarab (qisqasi 20 s), gap tuzish — 45");
  {
    const { questionSeconds } = await import("../server/classroom-a1");
    const long = { q: "اِخْتَرِ الْعِبَارَةَ الْمُنَاسِبَةَ لِلسِّيَاقِ: " + "أَ".repeat(150), options: ["…ga oid", "Masalan", "Umuman olganda", "Shunga qaramay"] };
    const mid = { q: "«فِيمَا يَتَعَلَّقُ بِـ...» iborasining ma’nosi?", options: ["…ga oid, …ga kelsak", "Umuman olganda, …", "Masalan, …", "Xulosa qilib aytganda, …"] };
    assert.deepEqual([questionSeconds({ q: "Rasm", options: ["أب", "أم"] }), questionSeconds(mid), questionSeconds(long), questionSeconds({ type: "match", pairs: [1, 2, 3, 4, 5] })], [20, 35, 45, 40]);
  }
  // Erkin gapirish: kamida 50 soniya; AI bo'laklarni baholaydi; AI bo'lmasa — arabcha so'zlar soni bo'yicha.
  const task = l.tasks[0];
  assert.deepEqual([task.mode, task.min_seconds], ["speak", 50]);
  const wav = Buffer.concat([Buffer.from("RIFF"), randomBytes(600)]);
  const sampled = { total: 60, clips: [[0, 5], [27.5, 32.5], [55, 60]] };
  const submit = (seconds: number) => call(`/groups/${group.id}/tasks/${task.id}/submit`, { audio: wav.toString("base64"), mime: "audio/wav", seconds, sampled }, S.h);
  assert.equal((await submit(30)).status, 400, "kamida 50 soniya");
  let seen: any = null;
  setTranscriber(async () => ({ text: "من وجهة نظري التعلم التطبيقي افضل على سبيل المثال اكتب كل يوم" }));
  setSpeakJudge(async (topic: string, phrases: string, spoken: string, s: boolean) => ((seen = { topic, phrases, spoken, s }), { percent: 88, missing: [], wrong: [], extra: ["مِنْ وِجْهَةِ نَظَرِي"], note: "Yaxshi" }));
  const r0 = await (await submit(62)).json();
  const r = (await pool.query("SELECT final_percent, ai_diff, pauses, ai_judge FROM cls_submissions WHERE id=$1", [r0.id])).rows[0];
  assert.deepEqual([r.final_percent, r.ai_diff, r.pauses, r.ai_judge.extra], [88, null, null, ["مِنْ وِجْهَةِ نَظَرِي"]]);
  await pool.query("UPDATE cls_submissions SET status='returned' WHERE id=$1", [r0.id]);
  assert.ok(seen.s && seen.topic.includes("O‘rganish usullari") && seen.phrases.includes("عَلَى سَبِيلِ الْمِثَالِ"));
  setSpeakJudge(null);
  const fb0 = await (await submit(60)).json();
  const fb = { finalPercent: (await pool.query("SELECT final_percent FROM cls_submissions WHERE id=$1", [fb0.id])).rows[0].final_percent };
  assert.equal(fb.finalPercent, speakFallback("من وجهة نظري التعلم التطبيقي افضل على سبيل المثال اكتب كل يوم"));
  assert.ok(speakFallback("hello world") === 0);
  // Telefon video faylni tayyorlaguncha o'tgan vaqt qo'shilib, uzunlik biroz ortiq kelsa — rad etilmaydi, eng ko'p qiymatga keltiriladi.
  await pool.query("UPDATE cls_submissions SET status='returned' WHERE id=$1", [fb0.id]);
  const over = await submit(task.max_seconds + 15);
  assert.equal(over.status, 200, await over.clone().text());
  assert.equal((await pool.query("SELECT audio_seconds FROM cls_submissions WHERE id=$1", [(await over.json()).id])).rows[0].audio_seconds, task.max_seconds);
  setTranscriber(undefined); setSpeakJudge(undefined);
});

test("shaxsiy xabarlar: boshqa o'qituvchi hisobiga yozilgani admin kabinetida ko'rinadi, Telegram «Reply» bilan javob boradi", async () => {
  const { hashPassword } = await import("../server/auth");
  const { processClassNotices, setPushSender } = await import("../server/classroom-notify");
  const bot = await import("../server/payment-bot");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    const id = (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id;
    return { h: { "x-platform-session": login.token }, id };
  };
  const get = async (path: string, extra: Record<string, string>) => (await fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } })).json();
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const U = await mk("dm_umid_admin", "admin"), A = await mk("dm_main_admin", "admin"), S = await mk("dm_student");
  const course = (await (await call("/admin/courses", { title: "DM kurs" }, U.h)).json()).course;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "DM guruh" }, U.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true }, U.h, "PATCH");
  assert.equal((await (await call(`/invite/${group.invite_code}/join`, { phone: "+998901112233", name: "Gulnoza", agreement: await agreement() }, S.h)).json()).status, "active");
  const ask = (await (await call(`/groups/${group.id}/chat`, { body: "To‘lovni bo‘lib to‘lasam bo‘ladimi?", to: U.id }, S.h)).json()).message;
  // Asosiy admin hisobi: o'quvchining «Umid Admin»ga yozgani ko'rinadi va o'sha hisob nomidan javob beradi.
  const inbox = await get("/staff/inbox?filter=dm", A.h);
  const t = inbox.threads.find((x: any) => x.userId === S.id);
  assert.deepEqual([t?.via, t?.unread, t?.last?.body], [U.id, 1, "To‘lovni bo‘lib to‘lasam bo‘ladimi?"]);
  const thread = await get(`/groups/${group.id}/chat?with=${S.id}&via=${U.id}`, A.h);
  assert.deepEqual(thread.messages.map((m: any) => m.id), [ask.id]);
  const ans = await (await call(`/groups/${group.id}/chat`, { body: "Ha, bo‘ladi", to: S.id, as: U.id }, A.h)).json();
  assert.equal(ans.message.senderId, U.id);
  const un = (await get(`/staff/inbox?filter=unread`, A.h)).threads.filter((x: any) => x.type === "dm" && x.groupId === group.id);
  assert.equal(un.length, 0, "o'qildi " + JSON.stringify(un));
  assert.equal((await call(`/groups/${group.id}/chat`, { body: "x", to: U.id, as: U.id }, S.h)).status, 403, "o'quvchi boshqa nomidan yozolmaydi");
  // Telegram: «Umid Admin» botga ulangan — xabar Telegram'ga boradi, «Reply» javobi o'quvchiga tushadi.
  const env = { ...process.env };
  process.env.TELEGRAM_BOT_TOKEN = "123456789:abcdefghijklmnopqrstuvwxyz_123456";
  process.env.TELEGRAM_WEBHOOK_SECRET = "test_payment_webhook_secret_1234567890";
  process.env.APP_URL = "https://tube.test";
  const sent: any[] = [];
  bot.setBotCallForTests((async (method: string, body: any) => (sent.push({ method, body }), { message_id: 700 + sent.length })) as any);
  setPushSender(async () => undefined);
  try {
    await pool.query("INSERT INTO telegram_bot_links(user_id,telegram_user_id,chat_id) VALUES($1,'555001','555001')", [U.id]);
    await pool.query("UPDATE notification_outbox SET next_attempt_at=now() WHERE kind='class_notice'");
    await pool.query("UPDATE notification_outbox SET state='sent' WHERE kind='class_notice' AND NOT (payload->>'dmFrom' IS NOT NULL)");
    await processClassNotices(50);
    const note = sent.find((x) => x.method === "sendMessage" && String(x.body.text).includes("To‘lovni bo‘lib"));
    assert.ok(note && /Reply/.test(note.body.text), "Telegram'ga javob berish ko'rsatmasi bilan keladi");
    const msgId = 700 + sent.indexOf(note) + 1;
    const upd = { update_id: 99001, message: { message_id: 5, text: "Telegramdan javob", from: { id: 555001 }, chat: { id: 555001, type: "private" }, reply_to_message: { message_id: msgId } } };
    await pool.query("INSERT INTO notification_outbox(kind,reference_id,payload) VALUES('telegram_update','99001',$1)", [JSON.stringify({ update: upd })]);
    await bot.processPaymentOutbox(20);
    const after = await get(`/groups/${group.id}/chat?with=${U.id}`, S.h);
    assert.deepEqual(after.messages.map((m: any) => [m.senderId, m.body]).slice(-1), [[U.id, "Telegramdan javob"]]);
    assert.ok(sent.some((x) => String(x.body?.text || "").startsWith("✅ Javob yuborildi")));
  } finally {
    bot.setBotCallForTests(undefined);
    setPushSender(undefined);
    for (const k of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "APP_URL"]) env[k] === undefined ? delete process.env[k] : (process.env[k] = env[k]);
  }
});

test("o'quvchini boshqa guruhga o'tkazish: to'lov holati va cheklar ko'chadi, faqat guruh o'zgaradi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    const id = (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id;
    return { h: { "x-platform-session": login.token }, id };
  };
  const get = async (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const A = await mk("mv_admin", "admin"), T = await mk("mv_teacher"), O = await mk("mv_other"), S = await mk("mv_student");
  for (const login of ["mv_teacher", "mv_other"]) assert.equal((await call("/admin/staff", { login, role: "teacher" }, A.h)).status, 200);
  const course = (await (await call("/admin/courses", { title: "MV kurs" }, T.h)).json()).course;
  const g1 = (await (await call("/admin/groups", { courseId: course.id, name: "MV A1" }, T.h)).json()).group;
  const g2 = (await (await call("/admin/groups", { courseId: course.id, name: "MV B1" }, T.h)).json()).group;
  const foreign = (await (await call("/admin/groups", { courseId: (await (await call("/admin/courses", { title: "Boshqa" }, O.h)).json()).course.id, name: "Begona" }, O.h)).json()).group;
  await call(`/admin/groups/${g1.id}`, { autoApprove: true }, T.h, "PATCH");
  assert.equal((await (await call(`/invite/${g1.invite_code}/join`, { phone: "+998901234567", name: "Gulnoza", agreement: await agreement() }, S.h)).json()).status, "active");
  await pool.query("UPDATE cls_members SET paid_until=now()+interval '20 days', billing_exempt=false WHERE group_id=$1 AND user_id=$2", [g1.id, S.id]);
  await pool.query(
    "INSERT INTO cls_payments(group_id,user_id,amount,paid_on,file_key,file_mime,file_name,file_size,status) VALUES($1,$2,300000,current_date,'k','image/jpeg','chek.jpg',10,'approved')",
    [g1.id, S.id],
  );
  const before = (await pool.query("SELECT paid_until FROM cls_members WHERE group_id=$1 AND user_id=$2", [g1.id, S.id])).rows[0].paid_until;
  // qidirib topadi
  const found = await (await get(`/staff/students?q=gulno`, T.h)).json();
  assert.deepEqual(found.students.map((x: any) => [x.user_id, x.group_id]), [[S.id, g1.id]]);
  // begona guruhga yoki boshqa o'qituvchi o'tkaza olmaydi
  assert.equal((await call(`/staff/students/${S.id}/move`, { from: g1.id, to: foreign.id }, T.h)).status, 404);
  assert.equal((await call(`/staff/students/${S.id}/move`, { from: g1.id, to: g2.id }, O.h)).status, 404);
  assert.equal((await call(`/staff/students/${S.id}/move`, { from: g1.id, to: g1.id }, T.h)).status, 400);
  const moved = await (await call(`/staff/students/${S.id}/move`, { from: g1.id, to: g2.id }, T.h)).json();
  assert.deepEqual([moved.moved, moved.to.name], [true, "MV B1"]);
  const rows = (await pool.query("SELECT group_id, status, paid_until, phone, display_name FROM cls_members WHERE user_id=$1 ORDER BY status", [S.id])).rows;
  assert.deepEqual(rows.map((r: any) => [r.group_id, r.status]), [[g2.id, "active"], [g1.id, "removed"]]);
  assert.equal(rows[0].paid_until.getTime(), before.getTime(), "to'langan muddat o'zgarmaydi");
  assert.deepEqual([rows[0].phone, rows[0].display_name], ["+998901234567", "Gulnoza"]);
  assert.equal((await pool.query("SELECT group_id FROM cls_payments WHERE user_id=$1", [S.id])).rows[0].group_id, g2.id, "cheklar ham ko'chadi");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_agreements WHERE user_id=$1 AND group_id=$2", [S.id, g2.id])).rows[0].n, 1);
  assert.equal((await get(`/groups/${g2.id}/home`, S.h)).status, 200, "yangi guruh ochiladi");
  assert.equal((await get(`/groups/${g1.id}/home`, S.h)).status, 403, "eski guruh yopiladi");
  assert.equal((await call(`/staff/students/${S.id}/move`, { from: g1.id, to: g2.id }, T.h)).status, 404, "qayta o'tkazib bo'lmaydi");
  // qaytarish ham ishlaydi (eski «chiqarilgan» yozuv yangilanadi)
  assert.equal((await call(`/staff/students/${S.id}/move`, { from: g2.id, to: g1.id }, T.h)).status, 200);
  assert.equal((await pool.query("SELECT status FROM cls_members WHERE group_id=$1 AND user_id=$2", [g1.id, S.id])).rows[0].status, "active");
});

test("sinov havolasi: mehmon ro'yxatsiz ochiq darsni ishlaydi, natijasi haqiqiy guruhga tushmaydi, qo'shilsa qolgan darslarga to'laydi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const get = (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const T = await mk("demo_admin", "admin");
  const course = (await (await call("/admin/courses", { title: "Demo kurs" }, T.h)).json()).course;
  const l1 = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T.h)).json()).lesson;
  const l2 = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "2-dars" }, T.h)).json()).lesson;
  const questions = [{ q: "ما اسمك؟", options: ["أحمد", "كتاب"], correct: 0 }, { q: "أين البيت؟", options: ["هناك", "أمس"], correct: 0 }];
  for (const l of [l1, l2]) assert.equal((await call(`/admin/lessons/${l.id}/quiz`, { questions, maxAttempts: 3 }, T.h, "PUT")).status, 200);
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Demo A1" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true }, T.h, "PATCH");
  assert.equal((await call(`/admin/groups/${group.id}/billing`, { enabled: true, monthlyPrice: 600000, trialDays: 0 }, T.h, "PUT")).status, 200);
  // 3 ta dars o'tgan: birinchisi 2 soat oldin, yozuvi tayyor.
  const ago = (h: number) => new Date(Date.now() - h * 3600e3).toISOString();
  const s1 = (await pool.query("INSERT INTO cls_live_sessions(group_id,lesson_id,title,starts_at,duration_minutes,status,started_at,ended_at,recording_state,recording_key) VALUES($1,$2,'1-dars',$3,60,'ended',$3,$4,'ready','rec1.mp4') RETURNING id", [group.id, l1.id, ago(50), ago(49)])).rows[0];
  const s2 = (await pool.query("INSERT INTO cls_live_sessions(group_id,lesson_id,title,starts_at,duration_minutes,status,started_at,ended_at,recording_state,recording_key) VALUES($1,$2,'2-dars',$3,60,'ended',$3,$4,'ready','rec2.mp4') RETURNING id", [group.id, l2.id, ago(26), ago(25)])).rows[0];
  await pool.query("INSERT INTO cls_live_sessions(group_id,title,starts_at,duration_minutes,status) VALUES($1,'3-dars',$2,60,'ended')", [group.id, ago(2)]);

  // O'qituvchi havolani yoqadi: standart — faqat 1-dars ochiq.
  const on = await (await call(`/admin/groups/${group.id}/demo`, { enabled: true }, T.h, "PUT")).json();
  assert.ok(/^[a-z0-9]{8}$/.test(on.code));
  assert.deepEqual(on.lessons, [l1.id]);
  assert.ok(!(await (await get("/admin/groups", T.h)).json()).groups.some((g: any) => g.demo_of), "sinov nusxasi guruhlar ro'yxatida ko'rinmaydi");

  // Ommaviy sahifa: kirishsiz.
  const pub = await (await fetch(base + "/api/platform/class/demo/" + on.code, { headers })).json();
  assert.deepEqual([pub.offer.groupName, pub.offer.openLessons.map((l: any) => l.id), pub.offer.pricing.held, pub.offer.pricing.remaining, pub.offer.pricing.now], ["Demo A1", [l1.id], 3, 9, 450000]);
  assert.equal((await fetch(base + "/api/platform/class/demo/yoqkod12", { headers })).status, 404);

  // Mehmon: telefon va parolsiz hisob.
  const guest = await (await post("/api/platform/auth/guest", { name: "Aziz" })).json();
  assert.equal(guest.user.isGuest, true);
  const G = { "x-platform-session": guest.token };
  const enter = await (await call(`/demo/${on.code}/enter`, {}, G)).json();
  assert.ok(enter.groupId && enter.groupId !== group.id && !enter.real);
  const shadow = enter.groupId;
  const lessons = (await (await get(`/groups/${shadow}/lessons`, G)).json()).lessons;
  assert.deepEqual(lessons.map((l: any) => [l.unlocked, l.reason]), [[true, "open"], [false, "demo"]]);
  assert.equal((await get(`/groups/${group.id}/lessons`, G)).status, 403, "haqiqiy guruh yopiq");
  const home = await (await get(`/groups/${shadow}/home`, G)).json();
  assert.deepEqual([home.demo.groupId, home.demo.pricing.now, home.billing], [group.id, 450000, null]);
  const demoFlow = await (await get(`/groups/${shadow}/flow`, G)).json();
  assert.ok(demoFlow.lessons[0].steps.every((x: any) => x.state !== "overdue"), "sinovda muddat yo'q");
  // Test ishlaydi; 2-dars yopiq.
  const a = await (await call(`/groups/${shadow}/lessons/${l1.id}/attempts`, {}, G)).json();
  const r = await (await call(`/attempts/${a.attemptId}/submit`, { answers: a.questions.map((q: any) => q.options.indexOf(q.options.find((o: string) => ["أحمد", "هناك"].includes(o)))) }, G)).json();
  assert.equal(r.percent, 100);
  assert.equal((await call(`/groups/${shadow}/lessons/${l2.id}/attempts`, {}, G)).status, 403);
  // Natijalar: faqat o'zi; haqiqiy guruh reytingida yo'q.
  const res = await (await get(`/groups/${shadow}/results`, G)).json();
  assert.deepEqual([res.leaderboard.length, res.me.rank], [1, 1]);
  const realBoard = await (await get(`/groups/${group.id}/results`, T.h)).json();
  assert.ok(!realBoard.leaderboard.some((x: any) => x.name === "Aziz"));
  // Chat, to'lov — sinovda yopiq; o'qilmaganlar 0.
  assert.equal((await call(`/groups/${shadow}/chat`, { body: "salom" }, G)).status, 403);
  assert.equal((await (await get(`/groups/${shadow}/chat/unread`, G)).json()).unread, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_messages WHERE group_id=$1", [shadow])).rows[0].n, 0);
  // Dars yozuvi: faqat ochiq dars (1-dars) uchun ruxsat.
  assert.notEqual((await get(`/live/${s1.id}/recording`, G)).status, 403);
  assert.equal((await get(`/live/${s2.id}/recording`, G)).status, 403);
  const live = await (await get(`/groups/${shadow}/live`, G)).json();
  assert.deepEqual([live.demo, live.past.map((x: any) => x.id)], [true, [s1.id]]);
  // Mehmon to'g'ridan-to'g'ri qo'shila olmaydi — avval ro'yxatdan o'tadi (shu hisob oddiy hisobga aylanadi).
  assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: "+998901110022", name: "Aziz Karimov", agreement: await agreement() }, G)).status, 409);
  const up = await post("/api/platform/auth/guest/upgrade", { phone: "+998901110022", fullName: "Aziz Karimov", passcode: "1234" }, G);
  assert.equal(up.status, 200);
  assert.equal((await up.json()).user.isGuest, false);
  const joined = await (await call(`/invite/${group.invite_code}/join`, { phone: "+998901110022", name: "Aziz Karimov", agreement: await agreement() }, G)).json();
  assert.equal(joined.status, "active");
  const my = await (await get("/my", G)).json();
  assert.deepEqual(my.groups.map((g: any) => g.id), [group.id], "sinov nusxasi ro'yxatdan yo'qoladi");
  const billing = await (await get(`/groups/${group.id}/billing`, G)).json();
  assert.deepEqual([billing.info.firstPayment.remaining, billing.info.firstPayment.amount], [9, 450000]);
  // Kech qo'shilgan: oldingi darslar vazifasiga qo'shilgandan 48 soat.
  const flow = await (await get(`/groups/${group.id}/flow`, G)).json();
  const main1 = flow.lessons[0].steps.find((x: any) => x.key === "main");
  assert.ok(main1.dueAt > Date.now() + 47 * 3600e3, "48 soat");
  // Statistika va havolani yangilash/o'chirish.
  const st = await (await get(`/admin/groups/${group.id}/demo`, T.h)).json();
  assert.deepEqual([st.stats.visitors, st.stats.tried, st.stats.joined], [1, 1, 1]);
  const again = await (await call(`/admin/groups/${group.id}/demo`, { enabled: true, regenerate: true, lessons: [l1.id, l2.id] }, T.h, "PUT")).json();
  assert.notEqual(again.code, on.code);
  assert.equal((await fetch(base + "/api/platform/class/demo/" + on.code, { headers })).status, 404, "eski havola ishlamaydi");
  await call(`/admin/groups/${group.id}/demo`, { enabled: false }, T.h, "PUT");
  assert.equal((await fetch(base + "/api/platform/class/demo/" + again.code, { headers })).status, 404);
});

test("sinov havolasidan ariza: chek + rozilik, o'qituvchi tasdiqlaydi, to'lov qolgan darslar bo'yicha davom etadi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const get = (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const T = await mk("jr_admin", "admin");
  const course = (await (await call("/admin/courses", { title: "Ariza kurs" }, T.h)).json()).course;
  await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T.h);
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Ariza A1" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}/billing`, { enabled: true, monthlyPrice: 600000, trialDays: 7 }, T.h, "PUT");
  const ago = (h: number) => new Date(Date.now() - h * 3600e3).toISOString();
  for (const h of [50, 26, 2]) await pool.query("INSERT INTO cls_live_sessions(group_id,title,starts_at,duration_minutes,status) VALUES($1,'dars',$2,60,'ended')", [group.id, ago(h)]);
  const on = await (await call(`/admin/groups/${group.id}/demo`, { enabled: true }, T.h, "PUT")).json();
  const pub = await (await fetch(base + "/api/platform/class/demo/" + on.code, { headers })).json();
  assert.equal(pub.offer.joinCode, undefined, "taklif kodi sinov sahifasida ko'rinmaydi");

  const guest = await (await post("/api/platform/auth/guest", { name: "Bek" })).json();
  const G = { "x-platform-session": guest.token };
  const shadow = (await (await call(`/demo/${on.code}/enter`, {}, G)).json()).groupId;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64").toString("base64");
  const body = { fullName: "Bek Aliyev", phone: "+998901234321", agree: true, file: { data: png, mime: "image/png", name: "chek.png" } };
  assert.equal((await call(`/groups/${shadow}/join-request`, body, G)).status, 409, "mehmon avval ro'yxatdan o'tadi");
  assert.equal((await post("/api/platform/auth/guest/upgrade", { phone: "+998901234321", fullName: "Bek Aliyev", passcode: "1234" }, G)).status, 200);
  const info = await (await get(`/groups/${shadow}/join-request`, G)).json();
  assert.deepEqual([info.price.amount, info.price.remaining, info.request, info.joined, info.me.phone], [450000, 9, null, false, "+998901234321"]);
  assert.equal((await call(`/groups/${shadow}/join-request`, { ...body, agree: false }, G)).status, 400, "rozilik shart");
  const { file: _f, ...noFile } = body;
  assert.equal((await call(`/groups/${shadow}/join-request`, noFile, G)).status, 400, "chek shart");
  const sent = await (await call(`/groups/${shadow}/join-request`, body, G)).json();
  assert.deepEqual([sent.request.status, sent.request.amount, sent.joined], ["pending", 450000, false]);
  assert.equal((await call(`/groups/${shadow}/join-request`, body, G)).status, 409, "bitta ariza");
  assert.equal((await get(`/groups/${group.id}/lessons`, G)).status, 403, "tasdiqlanmaguncha guruh yopiq");
  // O'qituvchi: ro'yxat, chek, rad etish (sabab shart), keyin qayta ariza va tasdiqlash.
  const list = await (await get("/staff/join-requests", T.h)).json();
  const req1 = list.requests.find((r: any) => r.full_name === "Bek Aliyev");
  assert.deepEqual([list.pending >= 1, req1.status, req1.amount, req1.remaining], [true, "pending", 450000, 9]);
  assert.equal((await get(`/join-requests/${req1.id}/file`, T.h)).status, 200);
  assert.equal((await call(`/admin/join-requests/${req1.id}/decide`, { action: "reject" }, T.h)).status, 400);
  assert.equal((await call(`/admin/join-requests/${req1.id}/decide`, { action: "reject", reason: "Kartaga pul tushmadi" }, T.h)).status, 200);
  const rej = await (await get(`/groups/${shadow}/join-request`, G)).json();
  assert.deepEqual([rej.request.status, rej.request.reason], ["rejected", "Kartaga pul tushmadi"]);
  const req2 = (await (await call(`/groups/${shadow}/join-request`, body, G)).json()).request;
  assert.equal((await call(`/admin/join-requests/${req2.id}/decide`, { action: "approve" }, T.h)).status, 200);
  assert.equal((await call(`/admin/join-requests/${req2.id}/decide`, { action: "approve" }, T.h)).status, 409);
  // Qabul qilindi: sinovsiz, to'lov guruh oyi oxirigacha, birinchi to'lov qayta so'ralmaydi.
  const m = (await pool.query("SELECT status,trial_until,paid_until FROM cls_members WHERE group_id=$1 AND user_id=(SELECT id FROM users WHERE phone='+998901234321')", [group.id])).rows[0];
  assert.deepEqual([m.status, m.trial_until], ["active", null]);
  assert.equal(new Date(m.paid_until).getTime(), new Date(req2.cycleEnd).getTime());
  const billing = await (await get(`/groups/${group.id}/billing`, G)).json();
  assert.deepEqual([billing.info.state, billing.info.firstPayment, billing.payments[0].status, billing.payments[0].amount], ["paid", null, "approved", 450000]);
  assert.equal((await get(`/groups/${group.id}/lessons`, G)).status, 200);
  const home = await (await get(`/groups/${shadow}/home`, G)).json();
  assert.equal(home.demo.joined, true);
  assert.deepEqual((await (await get("/my", G)).json()).groups.map((g: any) => g.id), [group.id]);
});

test("a'zolar uchun ko'rish havolasi: boshqa guruh o'quvchisi to'lovsiz ko'radi va o'zi guruhini almashtiradi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const get = (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const T = await mk("pv_admin", "admin");
  const course = (await (await call("/admin/courses", { title: "Ko'rish kurs" }, T.h)).json()).course;
  const l1 = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T.h)).json()).lesson;
  await call(`/admin/courses/${course.id}/lessons`, { title: "2-dars" }, T.h);
  const A = (await (await call("/admin/groups", { courseId: course.id, name: "PV A1" }, T.h)).json()).group;
  const B = (await (await call("/admin/groups", { courseId: course.id, name: "PV B1" }, T.h)).json()).group;
  await call(`/admin/groups/${B.id}`, { autoApprove: true }, T.h, "PATCH");
  await call(`/admin/groups/${B.id}/billing`, { enabled: true, monthlyPrice: 500000, trialDays: 7 }, T.h, "PUT");
  const S = await mk("pv_student");
  assert.equal((await call(`/invite/${B.invite_code}/join`, { phone: "+998907770011", name: "Sardor", agreement: await agreement() }, S.h)).status, 200);
  const until = new Date(Date.now() + 20 * 86400e3);
  await pool.query("UPDATE cls_members SET paid_until=$3, trial_until=NULL WHERE group_id=$1 AND user_id=$2", [B.id, S.id, until]);
  await pool.query("INSERT INTO cls_payments(group_id,user_id,amount,paid_on,file_key,file_mime,file_name,file_size,status) VALUES($1,$2,500000,current_date,'k','image/png','c.png',1,'approved')", [B.id, S.id]);

  const pv = await (await call(`/admin/groups/${A.id}/preview`, { enabled: true }, T.h, "PUT")).json();
  assert.ok(/^[a-z0-9]{8}$/.test(pv.code));
  assert.deepEqual(pv.lessons, [l1.id], "faqat 1-dars");
  const pub = await (await fetch(base + "/api/platform/class/preview/" + pv.code, { headers })).json();
  assert.deepEqual([pub.offer.groupName, pub.offer.pricing], ["PV A1", undefined], "narx yo'q");
  // Begona/mehmon kira olmaydi.
  const guest = await (await post("/api/platform/auth/guest", { name: "X" })).json();
  assert.equal((await call(`/preview/${pv.code}/enter`, {}, { "x-platform-session": guest.token })).status, 403);
  const O = await mk("pv_outsider");
  assert.equal((await call(`/preview/${pv.code}/enter`, {}, O.h)).status, 403);
  // A'zo kiradi: 1-dars ochiq, narx so'ralmaydi, o'z guruhi saqlanadi.
  const enter = await (await call(`/preview/${pv.code}/enter`, {}, S.h)).json();
  assert.ok(enter.groupId && !enter.real);
  const shadow = enter.groupId;
  const lessons = (await (await get(`/groups/${shadow}/lessons`, S.h)).json()).lessons;
  assert.deepEqual(lessons.map((l: any) => l.unlocked), [true, false]);
  const home = await (await get(`/groups/${shadow}/home`, S.h)).json();
  assert.deepEqual(home.demo.memberOf.map((g: any) => g.id), [B.id]);
  assert.equal((await get(`/groups/${B.id}/home`, S.h)).status, 200, "o'z guruhi ochiq");
  assert.equal((await call(`/groups/${shadow}/join-request`, { fullName: "Sardor", phone: "+998907770011", agree: true, file: { data: "x".repeat(20), mime: "image/png", name: "a.png" } }, S.h)).status, 409, "a'zo to'lov arizasi yubormaydi");
  // O'zi almashtiradi: tasdiq shart; to'lov holati o'zgarmaydi.
  assert.equal((await call(`/groups/${shadow}/switch`, { from: B.id }, S.h)).status, 400);
  assert.equal((await call(`/groups/${shadow}/switch`, { from: A.id, confirm: true }, S.h)).status, 403);
  const sw = await (await call(`/groups/${shadow}/switch`, { from: B.id, confirm: true }, S.h)).json();
  assert.deepEqual([sw.moved, sw.groupId], [true, A.id]);
  const m = (await pool.query("SELECT group_id,status,paid_until FROM cls_members WHERE user_id=$1 AND group_id = ANY($2::uuid[]) ORDER BY status", [S.id, [A.id, B.id]])).rows;
  assert.deepEqual(m.map((x: any) => [x.group_id, x.status]), [[A.id, "active"], [B.id, "removed"]]);
  assert.equal(new Date(m[0].paid_until).getTime(), until.getTime());
  assert.equal((await pool.query("SELECT group_id FROM cls_payments WHERE user_id=$1", [S.id])).rows[0].group_id, A.id);
  assert.equal((await get(`/groups/${A.id}/lessons`, S.h)).status, 200);
  assert.equal((await get(`/groups/${B.id}/home`, S.h)).status, 403);
  assert.deepEqual((await (await get("/my", S.h)).json()).groups.map((g: any) => g.id), [A.id]);
  const st = await (await get(`/admin/groups/${A.id}/preview`, T.h)).json();
  assert.equal(st.switched, 1);
  // O'chirilsa — havola ishlamaydi.
  await call(`/admin/groups/${A.id}/preview`, { enabled: false }, T.h, "PUT");
  assert.equal((await fetch(base + "/api/platform/class/preview/" + pv.code, { headers })).status, 404);
});

test("Telegram bot: admin menyusi, chekni rasm bilan tasdiqlash/rad etish, og'zaki vazifani baholash va saytga kirish havolasi", async () => {
  const { hashPassword } = await import("../server/auth");
  const bot = await import("../server/payment-bot");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const A = await mk("tb_owner", "admin"), S = await mk("tb_student"), S2 = await mk("tb_student2");
  const get = (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const course = (await (await call("/admin/courses", { title: "Bot kurs" }, A.h)).json()).course;
  const lesson = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, A.h)).json()).lesson;
  const task = (await (await call(`/admin/lessons/${lesson.id}/tasks`, { title: "Yodlash", textAr: "بسم الله", maxSeconds: 60, maxScore: 10 }, A.h)).json()).task;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Bot guruh" }, A.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true }, A.h, "PATCH");
  await call(`/admin/groups/${group.id}/billing`, { enabled: true, monthlyPrice: 500000, trialDays: 7 }, A.h, "PUT");
  for (const [u, ph] of [[S, "+998901110001"], [S2, "+998901110002"]] as const)
    assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: ph, name: "Bek", agreement: await agreement() }, u.h)).status, 200);
  const env = { ...process.env };
  process.env.TELEGRAM_BOT_TOKEN = "123456789:abcdefghijklmnopqrstuvwxyz_123456";
  process.env.TELEGRAM_WEBHOOK_SECRET = "test_payment_webhook_secret_1234567890";
  process.env.APP_URL = "https://tube.test";
  process.env.TELEGRAM_ADMIN_IDS = "777001";
  const sent: any[] = [];
  bot.setBotCallForTests((async (method: string, body: any) => (sent.push({ method, body }), { message_id: 900 + sent.length })) as any);
  let n = 99500;
  const update = async (u: any) => {
    const id = ++n;
    await pool.query("INSERT INTO notification_outbox(kind,reference_id,payload) VALUES('telegram_update',$1,$2)", [String(id), JSON.stringify({ update: { update_id: id, ...u } })]);
    await bot.processPaymentOutbox(20);
  };
  const from = { id: 777001 }, chat = { id: 777001, type: "private" };
  const text = (t: string, reply?: number) => update({ message: { message_id: 1, text: t, from, chat, ...(reply ? { reply_to_message: { message_id: reply } } : {}) } });
  const press = (data: string) => update({ callback_query: { id: "cb" + n, data, from, message: { message_id: 1, chat } } });
  const field = (b: any, k: string) => (b instanceof FormData ? String(b.get(k)) : String(b?.[k] ?? ""));
  try {
    await pool.query("INSERT INTO telegram_bot_links(user_id,telegram_user_id,chat_id) VALUES($1,'777001','777001')", [A.id]);
    // Chek kelishi bilan adminga rasm bilan kartochka.
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]).toString("base64");
    const day = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
    const p1 = (await (await call(`/groups/${group.id}/payments`, { amount: 500000, paidOn: day, file: { data: jpg, mime: "image/jpeg", name: "chek.jpg" } }, S.h)).json()).payment;
    await new Promise((r) => setTimeout(r, 300));
    const card = sent.find((x) => x.method === "sendPhoto" && field(x.body, "caption").includes("Bot guruh"));
    assert.ok(card, "chek rasm bilan keldi: " + JSON.stringify(sent.map((x) => x.method)));
    assert.match(field(card.body, "caption"), /500\s000 so‘m[\s\S]*Tasdiqlansa/);
    assert.match(field(card.body, "reply_markup"), new RegExp(`cp:ok:${p1.id}`));
    // Menyu: /start → tugmalar soni bilan.
    await text("/start");
    const menu = sent.filter((x) => x.method === "sendMessage" && x.body.reply_markup?.keyboard).pop();
    assert.match(JSON.stringify(menu.body.reply_markup.keyboard), /To‘lovlar \(1\)/);
    // Tasdiqlash → to'lov yozildi, kartochka yangilandi.
    sent.length = 0;
    await press(`cp:ok:${p1.id}`);
    assert.equal((await pool.query("SELECT status FROM cls_payments WHERE id=$1", [p1.id])).rows[0].status, "approved");
    assert.ok(sent.some((x) => x.method === "editMessageCaption" && /✅ Tasdiqlandi — tb_owner/.test(x.body.caption)), JSON.stringify(sent.map((x) => x.method)));
    await press(`cp:ok:${p1.id}`);
    assert.ok(sent.some((x) => /allaqachon/.test(String(x.body?.text))), "ikkinchi bosish rad etiladi");
    // Rad etish: sabab so'raladi, Reply bilan.
    const p2 = (await (await call(`/groups/${group.id}/payments`, { amount: 400000, paidOn: day, file: { data: jpg, mime: "image/jpeg", name: "chek.jpg" } }, S2.h)).json()).payment;
    await new Promise((r) => setTimeout(r, 300));
    sent.length = 0;
    await press(`cp:no:${p2.id}`);
    const ask = sent.findIndex((x) => x.method === "sendMessage" && /sababini/.test(x.body.text));
    assert.ok(ask >= 0);
    await text("Kartaga pul tushmadi", 900 + ask + 1);
    const p2r = (await pool.query("SELECT status, reason FROM cls_payments WHERE id=$1", [p2.id])).rows[0];
    assert.deepEqual([p2r.status, p2r.reason], ["rejected", "Kartaga pul tushmadi"]);
    // Og'zaki vazifa: menyudan video kartochka, «Boshqa baho» → Reply bilan raqam.
    await pool.query("INSERT INTO cls_submissions(task_id,group_id,user_id,status,ai_percent,suggested_score) VALUES($1,$2,$3,'submitted',90,9),($1,$2,$4,'submitted',50,5)", [task.id, group.id, S.id, S2.id]);
    await pool.query("UPDATE cls_submissions SET status='graded' WHERE status='submitted' AND group_id<>$1", [group.id]);
    sent.length = 0;
    await text("🎤 Og‘zaki vazifalar (2)");
    const oral = sent.filter((x) => /Og‘zaki vazifa\n/.test(field(x.body, "caption") || field(x.body, "text")));
    assert.equal(oral.length, 2, JSON.stringify(sent.map((x) => x.method)));
    const subs = (await pool.query("SELECT id,user_id FROM cls_submissions WHERE task_id=$1 ORDER BY user_id=$2 DESC", [task.id, S.id])).rows;
    await press(`or:ok:${subs[0].id}`);
    await press(`or:sc:${subs[1].id}`);
    const ask2 = sent.findIndex((x) => x.method === "sendMessage" && /Bahoni raqam/.test(x.body.text));
    await text("15", 900 + ask2 + 1);
    assert.ok(sent.some((x) => /0 dan 10 gacha/.test(String(x.body?.text))));
    await text("7", 900 + ask2 + 1);
    const graded = (await pool.query("SELECT user_id, status, score FROM cls_submissions WHERE task_id=$1", [task.id])).rows;
    assert.deepEqual(graded.map((r: any) => [r.user_id === S.id ? "S" : "S2", r.status, r.score]).sort(), [["S", "graded", 9], ["S2", "graded", 7]]);
    // «Saytda ochish» havolasi: 24 soatlik, faqat /ustoz yoki /sinfxona, sessiyaga almashadi.
    const url = JSON.stringify(oral[0].body instanceof FormData ? oral[0].body.get("reply_markup") : oral[0].body.reply_markup).match(/api\/platform\/open\?t=([A-Za-z0-9_-]{43})/);
    assert.ok(url);
    const link = await post("/api/platform/auth/link", { token: url![1] });
    const lj = await link.json();
    assert.equal(link.status, 200);
    assert.equal(lj.path, `/ustoz/vazifalar?group=${group.id}`);
    assert.equal(lj.user.id, A.id);
    assert.equal((await post("/api/platform/auth/link", { token: "x".repeat(43) })).status, 410);
    // 📢 Yangilik: dumaloq video yuboriladi → guruh tanlanadi → «Yangiliklar»da chiqadi, o'quvchi reaksiya bildiradi.
    bot.setBotFileOverride(async () => Buffer.alloc(3000, 7));
    sent.length = 0;
    await update({ message: { message_id: 5, video_note: { file_id: "vn1", duration: 12, file_size: 3000 }, from, chat } });
    const offer = sent.find((x) => x.method === "sendMessage" && /Dumaloq video/.test(x.body.text));
    assert.ok(offer, JSON.stringify(sent.map((x) => x.body?.text)));
    const kb = JSON.stringify(offer.body.reply_markup);
    const did = /nw:t:(\d+):/.exec(kb)![1];
    const idx = JSON.parse(kb).inline_keyboard.findIndex((r: any) => r[0].text.includes("Bot guruh"));
    await press(`nw:s:${did}`);
    assert.ok(sent.some((x) => /kamida bitta guruh/.test(String(x.body?.text))), "guruhsiz yuborilmaydi");
    await press(`nw:t:${did}:${idx}`);
    sent.length = 0;
    await press(`nw:s:${did}`);
    assert.ok(sent.some((x) => x.method === "editMessageText" && /Yangilik yuborildi: Bot guruh/.test(x.body.text)), JSON.stringify(sent.map((x) => x.body?.text)));
    const news = await (await get(`/groups/${group.id}/news`, S.h)).json();
    assert.equal(news.items[0].kind, "round");
    assert.equal(news.items[0].duration, 12);
    const media = await get(`/news/${news.items[0].id}/media`, S.h);
    assert.equal(media.status, 200);
    assert.equal((await media.arrayBuffer()).byteLength, 3000);
    assert.equal((await (await get(`/groups/${group.id}/news/unread`, S2.h)).json()).unread, 1);
    const r1 = await (await call(`/groups/${group.id}/news/${news.items[0].id}/react`, { emoji: "❤️" }, S.h)).json();
    assert.equal(r1.item.reactions.find((r: any) => r.emoji === "❤️").n, 1);
    assert.equal((await call(`/groups/${group.id}/news/${news.items[0].id}/react`, { emoji: "💩" }, S.h)).status, 400);
    // Matn: «📢 Yangilik» → matn → guruh → yuborish.
    await text("📢 Yangilik");
    sent.length = 0;
    await text("Ertaga dars 19:00 da");
    const off2 = sent.find((x) => x.method === "sendMessage" && /Matn/.test(x.body.text));
    const did2 = /nw:t:(\d+):/.exec(JSON.stringify(off2.body.reply_markup))![1];
    await press(`nw:i:${did2}`);
    await press(`nw:a:${did2}`);
    await press(`nw:s:${did2}`);
    assert.equal((await (await get(`/groups/${group.id}/news`, S.h)).json()).items[0].body, "Ertaga dars 19:00 da");
    assert.equal((await pool.query("SELECT important FROM cls_announcements WHERE body='Ertaga dars 19:00 da' AND group_id=$1", [group.id])).rows[0].important, true, "«❗️ Muhim» belgisi saqlanadi");
    // Ekrandagi e'lon: eng oxirgisi ko'rsatiladi, «Xabar oldim» — u va oldingilari yopiladi; boshqa o'quvchida hali turadi.
    const pend = await (await get(`/groups/${group.id}/news/pending`, S.h)).json();
    assert.equal(pend.item.body, "Ertaga dars 19:00 da");
    assert.equal(pend.item.important, true);
    assert.equal(pend.more, 1, "oldingi dumaloq video ham tasdiqlanmagan");
    assert.equal((await (await get(`/groups/${group.id}/news/pending`, A.h)).json()).item, null, "xodimga ko'rsatilmaydi");
    const ackRes = await call(`/groups/${group.id}/news/${pend.item.id}/ack`, {}, S.h);
    const ack = await ackRes.json();
    assert.equal(ackRes.status, 200, JSON.stringify(ack));
    assert.equal(ack.acked, 2);
    assert.equal((await (await get(`/groups/${group.id}/news/pending`, S.h)).json()).item, null);
    assert.equal((await (await get(`/groups/${group.id}/news/unread`, S.h)).json()).unread, 0);
    assert.equal((await (await get(`/groups/${group.id}/news/pending`, S2.h)).json()).item.id, pend.item.id);
    const sl = await (await get("/staff/news", A.h)).json();
    const ncard = sl.items.find((x: any) => x.body === "Ertaga dars 19:00 da");
    assert.ok(ncard.ackTotal >= 2 && ncard.acked === 1, JSON.stringify({ t: ncard.ackTotal, a: ncard.acked }));
    const who = await (await get(`/staff/news/${pend.item.id}/acks`, A.h)).json();
    const ms = who.groups[0].members;
    assert.ok(ms.find((x: any) => x.id === S.id).ackedAt);
    assert.equal(ms.find((x: any) => x.id === S2.id).ackedAt, null);
    const rem = await (await call(`/staff/news/${pend.item.id}/remind`, {}, A.h)).json();
    assert.ok(rem.reminded >= 1 && !(await pool.query("SELECT 1 FROM notification_outbox WHERE reference_id LIKE $1", [`news-remind-${pend.item.id}-%:${S.id}`])).rowCount, "tasdiqlaganga eslatma bormaydi");
    assert.ok((await pool.query("SELECT 1 FROM notification_outbox WHERE reference_id LIKE $1", [`news-remind-${pend.item.id}-%:${S2.id}`])).rowCount, "tasdiqlamaganga eslatma boradi");
    assert.equal((await call(`/staff/news/${pend.item.id}/remind`, {}, A.h)).status, 429, "10 daqiqada bir marta");
    assert.equal((await call(`/staff/news/${pend.item.id}/remind`, {}, S.h)).status, 403);
    // Sayt orqali bir nechta guruhga; o'qituvchi ro'yxatida bitta kartochka.
    const g2 = (await (await call("/admin/groups", { courseId: course.id, name: "Bot guruh 2" }, A.h)).json()).group;
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(100, 1)]).toString("base64");
    assert.equal((await call("/staff/news", { groupIds: [group.id, g2.id], title: "E’lon", body: "Rasm", file: { data: png, mime: "image/png" } }, A.h)).status, 200);
    const sn = await (await get("/staff/news", A.h)).json();
    assert.equal(sn.items[0].groups.length, 2);
    assert.equal(sn.items[0].kind, "image");
    assert.equal((await call("/staff/news", { groupIds: [group.id] }, S.h)).status, 403);
    assert.equal((await call(`/staff/news/${sn.items[0].groups[0].newsId}?all=1`, {}, A.h, "DELETE")).status, 200);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_announcements WHERE title='E’lon'")).rows[0].n, 0);
    bot.setBotFileOverride(null);
    // Admin bo'lmagan xodim to'lovni tasdiqlay olmaydi.
    const T = await mk("tb_teacher", "teacher");
    await pool.query("INSERT INTO telegram_bot_links(user_id,telegram_user_id,chat_id) VALUES($1,'777002','777002')", [T.id]);
  } finally {
    bot.setBotCallForTests(undefined);
    for (const k of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "APP_URL", "TELEGRAM_ADMIN_IDS"]) env[k] === undefined ? delete process.env[k] : (process.env[k] = env[k]);
  }
});

test("topshirish statistikasi: to'liq / chala / urinib ko'rgan / topshirmagan, guruhlar bo'yicha", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const T = await mk("ss_admin", "admin");
  const course = (await (await call("/admin/courses", { title: "Stat kurs" }, T.h)).json()).course;
  const lesson = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T.h)).json()).lesson;
  const t1 = (await (await call(`/admin/lessons/${lesson.id}/tasks`, { title: "Yodlash 1", textAr: "بسم الله", maxSeconds: 60, maxScore: 10 }, T.h)).json()).task;
  const t2 = (await (await call(`/admin/lessons/${lesson.id}/tasks`, { title: "Yodlash 2", textAr: "الحمد لله", maxSeconds: 60, maxScore: 10 }, T.h)).json()).task;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Stat guruh" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true }, T.h, "PATCH");
  const S = [];
  for (let i = 0; i < 4; i++) {
    const u = await mk("ss_st" + i);
    assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: "+99890555000" + i, name: "O'quvchi " + i, agreement: await agreement() }, u.h)).status, 200);
    S.push(u);
  }
  await pool.query(
    "INSERT INTO cls_submissions(task_id,group_id,user_id,status) VALUES($1,$3,$4,'graded'),($2,$3,$4,'submitted'),($1,$3,$5,'submitted'),($1,$3,$6,'returned')",
    [t1.id, t2.id, group.id, S[0].id, S[1].id, S[2].id],
  );
  const r = await call(`/admin/submission-stats?groupId=${group.id}&position=1`, undefined as any, T.h, "GET");
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  const g = d.groups[0];
  const st = Object.fromEntries(g.rows.map((x: any) => [x.name, [x.status, x.done, x.total]]));
  assert.deepEqual(st, { "O'quvchi 0": ["full", 2, 2], "O'quvchi 1": ["partial", 1, 2], "O'quvchi 2": ["tried", 0, 2], "O'quvchi 3": ["none", 0, 2] });
  assert.equal(g.lesson.position, 1);
  const all = await (await call(`/admin/submission-stats?groupId=all&position=1`, undefined as any, T.h, "GET")).json();
  assert.ok(all.groups.some((x: any) => x.id === group.id));
  assert.ok(all.allGroups.length >= 1);
});

test("og'zaki vazifa universal qabul: yuz nazorati ishlamagan / video yozilmagan telefon — ovoz qabul qilinadi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const T = await mk("uv_admin", "admin"), S = await mk("uv_st"), S2 = await mk("uv_st2");
  const course = (await (await call("/admin/courses", { title: "Universal kurs" }, T.h)).json()).course;
  const lesson = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T.h)).json()).lesson;
  const task = (await (await call(`/admin/lessons/${lesson.id}/tasks`, { title: "Video yodlash", textAr: "بسم الله", maxSeconds: 60, maxScore: 10, video: true, proctor: "required" }, T.h)).json()).task;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Universal guruh" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true }, T.h, "PATCH");
  for (const [u, ph] of [[S, "+998907771101"], [S2, "+998907771102"]] as const)
    assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: ph, name: "Bek", agreement: await agreement() }, u.h)).status, 200);
  await pool.query("UPDATE users SET is_test=true WHERE id = ANY($1::varchar[])", [[S.id, S2.id]]);
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), randomBytes(400)]).toString("base64");
  const failed = { enabled: false, supported: false, duration: 10, awaySeconds: 0, noFaceSeconds: 0, multiSeconds: 0, events: [] };
  // Yuz nazorati ishlamadi va video yozilmadi — ovoz qabul qilinadi.
  const r1 = await call(`/groups/${group.id}/tasks/${task.id}/submit`, { audio: webm, mime: "audio/webm", seconds: 10, proctor: failed }, S.h);
  assert.equal(r1.status, 200, await r1.text());
  // Video tanilmadi (buzilgan) — tashlab yuboriladi, ovoz qabul qilinadi.
  const r2 = await call(`/groups/${group.id}/tasks/${task.id}/submit`, { audio: webm, mime: "audio/webm", seconds: 10, proctor: failed, video: randomBytes(500).toString("base64") }, S2.h);
  assert.equal(r2.status, 200, await r2.text());
  const rows = (await pool.query("SELECT status, video_key FROM cls_submissions WHERE task_id=$1 ORDER BY created_at", [task.id])).rows;
  assert.deepEqual(rows.map((r: any) => [r.status, r.video_key]), [["submitted", null], ["submitted", null]]);
});

test("qo'lda baho: Telegram orqali qabul qilingan og'zaki vazifani o'qituvchi saytda baholaydi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
  const T = await mk("mg_admin", "admin"), S = await mk("mg_st");
  const course = (await (await call("/admin/courses", { title: "Qo'lda kurs" }, T.h)).json()).course;
  const lesson = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T.h)).json()).lesson;
  const t1 = (await (await call(`/admin/lessons/${lesson.id}/tasks`, { title: "Yodlash 1", textAr: "بسم الله", maxSeconds: 60, maxScore: 10 }, T.h)).json()).task;
  const t2 = (await (await call(`/admin/lessons/${lesson.id}/tasks`, { title: "Yodlash 2", textAr: "الحمد لله", maxSeconds: 60, maxScore: 10 }, T.h)).json()).task;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Qo'lda guruh" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true }, T.h, "PATCH");
  assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: "+998907772201", name: "Bek", agreement: await agreement() }, S.h)).status, 200);
  await pool.query("INSERT INTO cls_submissions(task_id,group_id,user_id,status,suggested_score) VALUES($1,$2,$3,'returned',4)", [t2.id, group.id, S.id]);
  const list = await (await call(`/staff/manual-grade?groupId=${group.id}&userId=${S.id}&lessonId=${lesson.id}`, null, T.h, "GET")).json();
  assert.deepEqual(list.tasks.map((x: any) => [x.title, x.status]), [["Yodlash 1", null], ["Yodlash 2", "returned"]]);
  assert.equal((await call("/staff/manual-grade", { groupId: group.id, userId: S.id, items: [{ taskId: t1.id, score: 9 }] }, S.h)).status, 403, "o'quvchi baholay olmaydi");
  const r = await call("/staff/manual-grade", { groupId: group.id, userId: S.id, items: [{ taskId: t1.id, score: 9 }, { taskId: t2.id, score: 15 }] }, T.h);
  assert.equal(r.status, 200, await r.text());
  const rows = (await pool.query("SELECT task_id, status, score, source FROM cls_submissions WHERE group_id=$1 AND user_id=$2 ORDER BY task_id=$3 DESC", [group.id, S.id, t1.id])).rows;
  assert.deepEqual(rows.map((x: any) => [x.status, x.score, x.source]), [["graded", 9, "manual"], ["graded", 10, "web"]]);
  const mn = await (await call(`/groups/${group.id}/notices`, null, S.h, "GET")).json();
  assert.deepEqual(mn.items.map((n: any) => [n.taskId, n.score]).sort(), [[t1.id, 9], [t2.id, 10]].sort(), "qo'lda baho ham xabar beradi");
  const stats = await (await call(`/admin/submission-stats?groupId=${group.id}&position=1`, null, T.h, "GET")).json();
  assert.deepEqual([stats.groups[0].rows[0].tasks, stats.groups[0].rows[0].oralScore], [{ total: 2, done: 2 }, 95]);
});

test("mashq uchun qayta ochish: urinishlari tugaganlar qayta ishlaydi, natija hisobga olinmaydi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const T = await mk("pr_admin", "admin"), S = await mk("pr_st");
  const course = (await (await call("/admin/courses", { title: "Mashq kurs" }, T.h)).json()).course;
  const l1 = (await (await call(`/admin/courses/${course.id}/lessons`, { title: "1-dars" }, T.h)).json()).lesson;
  const questions = [{ q: "ما اسمك؟", options: ["أحمد", "كتاب"], correct: 0 }, { q: "أين البيت؟", options: ["هناك", "أمس"], correct: 0 }];
  assert.equal((await call(`/admin/lessons/${l1.id}/quiz`, { questions, maxAttempts: 1 }, T.h, "PUT")).status, 200);
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Mashq guruh" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true }, T.h, "PATCH");
  const past = new Date(Date.now() - 3600e3).toISOString();
  await call(`/admin/groups/${group.id}/schedule`, { items: [{ lessonId: l1.id, opensAt: past, dueAt: null }] }, T.h, "PUT");
  assert.equal((await call(`/invite/${group.invite_code}/join`, { phone: "+998907773301", name: "Bek", agreement: await agreement() }, S.h)).status, 200);
  const answer = async (attemptId: string, right: boolean) => {
    const a = await (await call(`/groups/${group.id}/lessons/${l1.id}/attempts`, {}, S.h)).json();
    const ans = a.questions.map((q: any) => (right ? q.options.findIndex((o: string) => o === "أحمد" || o === "هناك") : q.options.findIndex((o: string) => o === "كتاب" || o === "أمس")));
    return (await call(`/attempts/${attemptId || a.attemptId}/submit`, { answers: ans }, S.h)).json();
  };
  // Zanjir: qo'shimcha qism asosiy test bajarilmaguncha yopiq.
  const partId = (await pool.query(
    "INSERT INTO cls_parts(lesson_id,kind,position,title,data,pass_percent,max_attempts) VALUES($1,'quiz',1,'Mustahkamlash',$2,80,3) RETURNING id",
    [l1.id, JSON.stringify({ questions })],
  )).rows[0].id;
  const lockedPart = await call(`/groups/${group.id}/parts/${partId}/attempts`, {}, S.h);
  assert.equal(lockedPart.status, 403);
  const detail0 = await (await call(`/groups/${group.id}/lessons/${l1.id}`, undefined, S.h, "GET")).json();
  assert.deepEqual(detail0.chainOrder, ["main", `part:${partId}`]);
  assert.deepEqual([detail0.chain.main.open, detail0.chain[`part:${partId}`].open], [true, false]);
  const r1 = await answer("", false);
  assert.deepEqual([r1.percent, r1.exhausted, r1.penalty, r1.nextOpen, r1.review], [0, true, true, true, null], "yagona hisobli urinish: o'tmadi → jarima, keyingi ochildi, javoblar yashirin");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_penalties WHERE group_id=$1 AND user_id=$2 AND kind='failed' AND NOT cancelled", [group.id, S.id])).rows[0].n, 1);
  // Hisobli urinishlar tugagach — avtomatik mashq: natija hisoblanmaydi, to'g'ri javoblar ko'rsatiladi.
  const r2 = await answer("", true);
  assert.deepEqual([r2.percent, r2.practice, Array.isArray(r2.review)], [100, true, true]);
  const lesson = (await (await call(`/groups/${group.id}/lessons`, undefined, S.h, "GET")).json()).lessons[0];
  assert.deepEqual([lesson.best, lesson.passed, lesson.attempts], [0, false, 1], "mashq natijasi hisobga olinmadi");
  const r3 = await answer("", false);
  assert.equal(r3.practice, true);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_penalties WHERE group_id=$1 AND user_id=$2 AND kind='failed' AND NOT cancelled", [group.id, S.id])).rows[0].n, 1, "jarima bir marta");
  // Asosiy test tugadi → qism ochildi; 3 hisobli urinish (2 tasida ogohlantirish), 3-sida jarima, keyin mashq.
  const partTry = async () => {
    const a = await (await call(`/groups/${group.id}/parts/${partId}/attempts`, {}, S.h)).json();
    const ans = a.questions.map((q: any) => q.options.findIndex((o: string) => o === "كتاب" || o === "أمس"));
    return { start: a, res: await (await call(`/part-attempts/${a.attemptId}/submit`, { answers: ans }, S.h)).json() };
  };
  const p1 = await partTry();
  assert.deepEqual([p1.start.counted, p1.start.attemptsMax, p1.res.left, p1.res.review, p1.res.nextOpen], [0, 3, 2, null, false]);
  const p2 = await partTry();
  assert.equal(p2.res.left, 1);
  const p3 = await partTry();
  assert.equal(p3.start.counted, 2, "3-urinish oldidan ogohlantirish uchun");
  assert.deepEqual([p3.res.exhausted, p3.res.penalty, p3.res.nextOpen], [true, true, true]);
  const p4 = await partTry();
  assert.deepEqual([p4.start.practice, p4.res.practice, Array.isArray(p4.res.review)], [true, true, true]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_penalties WHERE group_id=$1 AND user_id=$2 AND kind='failed' AND NOT cancelled", [group.id, S.id])).rows[0].n, 2);
});

test("tayyor izohlar: hamma o'qituvchilar uchun umumiy, o'zgartirish — admin yoki muallif", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
  const A = await mk("cp_admin", "admin"), T1 = await mk("cp_t1"), T2 = await mk("cp_t2"), S = await mk("cp_st");
  await pool.query("INSERT INTO cls_staff(user_id,role) VALUES($1,'teacher'),($2,'teacher')", [T1.id, T2.id]);
  const list = await (await call("/staff/comment-presets", null, T1.h, "GET")).json();
  assert.ok(list.presets.length >= 25, "boshlang'ich izohlar bor");
  assert.ok(list.presets.some((p: any) => p.auto === "pauses" && /pauzalar ko‘p/.test(p.body)));
  assert.equal((await call("/staff/comment-presets", null, S.h, "GET")).status, 403);
  const add = await call("/staff/comment-presets", { category: "Talaffuz", body: "«ث» harfini tishlar orasidan chiqaring." }, T1.h);
  const addText = await add.text();
  assert.equal(add.status, 200, addText);
  const mine = JSON.parse(addText).preset;
  assert.equal((await call("/staff/comment-presets", { category: "Talaffuz", body: "«ث» harfini tishlar orasidan chiqaring." }, T2.h)).status, 409);
  assert.ok((await (await call("/staff/comment-presets", null, T2.h, "GET")).json()).presets.some((p: any) => p.id === mine.id), "boshqa o'qituvchi ham ko'radi");
  assert.equal((await call(`/staff/comment-presets/${mine.id}`, { category: "Talaffuz", body: "o'zgardi" }, T2.h, "PUT")).status, 403);
  const sys = list.presets[0];
  assert.equal((await call(`/staff/comment-presets/${sys.id}`, {}, T1.h, "DELETE")).status, 403, "tizim izohini faqat admin o'zgartiradi");
  assert.equal((await call(`/staff/comment-presets/${mine.id}`, { category: "Talaffuz", body: "«ث» — tishlar orasidan", mode: "recite" }, T1.h, "PUT")).status, 200);
  assert.equal((await call(`/staff/comment-presets/${mine.id}`, {}, A.h, "DELETE")).status, 200);
});

test("profil: rasm va ko'rinish sozlamalari — ballar va reytingga ta'sir qilmaydi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const call = (path: string, body: unknown, h: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...h }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
  const T = await mk("pf_admin", "admin"), A = await mk("pf_a"), B = await mk("pf_b"), O = await mk("pf_out");
  const course = (await (await call("/admin/courses", { title: "Profil kursi" }, T.h)).json()).course;
  const group = (await (await call("/admin/groups", { courseId: course.id, name: "Profil guruhi" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true, offerRequired: false }, T.h, "PATCH");
  for (const [u, n] of [[A, "Aziz"], [B, "Bobur"]] as const) await call(`/invite/${group.invite_code}/join`, { phone: "+99890" + String(Math.random()).slice(2, 9), name: n }, u.h);
  // Sozlamalar: standart, saqlash, noto'g'ri qiymat rad etiladi.
  assert.deepEqual((await (await call("/me/profile", null, A.h, "GET")).json()).prefs, { bg: "white", accent: "violet", font: "normal", arabic: "normal", contrast: false, winter: true });
  assert.equal((await call("/me/prefs", { bg: "mint", accent: "teal", font: "large", arabic: "xl", contrast: false, winter: false }, A.h, "PUT")).status, 200);
  assert.equal((await call("/me/prefs", { bg: "neon" }, A.h, "PUT")).status, 400);
  assert.equal((await (await call("/me/profile", null, A.h, "GET")).json()).prefs.bg, "mint");
  assert.equal((await (await call("/me/profile", null, A.h, "GET")).json()).prefs.winter, false);
  // Rasm: faqat rasm fayli; guruhdoshlar ko'radi, begona guruh xaritasini ololmaydi.
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7)]);
  assert.equal((await call("/me/avatar", { data: Buffer.from("%PDF-1.4 salom").toString("base64"), mime: "application/pdf" }, A.h)).status, 415);
  const up = await (await call("/me/avatar", { data: jpg.toString("base64"), mime: "image/jpeg" }, A.h)).json();
  assert.ok(up.avatar);
  const map = await (await call(`/groups/${group.id}/avatars`, null, B.h, "GET")).json();
  assert.equal(map.avatars[A.id], up.avatar);
  assert.equal(map.avatars[B.id], undefined);
  assert.equal((await call(`/groups/${group.id}/avatars`, null, O.h, "GET")).status, 403);
  const img = await call(`/avatar/${A.id}?v=${up.avatar}`, null, B.h, "GET");
  assert.equal(img.headers.get("content-type"), "image/jpeg");
  assert.equal(Buffer.from(await img.arrayBuffer()).length, jpg.length);
  assert.equal((await (await call("/staff/avatars", null, T.h, "GET")).json()).avatars[A.id], up.avatar);
  // O'qituvchi olib tashlaydi; o'quvchi o'zi ham.
  assert.equal((await call(`/staff/avatar/${A.id}`, {}, T.h, "DELETE", {})).status, 200);
  assert.equal((await call(`/avatar/${A.id}`, null, B.h, "GET")).status, 404);
  await call("/me/avatar", { data: jpg.toString("base64"), mime: "image/jpeg" }, B.h);
  assert.equal((await call("/me/avatar", {}, B.h, "DELETE")).status, 200);
  assert.equal((await (await call("/me/profile", null, B.h, "GET")).json()).avatar, null);
});

test("gap tuzish: bir xil so'zlar o'rni va boshqa to'g'ri tartib (alts) qabul qilinadi; tayyor so'z testiga tasodifiy ta'rif qo'shilmaydi", async () => {
  const { grade } = await import("../server/classroom");
  const { vocabExam } = await import("../server/classroom-a1");
  const q = { type: "order", q: "Gap tuzing", words: ["قَرَأَ", "الطَّالِبُ", "الْكِتَابَ."], alts: [["الطَّالِبُ", "قَرَأَ", "الْكِتَابَ."]] };
  const layout = [{ q: 0, o: [2, 0, 1] }]; // ko'rsatilgan: الْكِتَابَ. / قَرَأَ / الطَّالِبُ
  assert.equal(grade([q], layout, [[1, 2, 0]]).score, 1, "asosiy tartib");
  assert.equal(grade([q], layout, [[2, 1, 0]]).score, 1, "ega oldinda — alts");
  assert.equal(grade([q], layout, [[0, 1, 2]]).score, 0, "noto'g'ri tartib");
  assert.equal(grade([q], layout, [[1, 1, 0]]).score, 0, "takroriy tanlov");
  const dup = { type: "order", q: "x", words: ["هٰذَا", "قَلَمٌ", "وَ", "هٰذَا", "كِتَابٌ."] };
  assert.equal(grade([dup], [{ q: 0, o: [0, 1, 2, 3, 4] }], [[3, 1, 2, 0, 4]]).score, 1, "bir xil so'zlar almashsa ham to'g'ri");
  const words = [{ ar: "شَايٌ", uz: "choy", def: "شَرَابٌ سَاخِنٌ" }, { ar: "قَهْوَةٌ", uz: "qahva", def: "شَرَابٌ سَاخِنٌ" }] as any;
  const exam = [{ q: "a", options: ["1", "2"], correct: 0 }];
  assert.equal(vocabExam({ words, exam }).length, 1);
});

test("video darslik: jonli guruh yozuvlari, ketma-ket ochilish, jonli dars/muddatsiz, faqat ochiq dars yozuvi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token }, id: (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id };
  };
  const get = (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const T = await mk("vc_admin", "admin");
  const course = (await (await call("/admin/courses", { title: "VC kurs" }, T.h)).json()).course;
  const ls = [];
  for (const t of ["1-dars", "2-dars", "3-dars"]) ls.push((await (await call(`/admin/courses/${course.id}/lessons`, { title: t }, T.h)).json()).lesson);
  const questions = [{ q: "ما اسمك؟", options: ["أحمد", "كتاب"], correct: 0 }, { q: "أين البيت؟", options: ["هناك", "أمس"], correct: 0 }];
  for (const l of ls) assert.equal((await call(`/admin/lessons/${l.id}/quiz`, { questions, maxAttempts: 3 }, T.h, "PUT")).status, 200);
  const live = (await (await call("/admin/groups", { courseId: course.id, name: "Jonli A1" }, T.h)).json()).group;
  const ago = (h: number) => new Date(Date.now() - h * 3600e3).toISOString();
  const s1 = (await pool.query("INSERT INTO cls_live_sessions(group_id,lesson_id,title,starts_at,duration_minutes,status,started_at,ended_at,recording_state,recording_key) VALUES($1,$2,'1',$3,60,'ended',$3,$4,'ready','r1.mp4') RETURNING id", [live.id, ls[0].id, ago(50), ago(49)])).rows[0];
  const s2 = (await pool.query("INSERT INTO cls_live_sessions(group_id,lesson_id,title,starts_at,duration_minutes,status,started_at,ended_at,recording_state,recording_key) VALUES($1,$2,'2',$3,60,'ended',$3,$4,'ready','r2.mp4') RETURNING id", [live.id, ls[1].id, ago(26), ago(25)])).rows[0];
  await pool.query("INSERT INTO cls_live_sessions(group_id,lesson_id,title,starts_at,duration_minutes,status) VALUES($1,$2,'3',now()+interval '1 day',60,'scheduled')", [live.id, ls[2].id]);

  // Admin video guruh ochadi (ikkinchi chaqiruv o'shani qaytaradi).
  const made = await (await call(`/admin/groups/${live.id}/video-group`, { price: 300000 }, T.h)).json();
  assert.equal(made.created, true);
  assert.equal((await (await call(`/admin/groups/${live.id}/video-group`, {}, T.h)).json()).created, false);
  const vg = made.group;
  assert.equal(vg.monthly_price, 300000);
  const row = (await pool.query("SELECT video_of, discipline, billing_enabled, auto_approve, offer_required, grace_days FROM cls_groups WHERE id=$1", [vg.id])).rows[0];
  assert.deepEqual([row.video_of, row.discipline, row.billing_enabled, row.auto_approve, row.offer_required, row.grace_days], [live.id, false, true, true, false, 0]);
  const inv = await (await fetch(base + "/api/platform/class/invite/" + vg.invite_code, { headers })).json();
  assert.deepEqual([inv.group.videoCourse, inv.group.monthlyPrice, inv.offer, inv.videoTerms.length > 2], [true, 300000, null, true]);
  const J = await mk("vc_joiner");
  assert.equal((await call(`/invite/${vg.invite_code}/join`, { phone: "+998907770011", name: "Joiner" }, J.h)).status, 400, "shartlarga roziliksiz bo'lmaydi");
  assert.equal((await (await call(`/invite/${vg.invite_code}/join`, { phone: "+998907770011", name: "Joiner", videoAgree: true }, J.h)).json()).status, "active");
  const jb = await (await get(`/groups/${vg.id}/billing`, J.h)).json();
  assert.ok(jb.locked || jb.status?.locked || jb.state === "overdue" || JSON.stringify(jb).includes("overdue"), "to'lovsiz darslar yopiq: " + JSON.stringify(jb).slice(0, 200));

  const S = await mk("vc_student");
  await pool.query("INSERT INTO cls_members(group_id,user_id,status,phone,display_name,paid_until) VALUES($1,$2,'active','+998901234567','Video O‘quvchi',now()+interval '30 days')", [vg.id, S.id]);
  const home = await (await get(`/groups/${vg.id}/home`, S.h)).json();
  assert.equal(home.group.videoCourse, true);
  const flow = async () => (await (await get(`/groups/${vg.id}/flow`, S.h)).json());
  let f = await flow();
  assert.equal(f.videoCourse, true);
  assert.deepEqual(f.lessons.map((l: any) => [l.unlocked, l.reason]), [[true, "open"], [false, "previous"], [false, "live"]]);
  assert.ok(f.lessons.every((l: any) => !l.steps.some((s: any) => s.key === "live")), "jonli dars bosqichi yo'q");
  assert.ok(f.lessons[0].steps.every((s: any) => s.state !== "overdue"), "muddat yo'q");
  assert.equal(f.lessons[0].steps.find((s: any) => s.key === "main").state, "locked", "yozuv ko'rilmaguncha vazifa yopiq");

  // Yozuv: faqat ochiq dars.
  assert.notEqual((await get(`/live/${s1.id}/recording`, S.h)).status, 403);
  assert.equal((await get(`/live/${s2.id}/recording`, S.h)).status, 403);
  // Yozuvni ko'rmay test — yopiq.
  assert.equal((await call(`/groups/${vg.id}/lessons/${ls[0].id}/attempts`, {}, S.h)).status, 403);
  await pool.query("INSERT INTO cls_watch(session_id,user_id,buckets,duration,percent) VALUES($1,$2,'[]',3600,95)", [s1.id, S.id]);
  f = await flow();
  assert.equal(f.lessons[0].steps.find((s: any) => s.key === "main").state, "todo");
  const a = await (await call(`/groups/${vg.id}/lessons/${ls[0].id}/attempts`, {}, S.h)).json();
  assert.ok(a.attemptId, JSON.stringify(a));
  await call(`/attempts/${a.attemptId}/submit`, { answers: a.questions.map((q: any) => q.options.findIndex((o: string) => ["أحمد", "هناك"].includes(o))) }, S.h);
  // 1-dars to'liq topshirildi → 2-dars ochiladi; 3-dars jonli guruhda hali o'tmagan.
  f = await flow();
  assert.deepEqual(f.lessons.map((l: any) => [l.unlocked, l.reason]), [[true, "open"], [true, "open"], [false, "live"]]);
  assert.notEqual((await get(`/live/${s2.id}/recording`, S.h)).status, 403);
  // Jonli guruhga kira olmaydi; jarima yo'q; jonli guruh davomatiga tushmaydi.
  assert.equal((await get(`/groups/${live.id}/flow`, S.h)).status, 403);
  assert.equal(f.points, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cls_marks WHERE user_id=$1", [S.id])).rows[0].n, 0);
  // To'lamagan video o'quvchi yozuvni ham ko'rmaydi.
  assert.equal((await get(`/live/${s1.id}/recording`, J.h)).status, 403);
  // O'quvchi jonli guruhda ham a'zo (to'lamagan), video guruhda to'lagan — yozuv ochiq qoladi.
  await pool.query("UPDATE cls_groups SET billing_enabled=true, grace_days=0 WHERE id=$1", [live.id]);
  await pool.query("INSERT INTO cls_members(group_id,user_id,status,phone,display_name,trial_until) VALUES($1,$2,'active','+998901234567','Video O‘quvchi',now()-interval '10 days')", [live.id, S.id]);
  assert.equal((await get(`/groups/${live.id}/flow`, S.h)).status, 403, "jonli guruhda to'lov yo'q");
  assert.notEqual((await get(`/live/${s2.id}/recording`, S.h)).status, 403, "video guruhdagi to'lov yozuvni ochadi");
  // Batafsil natijalar: dars bo'yicha topshiriqlar, havolasi bilan.
  const det = await (await get(`/groups/${vg.id}/results/detail`, S.h)).json();
  assert.ok(det.lessons.length >= 2, JSON.stringify(det).slice(0, 300));
  const l1 = det.lessons.find((l: any) => l.position === ls[0].position);
  assert.equal(l1.items.find((i: any) => i.kind === "main").state, "done");
  assert.equal(l1.items.find((i: any) => i.kind === "main").to, `test/${ls[0].id}`);
  assert.equal(typeof det.penaltyTotal, "number");
  assert.deepEqual(det.recent, []);
  // Og'zaki vazifa: natijalarda baho, ustoz izohi (ustoz nomi bilan) ko'rinadi; «So'nggi baholar»ga tushadi.
  const oralTask = (await pool.query("INSERT INTO cls_tasks(lesson_id,kind,title,text_ar,max_seconds,max_score) VALUES($1,'recitation','O‘qib bering','نص',60,10) RETURNING id", [ls[0].id])).rows[0];
  const graded = (await pool.query(
    "INSERT INTO cls_submissions(task_id,group_id,user_id,status,score,comment,approved_by,graded_at) VALUES($1,$2,$3,'graded',9,'Barakalla, ravon o‘qidingiz.',$4,now()) RETURNING id",
    [oralTask.id, vg.id, S.id, T.id],
  )).rows[0];
  const det2 = await (await get(`/groups/${vg.id}/results/detail`, S.h)).json();
  const oral = det2.lessons.find((l: any) => l.position === ls[0].position).items.find((i: any) => i.kind === "task").oral;
  assert.deepEqual([oral.id, oral.status, oral.score, oral.max, oral.comment, oral.teacher.name], [graded.id, "graded", 9, 10, "Barakalla, ravon o‘qidingiz.", "vc_admin"]);
  assert.equal(oral.evidence, null);
  assert.deepEqual(det2.recent.map((r: any) => [r.id, r.lessonId, r.score, r.max]), [[graded.id, ls[0].id, 9, 10]]);
  // Tekshirilayotgan ish: baho va izoh hali ko'rinmaydi.
  await pool.query("UPDATE cls_submissions SET status='submitted' WHERE id=$1", [graded.id]);
  const pend = (await (await get(`/groups/${vg.id}/results/detail`, S.h)).json()).lessons.find((l: any) => l.position === ls[0].position).items.find((i: any) => i.kind === "task").oral;
  assert.deepEqual([pend.status, pend.score, pend.comment], ["submitted", null, ""]);
  await pool.query("UPDATE cls_submissions SET status='graded' WHERE id=$1", [graded.id]);
  // O'quvchi guruhdagi o'quvchilar sonini ko'rmaydi.
  assert.equal((await (await get(`/groups/${vg.id}/results`, S.h)).json()).total, null);
  // Takroriy chekni bekor qilish: «…gacha to'langan» oldingi holatiga qaytadi.
  const before = (await pool.query("SELECT paid_until FROM cls_members WHERE group_id=$1 AND user_id=$2", [vg.id, S.id])).rows[0].paid_until;
  const until = new Date(new Date(before).getTime() + 30 * 86400e3 + 5 * 3600e3).toISOString().slice(0, 10);
  assert.equal((await call(`/admin/groups/${vg.id}/members/${S.id}/payments`, { amount: 300000, paidOn: new Date().toISOString().slice(0, 10), paidUntil: until }, T.h)).status, 200);
  const pay = (await pool.query("SELECT id FROM cls_payments WHERE group_id=$1 AND user_id=$2 AND status='approved' ORDER BY id DESC LIMIT 1", [vg.id, S.id])).rows[0];
  // Summani tuzatish: chekda 150 000 bo'lsa — summa o'zgaradi, muddat o'zgarmaydi, eski summa izohda qoladi.
  const paidBefore = (await pool.query("SELECT paid_until FROM cls_members WHERE group_id=$1 AND user_id=$2", [vg.id, S.id])).rows[0].paid_until;
  assert.equal((await call(`/admin/payments/${pay.id}/amount`, { amount: "150 000.00", reason: "chekda 150 000" }, T.h)).status, 200);
  const fixed = (await pool.query("SELECT amount, note FROM cls_payments WHERE id=$1", [pay.id])).rows[0];
  assert.equal(Number(fixed.amount), 150000);
  assert.match(fixed.note, /300 000 → 150 000 so‘m \(chekda 150 000\)/);
  assert.equal(String((await pool.query("SELECT paid_until FROM cls_members WHERE group_id=$1 AND user_id=$2", [vg.id, S.id])).rows[0].paid_until), String(paidBefore));
  assert.equal((await call(`/admin/payments/${pay.id}/amount`, { amount: 150000 }, S.h)).status, 403, "o'quvchi tuzata olmaydi");
  assert.equal((await call(`/admin/payments/${pay.id}/void`, { reason: "Takroriy chek" }, T.h)).status, 200);
  assert.equal((await call(`/admin/payments/${pay.id}/amount`, { amount: 100000 }, T.h)).status, 409, "bekor qilingan to'lov tuzatilmaydi");
  const after = (await pool.query("SELECT paid_until FROM cls_members WHERE group_id=$1 AND user_id=$2", [vg.id, S.id])).rows[0].paid_until;
  assert.ok(Math.abs(new Date(after).getTime() - new Date(before).getTime()) < 120_000, `${before} → ${after}`);
  assert.equal((await pool.query("SELECT status FROM cls_payments WHERE id=$1", [pay.id])).rows[0].status, "rejected");
  assert.equal((await call(`/admin/payments/${pay.id}/void`, { reason: "yana" }, T.h)).status, 409);
});

test("o'qituvchi sinfi: Bepul chegaralari (1 sinf, 10 o'quvchi, oyiga 3 test), online test, natijalar", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    const id = (await pool.query("SELECT id FROM users WHERE username=$1", [username])).rows[0].id;
    return { h: { "x-platform-session": login.token }, id };
  };
  const req = (path: string, extra: Record<string, string>, method = "GET", body?: unknown) =>
    fetch(base + "/api/platform" + path, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const A = await mk("tc_admin", "admin"), T = await mk("tc_teacher"), X = await mk("tc_outsider");
  assert.equal((await req("/tclass/me", X.h)).status, 403, "o'qituvchilar guruhida bo'lmagan foydalanuvchi");
  const g = (await (await req("/class/admin/groups", A.h, "POST", { name: "O‘qituvchilar TC", audience: "teachers" })).json()).group;
  await req(`/class/invite/${g.invite_code}/join`, T.h, "POST", { name: "Ustoz", phone: "+998901110001" });
  await req(`/class/admin/groups/${g.id}/members/${T.id}`, A.h, "POST", { action: "approve" });
  // Standart to'lovi hozircha yopiq.
  assert.equal((await req(`/class/groups/${g.id}/payments`, T.h, "POST", { amount: 100000, paidOn: new Date().toISOString().slice(0, 10), file: { data: Buffer.from("x".repeat(20)).toString("base64"), mime: "image/png", name: "c.png" } })).status, 403);

  const me = await (await req("/tclass/me", T.h)).json();
  assert.equal(me.tier, "free");
  assert.deepEqual([me.limits.classes, me.limits.students, me.limits.sessions, me.limits.ai], [1, 10, 3, 1]);
  const c = (await (await req("/tclass/classes", T.h, "POST", { name: "5-A sinf" })).json()).class;
  assert.equal((await req("/tclass/classes", T.h, "POST", { name: "Ikkinchi" })).status, 402, "Bepul: 1 sinf");

  // O'quvchilar havola orqali qo'shiladi; 10 tadan ortig'i qabul qilinmaydi.
  const info = await (await req("/tclass/join/" + c.invite_code, {})).json();
  assert.equal(info.class.name, "5-A sinf");
  const S: { h: Record<string, string>; id: string }[] = [];
  for (let i = 0; i < 11; i++) {
    const s = await mk("tc_s" + i);
    const r = await req("/tclass/join/" + c.invite_code, s.h, "POST", { name: "O‘quvchi " + i });
    assert.equal(r.status, i < 10 ? 200 : 402, "o'quvchi " + i);
    if (i < 10) S.push(s);
  }
  assert.equal((await (await req("/tclass/classes/" + c.id, T.h)).json()).members.length, 10);

  // Online test: o'qituvchi savollarni yuboradi; o'quvchi javobsiz savollarni ko'radi.
  const qs = [0, 1, 2, 3].map((i) => ({ text: "Savol " + i, opts: ["a", "b", "c"], c: i % 3 }));
  const s1 = (await (await req("/tclass/sessions", T.h, "POST", { classId: c.id, title: "1-dars testi", sourceRef: "a1:t1", questions: qs, minutes: 10 })).json()).session;
  assert.equal(s1.count, 4);
  assert.equal((await req("/tclass/s/" + s1.code, X.h)).status, 403, "sinfda yo'q odam");
  const view = await (await req("/tclass/s/" + s1.code, S[0].h)).json();
  assert.equal(view.questions.length, 4);
  assert.ok(view.questions.every((q: any) => q.c === undefined), "to'g'ri javob o'quvchiga yuborilmaydi");
  const res = await (await req(`/tclass/s/${s1.code}/submit`, S[0].h, "POST", { answers: [0, 1, 0, 0] })).json();
  assert.deepEqual(res.result, { correct: 3, total: 4 });
  assert.equal((await req(`/tclass/s/${s1.code}/submit`, S[0].h, "POST", { answers: [0, 1, 2, 0] })).status, 409, "bir marta");
  const live = await (await req("/tclass/sessions/" + s1.id, T.h)).json();
  assert.equal(live.students.find((x: any) => x.userId === S[0].id).pct, 75);
  assert.equal(live.students.filter((x: any) => x.state === "waiting").length, 9);
  assert.equal(live.perQuestion[1].correctPct, 100);
  assert.equal((await (await req("/tclass/my", S[1].h)).json()).classes[0].open.code, s1.code);

  // Oyiga 3 ta test; Bepulda faqat oxirgi test natijasi ochiq.
  const s2 = (await (await req("/tclass/sessions", T.h, "POST", { classId: c.id, title: "2-test", questions: qs })).json()).session;
  await req("/tclass/sessions", T.h, "POST", { classId: c.id, title: "3-test", questions: qs });
  assert.equal((await req("/tclass/sessions", T.h, "POST", { classId: c.id, title: "4-test", questions: qs })).status, 402);
  assert.equal((await req("/tclass/sessions/" + s1.id, T.h)).status, 402, "eski natija — Standart'da");
  const list = await (await req("/tclass/sessions", T.h)).json();
  assert.deepEqual(list.sessions.map((x: any) => x.locked), [false, true, true]);
  assert.equal((await (await req("/tclass/s/" + s2.code, S[0].h)).json()).session.status, "closed", "yangi test ochilsa eskisi yopiladi");

  // O'quvchini chiqarish joyni bo'shatadi.
  assert.equal((await req(`/tclass/classes/${c.id}/members/${S[9].id}`, T.h, "DELETE", {})).status, 200);
  const late = await mk("tc_late");
  assert.equal((await req("/tclass/join/" + c.invite_code, late.h, "POST", { name: "Kech" })).status, 200);
});
test("Juho seriyasi: token bilan import, ochiq mundarija/feed, kirishsiz dars va mehmon mashqlari, rasm ombori", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../server/curated/juho1-v1.json", import.meta.url), "utf8"));
  const body = (extra: any = {}) => ({ n: 2, youtubeId: "xoCRqWiYaGw", title: "Nakira va ma’rifa", topicAr: "النكرة والمعرفة", level: "A1", summary: "Sinov",
    publishAt: new Date(Date.now() + 7 * 864e5).toISOString(), package: { ...pkg, version: "juho2-v1" },
    assets: [{ name: "juho2-test.webp", mime: "image/webp", data: Buffer.from("RIFFtest").toString("base64") }], ...extra });
  const post = (b: any, token?: string) => fetch(base + "/api/automation/juho", { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: JSON.stringify(b) });
  assert.equal((await post(body())).status, 503, "token sozlanmagan — import yopiq");
  process.env.CONTENT_IMPORT_TOKEN = "t".repeat(40);
  assert.equal((await post(body(), "x".repeat(40))).status, 401);
  const r = await post(body({ testChat: "@ARABICNEWSKANALI" }), "t".repeat(40));
  assert.equal(r.status, 200, await r.clone().text());
  const { lessonId } = await r.json();
  // Sanasi kelmagan — mundarijada yo'q, lekin to'g'ridan havola ochiladi; feed'da sinov so'rovi bor.
  const list = await (await fetch(base + "/api/public/juho")).json();
  assert.deepEqual([list.items.length, list.next.n], [0, 2]);
  const one = await (await fetch(base + "/api/public/juho/2")).json();
  assert.equal(one.lessonId, lessonId);
  const feed = await (await fetch(base + "/api/public/juho-feed")).json();
  assert.equal(feed.items[0].test.chat, "@ARABICNEWSKANALI");
  assert.ok(feed.items[0].words > 0 && feed.items[0].questions > 0);
  // Kirishsiz dars va mashqlar.
  const xp = await (await fetch(base + `/api/learn/lessons/${lessonId}/experience`)).json();
  assert.equal(xp.available, true);
  assert.ok(!("answer" in xp.questions[0]), "javoblar oshkor emas");
  const at = await (await fetch(base + `/api/learn/lessons/${lessonId}/experience/guest-attempts`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: xp.version, phase: "practice" }) })).json();
  assert.ok(at.id.startsWith("guest-") && at.questions.length > 0 && !("answer" in at.questions[0]));
  const q = pkg.questions.find((x: any) => x.kind === "choice" && x.phase === "practice");
  const ok = await (await fetch(base + `/api/learn/lessons/${lessonId}/experience/guest-check`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: xp.version, questionId: q.id, answer: q.answer }) })).json();
  assert.deepEqual([ok.correct, ok.explanation], [true, q.explanation]);
  const wrong = q.choices.find((c: any) => c.id !== q.answer.choiceId);
  assert.equal((await (await fetch(base + `/api/learn/lessons/${lessonId}/experience/guest-check`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: xp.version, questionId: q.id, answer: { choiceId: wrong.id } }) })).json()).correct, false);
  const img = await fetch(base + "/api/learn/assets/juho2-test.webp");
  assert.deepEqual([img.status, img.headers.get("content-type"), Buffer.from(await img.arrayBuffer()).toString()], [200, "image/webp", "RIFFtest"]);
  assert.equal((await fetch(base + "/api/learn/assets/.env")).status, 400);
  // Qayta import (sana o'tgan) — o'sha dars yangilanadi va mundarijaga chiqadi.
  const again = await post(body({ publishAt: new Date(Date.now() - 60e3).toISOString() }), "t".repeat(40));
  assert.equal((await again.json()).lessonId, lessonId);
  const list2 = await (await fetch(base + "/api/public/juho")).json();
  assert.deepEqual(list2.items.map((i: any) => [i.n, i.lessonId, i.url.endsWith("/juho/2")]), [[2, lessonId, true]]);
  // Sodda format (Ko'r → Qoida → O'yin): paketsiz yuboriladi, mavjud paketga qarab tekshiriladi.
  assert.equal((await fetch(base + "/api/public/juho/2/play")).status, 404, "sodda format hali yo'q");
  const opts = { options: ["A", "B", "C"], answer: 0 };
  const play = {
    version: 1, words: ["camp", "stars", "relax", "famous"],
    rule: { title: "Ko‘rsatish olmoshlari", titleAr: "أسماء الإشارة", text: "Qisqa qoida.", cards: [{ name: "Yaqin", hint: "bu", ar: "هٰذَا", uz: "bu" }], examples: [{ lineId: "s2" }] },
    checkpoints: [{ id: "c1", after: "s3", prompt: "Savol?", ...opts }, { id: "c2", after: "s7", prompt: "Savol 2?", ...opts }],
    games: [
      { id: "g1", kind: "listen", lineId: "s4", prompt: "Tinglang", ...opts },
      { id: "g2", kind: "image", wordId: "camp", prompt: "Rasm", ...opts },
      { id: "g3", kind: "choice", ar: "هٰذَا ___", lineId: "s5", prompt: "To‘ldiring", ...opts },
      { id: "g4", kind: "choice", prompt: "Oddiy", ...opts },
      { id: "g5", kind: "order", lineId: "s6", uz: "Bu kitob", prompt: "Gap tuzing", tokens: ["هٰذَا", "كِتَابٌ"] },
      { id: "g6", kind: "choice", prompt: "Yana", ...opts },
    ],
    vocab: [{ lemma: "خَيْمَةٌ", lemmaUz: "chodir", form: "الْخَيْمَةِ", formUz: "chodirda", lineId: "s1" }],
  };
  const slim = (extra: any = {}) => { const b: any = body({ publishAt: new Date(Date.now() - 60e3).toISOString(), ...extra }); delete b.package; return b; };
  const bad = await post(slim({ play: { ...play, games: [...play.games.slice(1), { id: "g1", kind: "image", wordId: "figurative", prompt: "Rasm", ...opts }] } }), "t".repeat(40));
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).message, /Rasmli so‘z kerak/);
  assert.equal((await post(slim({ play: { ...play, checkpoints: [{ ...play.checkpoints[0], after: "s99" }] } }), "t".repeat(40))).status, 400);
  const good = await post(slim({ play }), "t".repeat(40));
  assert.equal(good.status, 200, await good.clone().text());
  const v = await (await fetch(base + "/api/public/juho/2/play")).json();
  assert.equal(v.lessonId, lessonId);
  assert.equal(v.lines.length, pkg.segments.length, "subtitr — paketdagi barcha gaplar");
  assert.ok(v.lines[0].tokens[0].t && v.lines[0].tokens[0].m && v.lines[0].uz);
  assert.deepEqual(v.words.map((w: any) => w.id), play.words);
  assert.ok(v.games.find((g: any) => g.kind === "image").image.startsWith("/learning-assets/"));
  assert.equal(v.play, true);
  const c2 = await (await fetch(base + "/api/public/juho/2")).json();
  assert.deepEqual([c2.words, c2.questions, c2.play], [1, 6, true], "kartochka: so'z boyligi va o'yinlar soni");
  assert.deepEqual(v.vocab.map((x: any) => [x.lemma, x.lineId]), [["خَيْمَةٌ", "s1"]]);
  assert.equal((await post(slim({ play: { ...play, vocab: [{ ...play.vocab[0], lineId: "s99" }] } }), "t".repeat(40))).status, 400);
  assert.equal((await (await fetch(base + `/api/learn/lessons/${lessonId}/experience`)).json()).available, true, "eski pleer ishlayveradi");
  delete process.env.CONTENT_IMPORT_TOKEN;
});

test("Oraliq nazorat: bankdan tanlov, 1 urinish (mashqsiz), vaqt tugagach serverdagi javoblar, og'zaki — tasodifiy bitta savol", async () => {
  const { hashPassword } = await import("../server/auth");
  const { setTranscriber } = await import("../server/classroom-tasks");
  const mk = async (u: string, role = "student") => {
    const id = (await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3) RETURNING id", [u, hashPassword("pass-" + u), role])).rows[0].id;
    const t = (await (await post("/api/platform/auth/password", { username: u, password: "pass-" + u })).json()).token;
    return { id, h: { "x-platform-session": t } };
  };
  const T = await mk("mt_admin", "admin"), S1 = await mk("mt_s1"), S2 = await mk("mt_s2");
  const call = (path: string, body: unknown, extra: Record<string, string>, method = "POST") =>
    fetch(base + "/api/platform/class" + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const get = (path: string, extra: Record<string, string>) => fetch(base + "/api/platform/class" + path, { headers: { ...headers, ...extra } });
  const qs = [...Array(30)].map((_, i) => ({ q: "Q" + i, options: ["to‘g‘ri", "x", "y", "z"], correct: 0, pool: i < 10 ? "L1:grammar" : i < 20 ? "L2:grammar" : "L3:soz" }));
  const tasks = [1, 2, 3].map((n) => ({ title: `Og‘zaki ${n}`, promptAr: "سُؤَالٌ " + n, textAr: "جَوَابٌ سِرِّيٌّ " + n, maxSeconds: 60, prepSeconds: 5, proctor: "off", shadow: false, pool: true }));
  const lesson = { key: "mt-n1", position: 60, kind: "midterm", title: "Oraliq nazorat", passPercent: 0, quiz: { questions: qs, maxAttempts: 1, timeLimitMinutes: 30, exam: true, draw: { "L1:grammar": 3, "L2:grammar": 3, "L3:soz": 2 } }, tasks };
  const seed = await (await fetch(base + "/api/platform/class/service/a1-pilot", { method: "POST", headers, body: JSON.stringify({ course: "b1", lessons: [lesson] }) })).json();
  const group = (await (await call("/admin/groups", { courseId: seed.courseId, name: "Nazorat guruhi" }, T.h)).json()).group;
  await call(`/admin/groups/${group.id}`, { autoApprove: true, offerRequired: false }, T.h, "PATCH");
  for (const S of [S1, S2]) await call(`/invite/${group.invite_code}/join`, { phone: "+99893" + String(Math.random()).slice(2, 9), name: "O‘quvchi" }, S.h);
  const lessonId = (await pool.query("SELECT id FROM cls_lessons WHERE course_id=$1 AND source_key='mt-n1'", [seed.courseId])).rows[0].id;
  await pool.query("INSERT INTO cls_group_lessons(group_id,lesson_id,opens_at,due_at) VALUES($1,$2,now()-interval '1 hour',now()+interval '5 hours')", [group.id, lessonId]);
  const d0 = await (await get(`/groups/${group.id}/lessons/${lessonId}`, S1.h)).json();
  assert.deepEqual([d0.quiz.questions, d0.quiz.exam, d0.quiz.status, d0.tasks.length, d0.oral.total, d0.oral.task, d0.oral.open], [8, true, "new", 0, 3, null, false]);
  assert.ok(!JSON.stringify(d0).includes("سِرِّيٌّ"), "javob matni o'quvchiga yuborilmaydi");
  assert.equal((await call(`/groups/${group.id}/lessons/${lessonId}/oral/start`, {}, S1.h)).status, 403, "avval test");
  const a = await (await call(`/groups/${group.id}/lessons/${lessonId}/attempts`, {}, S1.h)).json();
  assert.equal(a.questions.length, 8);
  assert.ok(a.endsAt && a.exam);
  const pools = a.questions.map((q: any) => qs.find((x) => x.q === q.q)!.pool);
  assert.deepEqual([pools.filter((p: string) => p === "L1:grammar").length, pools.filter((p: string) => p === "L3:soz").length], [3, 2]);
  const right = a.questions.map((q: any) => q.options.indexOf("to‘g‘ri"));
  assert.deepEqual(await (await call(`/attempts/${a.attemptId}/progress`, { answers: right }, S1.h)).json(), { saved: true });
  const r = await (await call(`/attempts/${a.attemptId}/submit`, { answers: right }, S1.h)).json();
  assert.deepEqual([r.exam, r.percent, r.review], [true, 100, null]);
  assert.equal((await call(`/groups/${group.id}/lessons/${lessonId}/attempts`, {}, S1.h)).status, 409, "ikkinchi urinish yo'q (mashq ham)");
  // Og'zaki: tasodifiy savol, qayta kirsa — o'sha savol; 2 martadan ortiq boshlab bo'lmaydi.
  const o1 = await (await call(`/groups/${group.id}/lessons/${lessonId}/oral/start`, {}, S1.h)).json();
  assert.ok(o1.task.prompt_ar.startsWith("سُؤَالٌ") && !("text_ar" in o1.task));
  const o2 = await (await call(`/groups/${group.id}/lessons/${lessonId}/oral/start`, {}, S1.h)).json();
  assert.deepEqual([o2.task.id, o2.starts], [o1.task.id, 2]);
  assert.equal((await call(`/groups/${group.id}/lessons/${lessonId}/oral/start`, {}, S1.h)).status, 403);
  const d1 = await (await get(`/groups/${group.id}/lessons/${lessonId}`, S1.h)).json();
  assert.deepEqual([d1.quiz.status, d1.quiz.percent, d1.oral.task.id, d1.oral.open], ["done", 100, o1.task.id, true]);
  setTranscriber(async () => ({ text: "جواب" }));
  const wav = Buffer.concat([Buffer.from("RIFF"), randomBytes(600)]).toString("base64");
  const other = (await pool.query("SELECT id FROM cls_tasks WHERE lesson_id=$1 AND id<>$2 LIMIT 1", [lessonId, o1.task.id])).rows[0].id;
  assert.equal((await call(`/groups/${group.id}/tasks/${other}/submit`, { audio: wav, mime: "audio/wav", seconds: 20 }, S1.h)).status, 403, "boshqa savolga yuborib bo'lmaydi");
  assert.equal((await call(`/groups/${group.id}/tasks/${o1.task.id}/submit`, { audio: wav, mime: "audio/wav", seconds: 20 }, S1.h)).status, 200);
  assert.equal((await call(`/groups/${group.id}/tasks/${o1.task.id}/submit`, { audio: wav, mime: "audio/wav", seconds: 20 }, S1.h)).status, 409);
  setTranscriber(undefined);
  // O'qituvchi qayta ruxsat bera oladi (savol o'zgarmaydi).
  await call(`/admin/groups/${group.id}/lessons/${lessonId}/oral-reset`, { userId: S1.id }, T.h);
  assert.equal((await pool.query("SELECT starts FROM cls_task_picks WHERE user_id=$1", [S1.id])).rows[0].starts, 0);
  // S2: vaqt tugadi, yubormadi — serverga yozilgan javoblar hisoblanadi; kechikkan yuborishdagi javoblar emas.
  const b = await (await call(`/groups/${group.id}/lessons/${lessonId}/attempts`, {}, S2.h)).json();
  const half = b.questions.map((q: any, i: number) => (i < 4 ? q.options.indexOf("to‘g‘ri") : null));
  await call(`/attempts/${b.attemptId}/progress`, { answers: half }, S2.h);
  await pool.query("UPDATE cls_attempts SET started_at=now()-interval '40 minutes' WHERE id=$1", [b.attemptId]);
  assert.equal((await (await call(`/attempts/${b.attemptId}/progress`, { answers: half }, S2.h)).json()).saved, false);
  const late = await (await call(`/attempts/${b.attemptId}/submit`, { answers: b.questions.map((q: any) => q.options.indexOf("to‘g‘ri")) }, S2.h)).json();
  assert.equal(late.percent, 50, "vaqtdan keyingi javoblar hisoblanmaydi");
  const res = await (await get(`/admin/groups/${group.id}/midterms`, T.h)).json();
  const m = res.midterms.find((x: any) => x.id === lessonId);
  assert.deepEqual(m.students.map((x: any) => x.percent), [100, 50]);
  assert.equal(m.students[0].sub_status, "submitted");
  // Yopilgandan keyin boshlab bo'lmaydi.
  await pool.query("UPDATE cls_group_lessons SET due_at=now()-interval '1 minute' WHERE group_id=$1 AND lesson_id=$2", [group.id, lessonId]);
  const S3 = await mk("mt_s3");
  await call(`/invite/${group.invite_code}/join`, { phone: "+99894" + String(Math.random()).slice(2, 9), name: "Kech" }, S3.h);
  assert.equal((await call(`/groups/${group.id}/lessons/${lessonId}/attempts`, {}, S3.h)).status, 403);
});
test("telefon + Telegram kodi bilan kirish va hisobni o'chirish", async () => {
  const phone = "+998 91 555 44 33";
  assert.equal((await post("/api/platform/auth/phone/register", { phone, fullName: "Tg Sinov", passcode: "kod1234" })).status, 200);
  const st = await (await post("/api/platform/auth/tg/start", { phone })).json();
  assert.match(st.nonce, /^[A-Za-z0-9_-]{32}$/);
  assert.equal((await post("/api/platform/auth/tg/confirm", { nonce: st.nonce, phone: "+998900000000", telegramId: "777001" })).status, 409, "boshqa raqam");
  assert.equal((await post("/api/platform/auth/tg/exchange", { nonce: st.nonce, code: "123456" })).status, 410, "tasdiqlanmagan");
  const cf = await post("/api/platform/auth/tg/confirm", { nonce: st.nonce, phone: "998915554433", telegramId: "777001" });
  assert.equal(cf.status, 200);
  const { code } = await cf.json();
  assert.match(code, /^\d{6}$/);
  assert.equal((await post("/api/platform/auth/tg/exchange", { nonce: st.nonce, code: code === "000000" ? "111111" : "000000" })).status, 401);
  assert.equal((await post("/api/platform/auth/tg/exchange", { nonce: randomBytes(24).toString("base64url"), code })).status, 410, "begona qurilma");
  const ex = await post("/api/platform/auth/tg/exchange", { nonce: st.nonce, code });
  assert.equal(ex.status, 200);
  const s = await ex.json();
  assert.equal(s.user.phone, "+998915554433");
  assert.equal((await post("/api/platform/auth/tg/exchange", { nonce: st.nonce, code })).status, 410, "kod bir martalik");
  assert.equal((await pool.query("SELECT telegram_id FROM users WHERE id=$1", [s.user.id])).rows[0].telegram_id, "777001");
  const st2 = await (await post("/api/platform/auth/tg/start", { phone: "+998933332211" })).json();
  assert.equal((await post("/api/platform/auth/tg/confirm", { nonce: st2.nonce, phone: "+998933332211", telegramId: "777002" })).status, 404);
  const H = { "x-platform-session": s.token };
  assert.equal((await post("/api/platform/me/delete", { confirm: "xato" }, H)).status, 400);
  assert.equal((await post("/api/platform/me/delete", { confirm: "O‘CHIRISH" }, H)).status, 200);
  const gone = await pool.query("SELECT full_name,phone,telegram_id,is_active FROM users WHERE id=$1", [s.user.id]);
  assert.deepEqual({ ...gone.rows[0] }, { full_name: "O‘chirilgan hisob", phone: null, telegram_id: null, is_active: false });
  const me = await fetch(base + "/api/platform/me", { headers: { ...headers, ...H } });
  assert.ok(!(await me.json().catch(() => ({}))).user, "sessiya yopilgan");
  assert.equal((await post("/api/platform/auth/phone/login", { phone, passcode: "kod1234" })).status, 401);
});

test("kitob o'yini: kod bir marta ishlaydi, bir vaqtda bitta qurilma, yulduzlar hisobda qoladi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student", phone?: string, guest = false) => {
    const pass = randomBytes(24).toString("hex");
    const id = (await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role,phone,is_guest) VALUES($1,$1,$2,true,$3,$4,$5) RETURNING id", [username, hashPassword(pass), role, phone ?? null, guest])).rows[0].id;
    const login = await (await post("/api/platform/auth/password", { username, password: pass })).json();
    return { h: { "x-platform-session": login.token } as Record<string, string>, id };
  };
  const A = await mk("kg_admin", "admin"), S = await mk("kg_one", "student", "+998901112201"), S2 = await mk("kg_two", "student", "+998901112202"), M = await mk("kg_guest", "student", undefined, true);
  const req = (path: string, extra: Record<string, string>, method = "GET", body?: unknown) =>
    fetch(base + "/api/platform" + path, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const d1 = "a".repeat(43), d2 = "b".repeat(43);
  const seed = { guideId: "kids1", codes: ["ZT-KDSN-2345", "ZT-KDSN-2346", "ZT-KDSN-2347"] };
  assert.equal((await fetch(base + "/api/platform/guides/service/test-codes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(seed) })).status, 403);
  assert.equal((await (await req("/guides/service/test-codes", {}, "POST", seed)).json()).added, 3);
  assert.equal((await (await req("/guides/service/test-codes", {}, "POST", seed)).json()).added, 0);

  assert.equal((await req("/guides/kids1/game/open", S.h, "POST", { device: d1 })).status, 403, "kitobsiz o'yin ochilmaydi");
  assert.equal((await req("/guides/kids1/game/open", {}, "POST", { device: d1 })).status, 401);
  assert.equal((await req("/guides/redeem", M.h, "POST", { code: seed.codes[0] })).status, 403, "mehmon hisobiga bog'lanmaydi");
  // Ikki kishi bir vaqtda kiritsa — faqat bittasi oladi.
  const race = await Promise.all([S, S2].map((u) => req("/guides/redeem", u.h, "POST", { code: seed.codes[0] })));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
  const W = race[0].status === 200 ? S : S2, L = W === S ? S2 : S;
  assert.equal((await req("/guides/redeem", W.h, "POST", { code: seed.codes[1] })).status, 409, "kitobi bor odam ikkinchi kodni bekorga sarflamaydi");
  assert.equal((await pool.query("SELECT used_at FROM guide_codes WHERE code=$1", [seed.codes[1]])).rows[0].used_at, null);

  assert.deepEqual((await (await req("/guides/kids1/game/open", W.h, "POST", { device: d1 })).json()).progress, {});
  assert.equal((await req("/guides/kids1/game/save", W.h, "POST", { device: d1, progress: { name: "Ali<b>", l0: { st: 3, acc: 96, err: 1, t: 60, date: "24.12.2026", code: "ABC" }, lastDay: "2026-12-24", streak: 2, stickers: ["01a", "yomon"], hack: 1 } })).status, 200);
  const opened = await (await req("/guides/kids1/game/open", W.h, "POST", { device: d2 })).json();
  assert.equal(opened.progress.l0.acc, 96);
  assert.equal(opened.progress.name, "Alib");
  assert.deepEqual(opened.progress.stickers, ["01a"]);
  assert.equal(opened.progress.hack, undefined);
  assert.equal((await req("/guides/kids1/game/save", W.h, "POST", { device: d1 })).status, 409, "birinchi qurilma yopildi");
  await req("/guides/kids1/game/save", W.h, "POST", { device: d2, progress: { l0: { st: 1, acc: 80 }, l1: { st: 2, acc: 90 } } });
  const best = (await (await req("/guides/kids1/game/open", W.h, "POST", { device: d2 })).json()).progress;
  assert.deepEqual([best.l0.acc, best.l1.acc, best.streak], [96, 90, 2], "yaxshi natija saqlanadi");
  assert.equal((await req("/guides/kids2/game/open", W.h, "POST", { device: d2 })).status, 403, "Kids 1 kodi Kids 2 ni ochmaydi");
  assert.equal((await req("/guides/kids1/game/open", L.h, "POST", { device: d1 })).status, 403);

  assert.equal((await req("/admin/guides/codes/lookup?code=" + seed.codes[0], W.h)).status, 403);
  const look = await (await req("/admin/guides/codes/lookup?code=" + seed.codes[0].toLowerCase(), A.h)).json();
  assert.equal(look.userId, W.id);
  assert.equal(look.guideId, "kids1");
  assert.equal((await req("/admin/guides/codes/lookup?code=ZT-AAAA-2222", A.h)).status, 404);
  // Hisob o'chsa ham ishlatilgan kod qayta ochilmaydi.
  await pool.query("UPDATE guide_codes SET used_by=NULL WHERE code=$1", [seed.codes[0]]);
  assert.equal((await req("/guides/redeem", L.h, "POST", { code: seed.codes[0] })).status, 409);
});

test("bosma kodlar: 5500 tadan, takrorsiz, o'z belgisi va raqami bilan, bekor qilinadi", async () => {
  const { hashPassword } = await import("../server/auth");
  const mk = async (username: string, role = "student") => {
    const pass = randomBytes(24).toString("hex");
    await pool.query("INSERT INTO users(full_name,username,password_hash,email_verified,role) VALUES($1,$1,$2,true,$3)", [username, hashPassword(pass), role]);
    return { "x-platform-session": (await (await post("/api/platform/auth/password", { username, password: pass })).json()).token } as Record<string, string>;
  };
  const A = await mk("ser_admin", "admin"), S = await mk("ser_one");
  const req = (path: string, extra: Record<string, string>, method = "GET", body?: unknown) =>
    fetch(base + "/api/platform" + path, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const all: string[] = [];
  for (const [guideId, prefix] of [["kids1", "K1"], ["kids2", "K2"], ["kids3", "K3"]]) {
    const b = { guideId, batch: "1-nashr", count: 5500 };
    const [x, y] = await Promise.all([req("/guides/service/batch", {}, "POST", b), req("/guides/service/batch", {}, "POST", b)]);
    assert.deepEqual([(await x.json()).created, (await y.json()).created].sort(), [0, 5500], "ikki marta chaqirilsa ham bitta partiya");
    const txt = (await (await req(`/admin/guides/${guideId}/print.txt?batch=1-nashr`, A)).text()).trim().split("\r\n");
    const csv = (await (await req(`/admin/guides/${guideId}/print.csv?batch=1-nashr`, A)).text()).trim().split("\r\n");
    assert.equal(txt.length, 5500);
    assert.ok(txt.every((c) => new RegExp(`^${prefix}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$`).test(c)));
    assert.equal(csv[1], `${prefix}-00001,${txt[0]}`);
    assert.equal(csv[5500], `${prefix}-05500,${txt[5499]}`);
    all.push(...txt);
  }
  assert.equal(new Set(all.map((c) => c.slice(3))).size, 16500, "uchala kitob bo'yicha takror yo'q");
  const ExcelJS = (await import("exceljs")).default, wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await (await req("/admin/guides/kids1/print.xlsx?batch=1-nashr", A)).arrayBuffer()) as any);
  assert.equal(wb.worksheets[0].rowCount, 5501);
  assert.equal(wb.worksheets[0].getCell("B2").value, all[0]);
  assert.equal((await req("/admin/guides/kids1/print.txt?batch=1-nashr", S)).status, 403);
  assert.equal((await fetch(base + "/api/platform/guides/service/batch", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403);
  assert.equal((await req("/guides/service/batch", { "x-platform-user-agent": "x" }, "POST", { guideId: "kids1", batch: "begona", count: 1 })).status, 403, "brauzerdan kelgan so'rov");
  // Bekor qilingan kod ochilmaydi, qaytarilsa ochiladi; belgisiz va kichik harfda ham topiladi.
  assert.equal((await (await req("/admin/guides/kids2/codes/block", A, "POST", { from: 1, to: 3, on: true })).json()).changed, 3);
  assert.equal((await req("/guides/redeem", S, "POST", { code: all[5500] })).status, 409);
  await req("/admin/guides/kids2/codes/block", A, "POST", { from: 1, to: 1, on: false });
  assert.equal((await (await req("/guides/redeem", S, "POST", { code: all[5500].toLowerCase().replace(/-/g, " ") })).json()).guideId, "kids2");
  assert.equal((await (await req("/admin/guides/kids2/codes/block", A, "POST", { from: 1, to: 3, on: true })).json()).changed, 0, "ishlatilgan kod bekor bo'lmaydi");
  assert.equal((await (await req("/admin/guides/codes/lookup?code=K2-00001", A)).json()).fullName, "ser_one");
  assert.equal((await (await req("/admin/guides/kids2/print.txt?batch=1-nashr", A)).text()).trim().split("\r\n").length, 5497, "ishlatilgan va bekor kodlar qayta bosilmaydi");
  // Keyingi qo'llanma: o'z belgisi, band belgi berilmaydi.
  assert.equal((await req("/admin/guides/juho/series", A, "POST", { prefix: "K1" })).status, 409);
  assert.equal((await req("/admin/guides/juho/series", A, "POST", { prefix: "jh" })).status, 200);
  const juho = await (await req("/admin/guides/juho/codes", A, "POST", { count: 20, batch: "sinov" })).json();
  assert.ok(juho.codes.every((c: string) => c.startsWith("JH-")));
  assert.equal((await req("/admin/guides/juho/series", A, "POST", { prefix: "JX" })).status, 409);
  const next = await (await req("/admin/guides/kids1/codes", A, "POST", { count: 5, batch: "2-nashr" })).json();
  assert.deepEqual([next.from, next.to], [5501, 5505], "raqam davom etadi");
});
