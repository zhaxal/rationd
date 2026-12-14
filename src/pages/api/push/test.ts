import type { NextApiRequest, NextApiResponse } from "next";
import { checkSameOriginCsrf, getAuthUser, RateLimiter } from "@/lib/get-user";
import { sendTestPushToUser } from "@/lib/push-dispatch";
import { WebPushError } from "@/lib/web-push";

const testPushLimiter = new RateLimiter(5, 60 * 1000);

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  if (!checkSameOriginCsrf(req, res)) return;

  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const gate = testPushLimiter.hit(user.id);
  if (!gate.allowed) {
    res.setHeader("Retry-After", String(gate.retryAfterSec));
    res.status(429).json({ error: "Too many test alerts — please wait a moment" });
    return;
  }

  try {
    const result = await sendTestPushToUser(user.id);
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof WebPushError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("Error in push/test POST handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
