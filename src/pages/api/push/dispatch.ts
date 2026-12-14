import type { NextApiRequest, NextApiResponse } from "next";
import { dispatchDueRestTimers, verifyPushDispatchSecret } from "@/lib/push-dispatch";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  const authStatus = verifyPushDispatchSecret(req.headers.authorization);
  if (authStatus === "unconfigured") {
    res.status(503).json({ error: "PUSH_DISPATCH_SECRET is not configured" });
    return;
  }
  if (authStatus === "unauthorized") {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    let userId: string | undefined;
    let timerId: string | undefined;
    if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
      const b = req.body as Record<string, unknown>;
      if (typeof b.userId === "string" && b.userId.trim()) userId = b.userId.trim();
      if (typeof b.timerId === "string" && b.timerId.trim()) timerId = b.timerId.trim();
    }

    const result = await dispatchDueRestTimers({ userId, timerId });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    console.error("Error in push/dispatch POST handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
