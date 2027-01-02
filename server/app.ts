import {registerExperience} from './experience';
import {registerJuhoSeries} from './juho-series';
import { registerClassDemo } from "./classroom-demo";
import { registerClassJoin } from "./classroom-join";
import { registerClassLoginHelp } from "./classroom-login-help";
import { registerClassMerge } from "./classroom-merge";
import { registerVideoCourse } from "./classroom-videocourse-routes";
import {registerPaymeWebhook,registerPaymeRoutes} from './payme';
import { registerAdminDesk } from "./admin-desk";
import { recoverAdministrator } from "./admin-recovery";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import session from "express-session";
import memorystore from "memorystore";
import connectPgSimple from "connect-pg-simple";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { registerRoutes } from "./routes";
import { migrateDatabase } from "./migrate";
import { apiSecurity, rateLimit } from "./security";
import { registerAuthRoutes } from "./auth-routes";
import { registerLearningRoutes } from "./learning-routes";
import { registerCommerceRoutes } from "./commerce";
import { registerPaymentBotRoutes } from "./payment-bot";
import { registerCommerceSupportRoutes } from "./commerce-support";
import { log } from "./logger";
import { pool } from "./db";
import { optionalAuth } from "./auth";
import {
  attachPlatformIdentity,
  registerPlatformBridge,
} from "./platform-bridge";
import { tubeEditor } from "./platform-editor";
import {
  initializeEditorBroker,
  registerEditorAuthorization,
} from "./platform-editors";
import { registerMarketplace } from "./marketplace";
import { registerMiniTests } from "./mini-tests";
import { registerClassroom } from "./classroom";
import { registerClassroomEnroll } from "./classroom-enroll";
import { registerClassBilling } from "./classroom-billing";
import { registerClassProfile } from "./classroom-profile";
import { registerClassroomFlow } from "./classroom-flow";
import { registerAssistReview } from "./classroom-assist";
import { registerClassNews } from "./classroom-news";
import { registerClassCampaign } from "./classroom-campaign";
import { registerClassNotices } from "./classroom-notices";
import { registerClassroomA1 } from "./classroom-a1";
import { registerClassVideo } from "./classroom-video";
import { registerClassChat } from "./classroom-chat";
import { registerClassZoom } from "./classroom-zoom";
import { registerClassTasks } from "./classroom-tasks";
import { registerAi } from "./ai";
import { registerClassPush } from "./classroom-notify";
import { registerClassStaff } from "./classroom-staff";
import { registerPlatformResources } from "./platform-resources";
import { registerGuideAccess } from "./guide-access";
import { registerTeacherClasses } from "./teacher-classes";

export async function createApplication(
  options: { production?: boolean; seed?: boolean } = {},
) {
  const production =
    options.production ?? process.env.NODE_ENV === "production";
  if (
    production &&
    (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32)
  )
    throw new Error(
      "SESSION_SECRET must contain at least 32 characters in production",
    );
  if (
    production &&
    (!process.env.APP_URL || !process.env.APP_URL.startsWith("https://"))
  )
    throw new Error("APP_URL must be an https:// URL in production");
  await migrateDatabase();
  if (process.env.ADMIN_RECOVERY_EMAIL || process.env.ADMIN_RECOVERY_REQUEST) {
    try {
      console.info(
        "ADMIN_RECOVERY_RESULT",
        JSON.stringify(
          await recoverAdministrator(pool, {
            email: process.env.ADMIN_RECOVERY_EMAIL,
            requestId: process.env.ADMIN_RECOVERY_REQUEST,
          }),
        ),
      );
    } catch {
      console.error("ADMIN_RECOVERY_RESULT recovery_failed_no_changes");
    }
  }
  const app = express();
  const httpServer = createServer(app);
  if (production) app.set("trust proxy", 1);
  app.disable("x-powered-by");
  registerPaymeWebhook(app);
  app.use("/api/commerce/telegram/webhook", express.json({ limit: "32kb" }));
  app.use("/api/admin/lesson-package", express.json({ limit: "2mb" }));
  // Zoom webhook imzosi xom tana bo'yicha tekshiriladi.
  app.use("/api/zoom/webhook", express.json({ limit: "256kb", verify: (req, _res, buf) => { (req as any).rawBody = Buffer.from(buf); } }));
  // O'quvchi audiosi (base64, ~8 MB gacha).
  app.use(/^\/api\/platform\/class\/groups\/[^/]+\/tasks\/[^/]+\/submit$/, express.json({ limit: "60mb" }));
  // Chatga ovoz, rasm yoki PDF (base64, 10 MB gacha).
  app.use(/^\/api\/platform\/class\/groups\/[^/]+\/chat$/, express.json({ limit: "15mb" }));
  app.use("/api/platform/class/staff/news", express.json({ limit: "64mb" }));
  // O'qituvchi videosi (xom mp4, sayt serveridan xizmat kaliti bilan).
  app.use(/^\/api\/platform\/class\/service\/video-file\/[^/]+$/, express.raw({ type: "*/*", limit: "120mb" }));
  app.use(express.json({ limit: "10mb" }));
  const MemoryStore = memorystore(session);
  const PgStore = connectPgSimple(session);
  app.use(
    session({
      secret: process.env.SESSION_SECRET || randomBytes(32).toString("hex"),
      resave: false,
      saveUninitialized: false,
      store: production
        ? new PgStore({
            pool,
            createTableIfMissing: false,
            tableName: "session",
          })
        : new MemoryStore({ checkPeriod: 86400000 }),
      cookie: {
        secure: production,
        httpOnly: true,
        sameSite: "lax",
        maxAge: 7 * 86400000,
      },
    }),
  );
  const editor = tubeEditor(app);
  app.use(editor.middleware);
  editor.routes();
  app.use(apiSecurity);
  await initializeEditorBroker(app);
  app.use("/api", attachPlatformIdentity);
  app.use("/api", optionalAuth);
  const limitAuthentication = rateLimit("auth", 120, 900);
  app.use("/api/auth", (req, res, next) => {
    // Reading a session during navigation must not exhaust sign-in attempt limits.
    if (req.method === "GET" && req.path === "/me") return next();
    return limitAuthentication(req, res, next);
  });
  app.use((req, res, next) => {
    if (
      /\/api\/user\/lessons\/\d+\/(generate|whisper-transcribe|whisper-audio-upload)$/.test(
        req.path,
      )
    )
      return rateLimit("ai", 6, 300)(req, res, next);
    next();
  });
  app.use((req, res, next) => {
    const started = Date.now();
    res.on("finish", () => {
      if (req.path.startsWith("/api"))
        log(
          `${req.method} ${req.path} ${res.statusCode} ${Date.now() - started}ms`,
        );
    });
    next();
  });
  if (
    options.seed !== false &&
    !production &&
    process.env.ENABLE_DEMO_SEED === "true"
  ) {
    const { seedDemo } = await import("./demo-data");
    await seedDemo();
  }
  await registerAuthRoutes(app);
  registerPlatformBridge(app);
  registerEditorAuthorization(app);
  registerMarketplace(app, httpServer);
  registerMiniTests(app);
  registerClassBilling(app);
  registerClassProfile(app);
  registerClassDemo(app);
  registerClassJoin(app);
  registerClassLoginHelp(app);
  registerClassMerge(app);
  registerVideoCourse(app);
  registerClassroomEnroll(app);
  registerClassroomFlow(app);
  registerAssistReview(app);
  registerClassNews(app);
  registerClassCampaign(app);
  registerClassNotices(app);
  registerClassroomA1(app);
  registerClassVideo(app);
  registerClassroom(app);
  registerClassChat(app);
  registerClassZoom(app);
  registerClassTasks(app);
  await registerAi(app);
  registerClassPush(app);
  registerClassStaff(app);
  registerAdminDesk(app);
  registerExperience(app);
  registerJuhoSeries(app);
  registerGuideAccess(app);
  registerTeacherClasses(app);
  registerPlatformResources(app);
  await registerCommerceRoutes(app);
  registerPaymeRoutes(app);
  registerCommerceSupportRoutes(app);
  await registerPaymentBotRoutes(app);
  await registerLearningRoutes(app);
  await registerRoutes(httpServer, app);
  app.use("/api", (_req, res) => {
    res.status(404).json({ message: "API yo‘li topilmadi" });
  });
  app.use((error: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    const databaseCode = error.code || error.cause?.code;
    const status = Number(
      error.status ||
        error.statusCode ||
        (error.name === "ZodError"
          ? 400
          : databaseCode === "23505"
            ? 409
            : databaseCode === "23503"
              ? 400
              : error.code === "LIMIT_FILE_SIZE"
                ? 413
                : error.name === "MulterError"
                  ? 400
                  : 500),
    );
    console.error("Request failed", {
      status,
      name: error.name,
      code: databaseCode,
    });
    res.status(status).json({
      ...(typeof error.code === "string" &&
      (error.name === "CommerceError" ||
        ["LESSON_LOCKED", "LOGIN_REQUIRED", "INSUFFICIENT_BALANCE"].includes(
          error.code,
        ))
        ? {
            code: error.code,
            lessonId: error.lessonId,
            priceCoins: error.priceCoins,
            lesson: error.lesson,
          }
        : {}),
      message:
        status < 500
          ? databaseCode === "23505"
            ? "Bu ma’lumot allaqachon mavjud"
            : databaseCode === "23503"
              ? "Bog‘langan ma’lumot topilmadi"
              : error.code === "LIMIT_FILE_SIZE"
                ? "Fayl hajmi ruxsat etilgan limitdan oshdi"
                : error.name === "ZodError"
                  ? error.issues?.[0]?.message ||
                    "Ma’lumot formatini tekshiring"
                  : error.message
          : "Tizimda xatolik yuz berdi. Qayta urinib ko‘ring.",
    });
  });
  return { app, httpServer };
}
