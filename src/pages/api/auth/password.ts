import type { NextApiRequest, NextApiResponse } from "next";
import { APIError } from "better-auth/api";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "@/lib/auth";
import {
  checkSameOriginCsrf,
  clientIp,
  extractBearer,
  forwardAuthCookies,
  getAuthUser,
  loginFailures,
} from "@/lib/get-user";

interface PasswordBody {
  currentPassword?: string;
  newPassword?: string;
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { method } = req;

  switch (method) {
    case "POST": {
      if (!checkSameOriginCsrf(req, res)) return;
      try {
        if (extractBearer(req)) {
          res.status(401).json({ error: "Cookie session required to change password" });
          return;
        }

        const user = await getAuthUser(req, res);
        if (!user) {
          res.status(401).json({ error: "Unauthorized" });
          return;
        }

        const failKey = `password:${clientIp(req)}:${user.id}`;
        const gate = loginFailures.check(failKey);
        if (!gate.allowed) {
          res.setHeader("Retry-After", String(gate.retryAfterSec));
          res.status(429).json({ error: "Too many failed attempts — try again later" });
          return;
        }

        const body = (req.body || {}) as PasswordBody;
        const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
        const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";

        if (!currentPassword || newPassword.length < 8 || newPassword.length > 200) {
          res.status(422).json({ error: "New password must be 8 to 200 characters" });
          return;
        }
        if (currentPassword === newPassword) {
          res.status(422).json({ error: "New password must be different from current password" });
          return;
        }

        try {
          const { headers: authHeaders } = await auth.api.changePassword({
            body: {
              currentPassword,
              newPassword,
              revokeOtherSessions: true,
            },
            headers: fromNodeHeaders(req.headers),
            returnHeaders: true,
          });
          loginFailures.reset(failKey);
          forwardAuthCookies(authHeaders, res);
          res.status(200).json({ ok: true });
          return;
        } catch (err) {
          if (err instanceof APIError) {
            const code = (err.body as { code?: string } | undefined)?.code || "";
            const msg = (err.message || "").toLowerCase();
            if (code === "INVALID_PASSWORD" || msg.includes("invalid password") || err.statusCode === 400 && msg.includes("password")) {
              const hit = loginFailures.hit(failKey);
              if (!hit.allowed) {
                res.setHeader("Retry-After", String(hit.retryAfterSec));
                res.status(429).json({ error: "Too many failed attempts — try again later" });
                return;
              }
              res.status(403).json({ error: "Current password is incorrect" });
              return;
            }
            if (err.statusCode === 401) {
              res.status(401).json({ error: "Cookie session required to change password" });
              return;
            }
            res.status(422).json({ error: err.message || "Could not change password" });
            return;
          }
          throw err;
        }
      } catch (error) {
        console.error("Error in password handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["POST"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
