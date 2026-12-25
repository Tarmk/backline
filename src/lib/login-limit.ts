import "server-only";
import { isIPv4, isIPv6 } from "node:net";
import { eq, inArray, lt, sql } from "drizzle-orm";
import { getDb, schema } from "./db";
import { sha256 } from "./password";

/**
 * Slows down password guessing. Counts live in Postgres because the app can run
 * as several serverless instances that share no memory.
 *
 * The main limit is per email *and* network, so someone guessing from elsewhere
 * can't lock an organiser out on the night of a show. The other two are looser:
 * a whole venue may share one address, and the per-email limit is only there for
 * guessing spread over many networks.
 */
const WINDOW_MS = 15 * 60 * 1000;
export const LIMITS = { ip: 50, pair: 10, email: 100 } as const;

export type LimitResult = { allowed: true } | { allowed: false; retryMin: number };

/** The visitor's network: an IPv4 address, or the /64 an IPv6 user controls. */
export function clientIp(headers: Pick<Headers, "get">): string {
  // Vercel and Caddy both replace whatever the visitor sent in this header.
  const ip = headers.get("x-forwarded-for")?.split(",")[0].trim().toLowerCase() ?? "";
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return "unknown";
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  const [head, tail] = ip.split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const groups = tail === undefined ? start : [...start, ...Array(8 - start.length - end.length).fill("0"), ...end];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

function keysFor(email: string, ip: string) {
  return {
    ip: sha256(`ip:${ip}`),
    pair: sha256(`pair:${ip}:${email}`),
    email: sha256(`email:${email}`),
  };
}

/** Count one sign-in attempt and say whether it may go ahead. */
export async function countAttempt(email: string, ip: string, now = new Date()): Promise<LimitResult> {
  const db = await getDb();
  const attempts = schema.loginAttempts;
  await db.delete(attempts).where(lt(attempts.resetAt, now));

  const keys = keysFor(email, ip);
  const expired = sql`${attempts.resetAt} <= ${now.toISOString()}::timestamptz`;
  // In this order, and stopping at the first full one: once a single network is
  // blocked, its tries no longer count towards the email's own limit.
  for (const kind of ["ip", "pair", "email"] as const) {
    const [row] = await db
      .insert(attempts)
      .values({ key: keys[kind], count: 1, resetAt: new Date(now.getTime() + WINDOW_MS) })
      .onConflictDoUpdate({
        target: attempts.key,
        set: {
          count: sql`case when ${expired} then 1 else ${attempts.count} + 1 end`,
          resetAt: sql`case when ${expired} then excluded.reset_at else ${attempts.resetAt} end`,
        },
      })
      .returning({ count: attempts.count, resetAt: attempts.resetAt });
    if (row.count > LIMITS[kind]) {
      return { allowed: false, retryMin: Math.max(1, Math.ceil((row.resetAt.getTime() - now.getTime()) / 60_000)) };
    }
  }
  return { allowed: true };
}

/** The password was right: forget this person's earlier typos and don't count the attempt. */
export async function forgiveAttempt(email: string, ip: string): Promise<void> {
  const db = await getDb();
  const attempts = schema.loginAttempts;
  const keys = keysFor(email, ip);
  await db.delete(attempts).where(eq(attempts.key, keys.pair));
  // Only one back here, or signing in to your own account would reset the limit for guessing others.
  await db
    .update(attempts)
    .set({ count: sql`greatest(${attempts.count} - 1, 0)` })
    .where(inArray(attempts.key, [keys.ip, keys.email]));
}
