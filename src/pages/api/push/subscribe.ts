import type { NextApiRequest, NextApiResponse } from "next";
import { checkSameOriginCsrf, getAuthUser } from "@/lib/get-user";
import { removePushSubscriptions, upsertPushSubscription } from "@/lib/push-dispatch";
import { validatePushSubscriptionInput, WebPushError } from "@/lib/web-push";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!checkSameOriginCsrf(req, res)) return;

  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  if (req.method === "POST") {
    try {
      const sub = validatePushSubscriptionInput(req.body);
      const userAgent =
        typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null;
      const id = await upsertPushSubscription(user.id, sub, userAgent);
      res.status(200).json({ ok: true, id });
      return;
    } catch (err) {
      if (err instanceof WebPushError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error("Error in push/subscribe POST handler:", err);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
  }

  if (req.method === "DELETE") {
    try {
      let endpoint: string | undefined;
      if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
        const rawEp = (req.body as { endpoint?: unknown }).endpoint;
        if (typeof rawEp === "string" && rawEp.trim()) {
          endpoint = rawEp.trim();
        }
      }
      const result = await removePushSubscriptions(user.id, endpoint);
      res.status(200).json({ ok: true, ...result });
      return;
    } catch (err) {
      console.error("Error in push/subscribe DELETE handler:", err);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
  }

  res.setHeader("Allow", ["POST", "DELETE"]);
  res.status(405).end(`Method ${req.method} Not Allowed`);
}
