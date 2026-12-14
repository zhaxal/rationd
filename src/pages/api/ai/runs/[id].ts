import type { NextApiRequest, NextApiResponse } from "next";
import { cancelRun, getRun, RUN_ID_RE } from "@/lib/ai-runs";
import { checkSameOriginCsrf, getAuthUser } from "@/lib/get-user";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!checkSameOriginCsrf(req, res)) return;

  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const rawId = typeof req.query.id === "string" ? req.query.id.trim() : "";
  if (!rawId || !RUN_ID_RE.test(rawId)) {
    res.status(422).json({ error: "Invalid run id" });
    return;
  }

  if (req.method === "GET") {
    try {
      const run = await getRun(user.id, rawId);
      if (!run) {
        res.status(404).json({ error: "Run not found" });
        return;
      }
      res.status(200).json({ run });
      return;
    } catch (err) {
      console.error("Error in ai/runs/[id] GET handler:", err);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
  }

  if (req.method === "DELETE") {
    try {
      const found = await cancelRun(user.id, rawId);
      if (!found) {
        res.status(404).json({ error: "Run not found" });
        return;
      }
      res.status(200).json({ ok: true, status: "aborted" });
      return;
    } catch (err) {
      console.error("Error in ai/runs/[id] DELETE handler:", err);
      res.status(500).json({ error: "Internal Server Error" });
      return;
    }
  }

  res.setHeader("Allow", ["GET", "DELETE"]);
  res.status(405).end(`Method ${req.method} Not Allowed`);
}
