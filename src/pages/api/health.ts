import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { resolveAuthSecret } from "@/lib/auth";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  res.setHeader("Cache-Control", "no-store");
  try {
    resolveAuthSecret();
    await db.selectFrom("user").select("id").limit(1).executeTakeFirst();
    res.status(200).json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
}
