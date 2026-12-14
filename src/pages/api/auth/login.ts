import type { NextApiRequest, NextApiResponse } from "next";
import { APIError } from "better-auth/api";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "@/lib/auth";
import { checkSameOriginCsrf, clientIp, forwardAuthCookies, loginFailures } from "@/lib/get-user";

interface LoginBody {
  email?: string;
  password?: string;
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
        const body = (req.body || {}) as LoginBody;
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";

        if (!email || !password) {
          res.status(422).json({ error: "Email and password are required" });
          return;
        }

        const ip = clientIp(req);
        const failKey = `login:${ip}:${email}`;
        const gate = loginFailures.check(failKey);
        if (!gate.allowed) {
          res.setHeader("Retry-After", String(gate.retryAfterSec));
          res.status(429).json({ error: "Too many failed attempts — try again later" });
          return;
        }

        try {
          const { response, headers: authHeaders } = await auth.api.signInEmail({
            body: { email, password },
            headers: fromNodeHeaders(req.headers),
            returnHeaders: true,
          });
          loginFailures.reset(failKey);
          forwardAuthCookies(authHeaders, res);
          res.status(200).json({
            user: {
              id: response.user.id,
              email: response.user.email,
              createdAt: response.user.createdAt,
            },
          });
          return;
        } catch (err) {
          if (err instanceof APIError) {
            const hit = loginFailures.hit(failKey);
            if (!hit.allowed) {
              res.setHeader("Retry-After", String(hit.retryAfterSec));
              res.status(429).json({ error: "Too many failed attempts — try again later" });
              return;
            }
            res.status(401).json({ error: "Invalid email or password" });
            return;
          }
          throw err;
        }
      } catch (error) {
        console.error("Error in login handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["POST"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
