import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { checkSameOriginCsrf, getAuthUser } from "@/lib/get-user";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "DELETE") {
    res.setHeader("Allow", ["DELETE"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  if (!checkSameOriginCsrf(req, res)) return;
  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const id = typeof req.query.id === "string" ? req.query.id : "";
  if (!id) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  try {
    const deleted = await db
      .deleteFrom("meal_template")
      .where("id", "=", id)
      .where("user_id", "=", user.id)
      .returning("id")
      .executeTakeFirst();

    if (!deleted) {
      res.status(404).json({ error: "Not found" });
      return;
    }

    res.status(200).json({ ok: true });
  } catch (error) {
    console.error("Error in templates DELETE handler:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
