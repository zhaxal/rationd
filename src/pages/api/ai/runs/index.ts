import type { NextApiRequest, NextApiResponse } from "next";
import { listRecentRuns } from "@/lib/ai-runs";
import { getAuthUser } from "@/lib/get-user";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  try {
    const user = await getAuthUser(req, res);
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const runs = await listRecentRuns(user.id, 20);
    res.status(200).json({ runs });
    return;
  } catch (err) {
    console.error("Error in ai/runs GET handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
    return;
  }
}
