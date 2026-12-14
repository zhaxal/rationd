import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { checkSameOriginCsrf, generateApiKey, getAuthUser } from "@/lib/get-user";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { method } = req;

  if (!checkSameOriginCsrf(req, res)) return;
  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  switch (method) {
    case "GET":
      res.status(200).json({ apiKey: user.api_key });
      return;

    case "POST": {
      try {
        const nextKey = generateApiKey();
        await db
          .updateTable("user")
          .set({ api_key: nextKey, updatedAt: new Date().toISOString() })
          .where("id", "=", user.id)
          .execute();
        res.status(200).json({ apiKey: nextKey });
        return;
      } catch (error) {
        console.error("Error in apikey handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET", "POST"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
