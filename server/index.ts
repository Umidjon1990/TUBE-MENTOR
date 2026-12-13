import { createApplication } from "./app";
import { serveStatic } from "./static";
import { pool } from "./db";
import { startMaintenance } from "./maintenance";
import { startPaymentMaintenance } from "./payment-bot";
import { startClassNotifications } from "./classroom-notify";
import { startClassAssist } from "./classroom-assist";
import { log } from "./logger";

async function main() {
  const { app, httpServer } = await createApplication();
  if (process.env.NODE_ENV === "production") serveStatic(app);
  else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }
  const stopMaintenance = startMaintenance();
  const stopPaymentMaintenance = startPaymentMaintenance();
  const stopClassNotifications = startClassNotifications();
  const stopClassAssist = startClassAssist();
  const port = Number(process.env.PORT || 5000);
  httpServer.listen({ port, host: "0.0.0.0" }, () =>
    log(`serving on port ${port} (Node ${process.versions.node})`),
  );
  // Railway sends SIGTERM when a new deploy replaces this one. Shut down
  // cleanly and exit 0 so the old deployment is not reported as crashed.
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} received, shutting down`);
    stopMaintenance();
    stopPaymentMaintenance();
    stopClassNotifications();
    stopClassAssist();
    const finish = () => void pool.end().catch(() => {}).finally(() => process.exit(0));
    httpServer.close(finish);
    httpServer.closeIdleConnections();
    // Long video streams and keep-alive sockets would otherwise hold the close.
    setTimeout(() => httpServer.closeAllConnections(), 5000).unref();
    setTimeout(() => {
      log("shutdown timed out, exiting");
      process.exit(0);
    }, 10000).unref();
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => shutdown(signal));
}
main().catch((error) => {
  console.error("Startup failed:", error.message);
  process.exitCode = 1;
});
