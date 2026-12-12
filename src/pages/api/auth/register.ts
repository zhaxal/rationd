import type { NextApiRequest, NextApiResponse } from "next";
import { APIError } from "better-auth/api";
import { fromNodeHeaders } from "better-auth/node";
import { db } from "@/database";
import { auth } from "@/lib/auth";
import {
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

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { method } = req;

  switch (method) {
    case "GET": {
      const status = await getRegistrationStatus();
      res.status(200).json(status);
      return;
    }

    case "POST": {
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

        const regState = await getRegistrationStatus();
        if (!regState.open) {
          clientFailures.hit(ipKey);
          res.status(403).json({ error: "Registration is closed" });
          return;
        }
        if (regState.inviteRequired && !inviteCodeMatches(body.inviteCode)) {
          clientFailures.hit(ipKey);
          res.status(403).json({ error: "Invalid invite code" });
          return;
        }

        const existing = await db
          .selectFrom("user")
          .select("id")
          .where("email", "=", email)
          .executeTakeFirst();
        if (existing) {
          res.status(409).json({ error: "Email already in use" });
          return;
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

        forwardAuthCookies(authHeaders, res);
        res.status(201).json({
          token: response.token,
          user: {
            id: response.user.id,
            email: response.user.email,
            createdAt: response.user.createdAt,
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
