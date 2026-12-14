import type { NextApiRequest, NextApiResponse } from "next";
import { checkSameOriginCsrf, getAuthUser } from "@/lib/get-user";
import { resolvePublicOrigin } from "@/lib/openapi";
import { cancelRestTimerPush, scheduleRestTimerPush } from "@/lib/push-dispatch";
import { parseStrictNumber } from "@/lib/units";

const TIMER_ID_RE = /^[a-zA-Z0-9_-]{6,64}$/;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!checkSameOriginCsrf(req, res)) return;

  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  if (req.method === "POST") {
    try {
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({ error: "Invalid JSON body" });
        return;
      }
      const b = body as Record<string, unknown>;

      const timerId = typeof b.timerId === "string" ? b.timerId.trim() : "";
      if (!TIMER_ID_RE.test(timerId)) {
        res.status(422).json({ error: "Invalid timerId" });
        return;
      }

      const fireAtMs = typeof b.fireAt === "string" ? Date.parse(b.fireAt) : NaN;
      const nowMs = Date.now();
      if (!Number.isFinite(fireAtMs) || fireAtMs < nowMs + 1_000 || fireAtMs > nowMs + 2 * 3600_000) {
        res.status(422).json({ error: "fireAt must be between 1 second and 2 hours in the future" });
        return;
      }

      const totalSeconds = parseStrictNumber(b.totalSeconds);
      if (
        totalSeconds === null ||
        !Number.isInteger(totalSeconds) ||
        totalSeconds < 5 ||
        totalSeconds > 7200
      ) {
        res.status(422).json({ error: "totalSeconds must be an integer between 5 and 7200" });
        return;
      }

      const fireAt = new Date(fireAtMs);
      const publicOrigin = resolvePublicOrigin(req);
      const result = await scheduleRestTimerPush(user.id, {
        timerId,
        fireAt,
        totalSeconds,
        publicOrigin,
      });

      res.status(200).json({
        ok: true,
        scheduled: result.scheduled,
        deliveryMode: result.deliveryMode,
        timerId,
        fireAt: fireAt.toISOString(),
      });
      return;
    } catch (err) {
      console.error("Error in push/timer POST handler:", err);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
  }

  if (req.method === "DELETE") {
    try {
      await cancelRestTimerPush(user.id);
      res.status(200).json({ ok: true });
      return;
    } catch (err) {
      console.error("Error in push/timer DELETE handler:", err);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
  }

  res.setHeader("Allow", ["POST", "DELETE"]);
  res.status(405).end(`Method ${req.method} Not Allowed`);
}
