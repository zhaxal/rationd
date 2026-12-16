import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { NextApiRequest, NextApiResponse } from "next";
import { fromNodeHeaders } from "better-auth/node";
import type { Selectable } from "kysely";
import { db } from "@/database";
import { auth } from "@/lib/auth";
import type { User } from "@/types/db";

export type AuthUser = Selectable<User>;

export function generateId(): string {
  return crypto.randomUUID();
}

export function generateApiKey(): string {
  return crypto.randomBytes(16).toString("hex");
}

// ── Rate limiting (in-memory fixed window) ────────────────────────────────

interface Bucket {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly store = new Map<string, Bucket>();
  private readonly maxKeys = 50_000;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  private sweep(now: number): void {
    for (const [k, b] of this.store) {
      if (b.resetAt <= now) this.store.delete(k);
    }
    while (this.store.size >= this.maxKeys) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
  }

  check(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const b = this.store.get(key);
    if (!b || b.resetAt <= now) {
      if (b) this.store.delete(key);
      return { allowed: true, retryAfterSec: 0 };
    }
    if (b.count >= this.limit) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  hit(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const existing = this.store.get(key);
    if (!existing || existing.resetAt <= now) {
      if (this.store.size >= this.maxKeys) this.sweep(now);
      this.store.set(key, { count: 1, resetAt: now + this.windowMs });
      return { allowed: true, retryAfterSec: 0 };
    }
    existing.count += 1;
    if (existing.count > this.limit) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  reset(key: string): void {
    this.store.delete(key);
  }
}

const FIFTEEN_MINUTES = 15 * 60 * 1000;
export const clientFailures = new RateLimiter(30, FIFTEEN_MINUTES);
export const loginFailures = new RateLimiter(10, FIFTEEN_MINUTES);

export function isTrustedProxyEnv(): boolean {
  const flag = process.env.TRUST_PROXY?.trim().toLowerCase();
  if (flag === "1" || flag === "true") return true;
  if (flag === "0" || flag === "false") return false;
  return Boolean(
    process.env.AMPLIFY_BACKEND_URL ||
      process.env.AMPLIFY_BACKEND_BRANCH_ARN ||
      process.env.AMPLIFY_APP_URL,
  );
}

function stripIpPort(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end > 0) return trimmed.slice(1, end);
  }
  const parts = trimmed.split(":");
  if (parts.length === 2 && /^\d+$/.test(parts[1])) {
    return parts[0];
  }
  return trimmed;
}

export function clientIp(req: IncomingMessage): string {
  const trustProxy = isTrustedProxyEnv();
  if (trustProxy) {
    const cfViewer = req.headers["cloudfront-viewer-address"];
    const cfRaw = Array.isArray(cfViewer) ? cfViewer[0] : cfViewer;
    if (typeof cfRaw === "string" && cfRaw.trim()) {
      const clean = stripIpPort(cfRaw);
      if (clean) return clean;
    }

    const realIp = req.headers["x-real-ip"];
    const realRaw = Array.isArray(realIp) ? realIp[0] : realIp;
    if (typeof realRaw === "string" && realRaw.trim()) {
      return realRaw.trim();
    }

    const xff = req.headers["x-forwarded-for"];
    const raw = Array.isArray(xff) ? xff[0] : xff;
    if (typeof raw === "string" && raw.trim()) {
      const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length > 0) return parts[0];
    }
  }
  return req.socket?.remoteAddress || "unknown";
}

// ── CSRF origin check ─────────────────────────────────────────────────────

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function checkSameOriginCsrf(req: NextApiRequest, res: NextApiResponse): boolean {
  const method = (req.method || "GET").toUpperCase();
  if (SAFE_METHODS.has(method)) return true;
  if (extractBearer(req)) return true;

  const originHeader = req.headers.origin;
  if (typeof originHeader !== "string" || !originHeader.trim()) {
    return true;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    res.status(403).json({ error: "Invalid Origin header" });
    return false;
  }

  const allowedHosts = new Set<string>();
  const reqHost = req.headers.host?.trim().toLowerCase();
  if (reqHost) allowedHosts.add(reqHost);

  if (isTrustedProxyEnv()) {
    const xfhRaw = req.headers["x-forwarded-host"];
    const xfh = (Array.isArray(xfhRaw) ? xfhRaw[0] : xfhRaw)?.split(",")[0]?.trim().toLowerCase();
    if (xfh) allowedHosts.add(xfh);
  }

  for (const envUrl of [
    process.env.PUBLIC_ORIGIN,
    process.env.BETTER_AUTH_URL,
    process.env.AMPLIFY_APP_URL,
  ]) {
    if (!envUrl) continue;
    try {
      allowedHosts.add(new URL(envUrl.trim()).host.toLowerCase());
    } catch {
      // ignore invalid
    }
  }

  if (allowedHosts.size > 0 && !allowedHosts.has(parsedOrigin.host.toLowerCase())) {
    res.status(403).json({ error: "Cross-origin request forbidden" });
    return false;
  }
  return true;
}

// ── Registration gating ───────────────────────────────────────────────────

export async function getRegistrationStatus(): Promise<{ open: boolean; inviteRequired: boolean }> {
  const row = await db
    .selectFrom("user")
    .select(db.fn.countAll<number>().as("c"))
    .executeTakeFirst();
  const count = Number(row?.c ?? 0);
  if (count === 0) {
    return { open: true, inviteRequired: false };
  }
  const invite = process.env.INVITE_CODE?.trim() || "";
  if (invite.length > 0) {
    return { open: true, inviteRequired: true };
  }
  return { open: false, inviteRequired: false };
}

export function inviteCodeMatches(candidate: unknown): boolean {
  const expected = process.env.INVITE_CODE?.trim() || "";
  if (!expected || typeof candidate !== "string") return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ── Session & API key resolution ──────────────────────────────────────────

export function extractBearer(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== "string") return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return m ? m[1].trim() : null;
}

/** Session-cookie auth only (no Bearer API-key fallback). Use for sensitive routes. */
export async function getSessionUser(
  req: IncomingMessage,
  res?: NextApiResponse,
): Promise<AuthUser | null> {
  if (res && !res.getHeader("Cache-Control")) {
    res.setHeader("Cache-Control", "private, no-store");
  }

  const sessionResult = await auth.api.getSession({
    headers: fromNodeHeaders(req.headers),
    returnHeaders: true,
  });

  if (res && sessionResult?.headers) {
    forwardAuthCookies(sessionResult.headers, res);
  }

  const sessionUser = sessionResult?.response?.user;
  if (sessionUser?.id) {
    const user = await db
      .selectFrom("user")
      .selectAll()
      .where("id", "=", sessionUser.id)
      .executeTakeFirst();
    if (user) return user;
  }
  return null;
}

export async function getAuthUser(
  req: IncomingMessage,
  res?: NextApiResponse,
): Promise<AuthUser | null> {
  const sessionUser = await getSessionUser(req, res);
  if (sessionUser) return sessionUser;

  // Also support Authorization: Bearer <api_key> for REST API callers
  const bearer = extractBearer(req);
  if (bearer) {
    const ipKey = `ip:${clientIp(req)}`;
    if (!clientFailures.check(ipKey).allowed) {
      return null;
    }
    const user = await db
      .selectFrom("user")
      .selectAll()
      .where("api_key", "=", bearer)
      .executeTakeFirst();
    if (user) return user;
    clientFailures.hit(ipKey);
  }

  return null;
}

export async function getUserByApiKey(
  req: NextApiRequest,
): Promise<{ user: AuthUser | null; rateLimited: boolean; retryAfterSec: number }> {
  const ipKey = `ip:${clientIp(req)}`;
  const gate = clientFailures.check(ipKey);
  if (!gate.allowed) {
    return { user: null, rateLimited: true, retryAfterSec: gate.retryAfterSec };
  }

  const queryKey = typeof req.query.key === "string" ? req.query.key.trim() : "";
  const candidate = queryKey || extractBearer(req) || "";
  if (!candidate) {
    return { user: null, rateLimited: false, retryAfterSec: 0 };
  }

  const user = await db
    .selectFrom("user")
    .selectAll()
    .where("api_key", "=", candidate)
    .executeTakeFirst();

  if (!user) {
    const hit = clientFailures.hit(ipKey);
    return {
      user: null,
      rateLimited: !hit.allowed,
      retryAfterSec: hit.retryAfterSec,
    };
  }

  return { user, rateLimited: false, retryAfterSec: 0 };
}

export function forwardAuthCookies(headers: Headers | undefined, res: NextApiResponse): void {
  if (!headers) return;
  const setCookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : headers.get("set-cookie")
        ? [headers.get("set-cookie") as string]
        : [];

  if (setCookies.length === 0) return;

  const existing = res.getHeader("Set-Cookie");
  const prev = Array.isArray(existing)
    ? existing.map(String)
    : existing
      ? [String(existing)]
      : [];
  res.setHeader("Set-Cookie", [...prev, ...setCookies]);
}
