import { beforeEach, describe, expect, it } from "vitest";
import { getDb, schema } from "@/lib/db";
import { clientIp, countAttempt, forgiveAttempt, LIMITS } from "@/lib/login-limit";

const NOW = new Date("2026-12-26T12:00:00Z");
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);

async function tries(n: number, email: string, ip: string, now = NOW) {
  let last = await countAttempt(email, ip, now);
  for (let i = 1; i < n; i++) last = await countAttempt(email, ip, now);
  return last;
}

describe("sign-in limit (in-memory Postgres)", () => {
  beforeEach(async () => {
    await (await getDb()).delete(schema.loginAttempts);
  });

  it("allows ten tries, then asks to wait until the 15 minutes are up", async () => {
    expect(await tries(LIMITS.pair, "a@x.test", "1.1.1.1")).toEqual({ allowed: true });
    expect(await countAttempt("a@x.test", "1.1.1.1", later(5))).toEqual({ allowed: false, retryMin: 10 });
    // Trying again while blocked doesn't make the wait longer.
    expect(await countAttempt("a@x.test", "1.1.1.1", later(14.5))).toEqual({ allowed: false, retryMin: 1 });
    expect(await countAttempt("a@x.test", "1.1.1.1", later(15))).toEqual({ allowed: true });
  });

  it("doesn't let parallel tries slip through", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => countAttempt("a@x.test", "1.1.1.1", NOW)));
    expect(results.filter((r) => r.allowed)).toHaveLength(LIMITS.pair);
  });

  it("doesn't lock the organiser out when someone else guesses their password", async () => {
    await tries(300, "a@x.test", "6.6.6.6");
    expect(await countAttempt("a@x.test", "1.1.1.1", NOW)).toEqual({ allowed: true });
  });

  it("limits one network trying many emails", async () => {
    for (let i = 0; i < LIMITS.ip; i++) {
      expect((await countAttempt(`${i}@x.test`, "6.6.6.6", NOW)).allowed).toBe(true);
    }
    expect((await countAttempt("new@x.test", "6.6.6.6", NOW)).allowed).toBe(false);
    expect((await countAttempt("new@x.test", "1.1.1.1", NOW)).allowed).toBe(true);
  });

  it("limits many networks trying one email", async () => {
    for (let i = 0; i < LIMITS.email; i++) await countAttempt("a@x.test", `10.0.0.${i}`, NOW);
    expect((await countAttempt("a@x.test", "10.0.1.1", NOW)).allowed).toBe(false);
  });

  it("forgets typos after a successful sign-in", async () => {
    await tries(LIMITS.pair, "a@x.test", "1.1.1.1");
    await forgiveAttempt("a@x.test", "1.1.1.1");
    expect((await tries(LIMITS.pair, "a@x.test", "1.1.1.1")).allowed).toBe(true);
  });

  it("doesn't let signing in to your own account reset the limit for guessing others", async () => {
    for (let i = 0; i < LIMITS.ip; i++) await countAttempt(`${i}@x.test`, "6.6.6.6", NOW);
    await forgiveAttempt("0@x.test", "6.6.6.6");
    expect((await countAttempt("b@x.test", "6.6.6.6", NOW)).allowed).toBe(true);
    expect((await countAttempt("c@x.test", "6.6.6.6", NOW)).allowed).toBe(false);
  });

  it("stores no email or address, and clears old counts", async () => {
    const db = await getDb();
    await countAttempt("a@x.test", "1.1.1.1", NOW);
    expect(JSON.stringify(await db.select().from(schema.loginAttempts))).not.toMatch(/x\.test|1\.1\.1\.1/);
    await countAttempt("b@x.test", "2.2.2.2", later(16));
    expect(await db.select().from(schema.loginAttempts)).toHaveLength(3);
  });
});

describe("clientIp", () => {
  const ip = (value?: string) => clientIp(new Headers(value === undefined ? {} : { "x-forwarded-for": value }));

  it("uses the first address", () => {
    expect(ip("1.2.3.4, 10.0.0.1")).toBe("1.2.3.4");
    expect(ip("::ffff:1.2.3.4")).toBe("1.2.3.4");
  });

  it("treats an IPv6 /64 as one visitor", () => {
    expect(ip("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(ip("2001:0db8:0001:0002:ffff:1:2:3")).toBe("2001:db8:1:2::/64");
    expect(ip("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ip("::1")).toBe("0:0:0:0::/64");
  });

  it("copes with a missing or odd header", () => {
    expect(ip()).toBe("unknown");
    expect(ip("nonsense")).toBe("unknown");
  });
});
