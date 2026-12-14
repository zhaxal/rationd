import type { NextApiRequest, NextApiResponse } from "next";
import { APIError } from "better-auth/api";
import { fromNodeHeaders } from "better-auth/node";
import { db } from "@/database";
import { auth } from "@/lib/auth";
import {
  checkSameOriginCsrf,
  clientFailures,
  clientIp,
  forwardAuthCookies,
  getRegistrationStatus,
  inviteCodeMatches,
} from "@/lib/get-user";

interface RegisterBody {
  email?: string;
  password?: string;
  inviteCode?: string;
}

// Serialize concurrent sign-up attempts on this instance to close the first-user TOCTOU window.
let signupQueue: Promise<void> = Promise.resolve();

async function withSignupLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = signupQueue;
  let release!: () => void;
  signupQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { method } = req;

  switch (method) {
    case "GET": {
      try {
        const status = await getRegistrationStatus();
        res.status(200).json(status);
        return;
      } catch (error) {
        console.error("Error in register GET handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    case "POST": {
      if (!checkSameOriginCsrf(req, res)) return;
      try {
        const ipKey = `ip:${clientIp(req)}`;
        const gate = clientFailures.check(ipKey);
        if (!gate.allowed) {
          res.setHeader("Retry-After", String(gate.retryAfterSec));
          res.status(429).json({ error: "Too many failed attempts — try again later" });
          return;
        }

        const body = (req.body || {}) as RegisterBody;
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";

        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          res.status(422).json({ error: "Valid email is required" });
          return;
        }
        if (password.length < 8 || password.length > 200) {
          res.status(422).json({ error: "Password must be 8 to 200 characters" });
          return;
        }

        const result = await withSignupLock(async () => {
          const regState = await getRegistrationStatus();
          if (!regState.open) {
            clientFailures.hit(ipKey);
            return { kind: "error" as const, status: 403, error: "Registration is closed" };
          }
          if (regState.inviteRequired && !inviteCodeMatches(body.inviteCode)) {
            clientFailures.hit(ipKey);
            return { kind: "error" as const, status: 403, error: "Invalid invite code" };
          }

          const existing = await db
            .selectFrom("user")
            .select("id")
            .where("email", "=", email)
            .executeTakeFirst();
          if (existing) {
            return { kind: "error" as const, status: 409, error: "Email already in use" };
          }

          const headers = fromNodeHeaders(req.headers);
          if (typeof body.inviteCode === "string" && body.inviteCode) {
            headers.set("x-invite-code", body.inviteCode);
          }

          const { response, headers: authHeaders } = await auth.api.signUpEmail({
            body: {
              email,
              password,
              name: email.split("@")[0] || "user",
            },
            headers,
            returnHeaders: true,
          });

          // Double-check against cross-instance race on first-user registration.
          const totalRow = await db
            .selectFrom("user")
            .select(db.fn.countAll<number>().as("c"))
            .executeTakeFirst();
          const totalUsers = Number(totalRow?.c ?? 0);
          if (totalUsers > 1 && !inviteCodeMatches(body.inviteCode)) {
            const firstUser = await db
              .selectFrom("user")
              .select("id")
              .orderBy("createdAt", "asc")
              .executeTakeFirst();
            if (firstUser && firstUser.id !== response.user.id) {
              await db.deleteFrom("user").where("id", "=", response.user.id).execute();
              const expectedInvite = process.env.INVITE_CODE?.trim() || "";
              return {
                kind: "error" as const,
                status: 403,
                error: expectedInvite ? "Invalid invite code" : "Registration is closed",
              };
            }
          }

          return { kind: "ok" as const, response, authHeaders };
        });

        if (result.kind === "error") {
          res.status(result.status).json({ error: result.error });
          return;
        }

        forwardAuthCookies(result.authHeaders, res);
        res.status(201).json({
          user: {
            id: result.response.user.id,
            email: result.response.user.email,
            createdAt: result.response.user.createdAt,
          },
        });
        return;
      } catch (error) {
        if (error instanceof APIError) {
          const status = typeof error.statusCode === "number" ? error.statusCode : 400;
          if (status === 422 || status === 409) {
            res.status(status).json({ error: error.message });
            return;
          }
          if (status === 403) {
            clientFailures.hit(`ip:${clientIp(req)}`);
            res.status(403).json({ error: error.message });
            return;
          }
        }
        console.error("Error in register handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET", "POST"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
