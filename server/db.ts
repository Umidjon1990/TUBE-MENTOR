import { existsSync } from "node:fs";
if(existsSync(".env"))process.loadEnvFile(".env");
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "@shared/schema";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL must be set. Did you forget to provision a database?");
}

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DB_POOL_MAX || 10),
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  options: "-c timezone=UTC",
});

// Postgres restarts (upgrades, maintenance) drop open connections. Without a
// listener, pg re-throws that as an unhandled 'error' event and kills the
// whole process. Log it instead: the pool discards the broken client and
// opens a fresh one on the next query.
const logDbError = (error: Error) =>
  console.error("[db] connection error:", error.message);
pool.on("error", logDbError);
// Clients that are checked out (transactions, long jobs) emit on themselves,
// not on the pool, so give each new client its own listener too.
pool.on("connect", (client) => client.on("error", logDbError));

export const db = drizzle(pool, { schema });
