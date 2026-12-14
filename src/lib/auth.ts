import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { db, dbType } from "@/database";

function resolveBaseUrl(): string | undefined {
  const candidates = [
    process.env.BETTER_AUTH_URL,
    process.env.PUBLIC_ORIGIN,
    process.env.AMPLIFY_APP_URL,
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    try {
      return new URL(trimmed).origin;
    } catch {
      // ignore invalid URL
    }
  }
  if (process.env.NODE_ENV !== "production") {
    return "http://localhost:3000";
  }
  return undefined;
}

function resolveTrustedOrigins(): string[] | undefined {
  const origins = [
    process.env.PUBLIC_ORIGIN,
    process.env.AMPLIFY_APP_URL,
    process.env.BETTER_AUTH_URL,
  ]
    .flatMap((v) => (v ? v.split(",") : []))
    .map((v) => v.trim())
    .filter(Boolean);
  return origins.length > 0 ? Array.from(new Set(origins)) : undefined;
}

function resolveUseSecureCookies(baseURL: string | undefined): boolean | undefined {
  if (process.env.ALLOW_INSECURE_COOKIES === "1" || process.env.ALLOW_INSECURE_COOKIES === "true") {
    return false;
  }
  if (baseURL) {
    return baseURL.startsWith("https://");
  }
  if (process.env.NODE_ENV === "production") {
    return true;
  }
  return false;
}

export function resolveAuthSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET || process.env.JWT_SECRET;
  if (secret && secret.trim().length > 0) {
    return secret;
  }
  if (process.env.NODE_ENV === "production" && process.env.NEXT_PHASE !== "phase-production-build") {
    throw new Error("BETTER_AUTH_SECRET or JWT_SECRET environment variable must be set in production");
  }
  return "rationd-dev-secret-only-not-for-production-use";
}

function inviteMatches(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== "string") return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const resolvedBaseUrl = resolveBaseUrl();
const resolvedSecureCookies = resolveUseSecureCookies(resolvedBaseUrl);

export const auth = betterAuth({
  baseURL: resolvedBaseUrl,
  database: { db, type: dbType, transaction: true },
  secret: resolveAuthSecret(),
  trustedOrigins: resolveTrustedOrigins(),
  advanced: {
    useSecureCookies: resolvedSecureCookies,
    ipAddress: {
      ipAddressHeaders: ["cloudfront-viewer-address", "x-real-ip", "cf-connecting-ip"],
    },
  },
  emailAndPassword: {
    enabled: true,
    autoSignIn: true,
    minPasswordLength: 8,
    maxPasswordLength: 200,
    password: {
      hash: async (password) => bcrypt.hash(password, 10),
      verify: async ({ hash, password }) => bcrypt.compare(password, hash),
    },
  },
  session: {
    expiresIn: 60 * 60 * 24 * 30, // 30 days
    updateAge: 60 * 60 * 24,
  },
  rateLimit: {
    enabled: process.env.NODE_ENV === "production",
    window: 15 * 60,
    max: 100,
    customRules: {
      "/sign-in/email": { window: 15 * 60, max: 10 },
      "/sign-up/email": { window: 15 * 60, max: 10 },
      "/change-password": { window: 15 * 60, max: 10 },
      "/change-email": { window: 15 * 60, max: 10 },
    },
  },
  user: {
    additionalFields: {
      api_key: { type: "string", required: false, input: false },
      daily_calories: { type: "number", required: false, input: false },
      daily_protein: { type: "number", required: false, input: false },
      daily_carbs: { type: "number", required: false, input: false },
      daily_fat: { type: "number", required: false, input: false },
      daily_fiber: { type: "number", required: false, input: false },
      daily_sugar: { type: "number", required: false, input: false },
      daily_sodium: { type: "number", required: false, input: false },
      weight_unit: { type: "string", required: false, defaultValue: "kg", input: false },
      timezone: { type: "string", required: false, defaultValue: "UTC", input: false },
      sex: { type: "string", required: false, input: false },
      birth_year: { type: "number", required: false, input: false },
      height_cm: { type: "number", required: false, input: false },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          const email = user.email.trim().toLowerCase();
          const name = user.name?.trim() || email.split("@")[0] || "user";
          return {
            data: {
              ...user,
              email,
              name,
              api_key: crypto.randomBytes(16).toString("hex"),
              weight_unit: "kg",
              timezone: "UTC",
            },
          };
        },
      },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/sign-up/email") {
        if (ctx.body && typeof ctx.body.email === "string") {
          ctx.body.email = ctx.body.email.trim().toLowerCase();
        }
        const row = await db
          .selectFrom("user")
          .select(db.fn.countAll<number>().as("c"))
          .executeTakeFirst();
        const count = Number(row?.c ?? 0);
        if (count > 0) {
          const invite = process.env.INVITE_CODE?.trim() || "";
          if (!invite) {
            throw new APIError("FORBIDDEN", {
              message: "Registration is closed",
            });
          }
          const supplied =
            ctx.headers?.get("x-invite-code") ??
            (ctx.body && typeof ctx.body.inviteCode === "string" ? ctx.body.inviteCode : "");
          if (!inviteMatches(supplied, invite)) {
            throw new APIError("FORBIDDEN", {
              message: "Invalid invite code",
            });
          }
        }
      }
      if (ctx.path === "/sign-in/email" && ctx.body && typeof ctx.body.email === "string") {
        ctx.body.email = ctx.body.email.trim().toLowerCase();
      }
    }),
  },
});
