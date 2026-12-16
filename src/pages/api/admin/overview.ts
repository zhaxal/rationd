import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { getSessionUser } from "@/lib/get-user";
import { getAdminEmails, isAdminEmail } from "@/lib/admin";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  try {
    // Session-only: a long-lived Bearer API key must not enumerate all users.
    const user = await getSessionUser(req, res);
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (!isAdminEmail(user.email)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const [usersCount, entriesCount, workoutsCount, productsCount, recentUsers] = await Promise.all([
      db.selectFrom("user").select(db.fn.countAll<number>().as("c")).executeTakeFirst(),
      db.selectFrom("food_entry").select(db.fn.countAll<number>().as("c")).executeTakeFirst(),
      db.selectFrom("workout").select(db.fn.countAll<number>().as("c")).executeTakeFirst(),
      db.selectFrom("product").select(db.fn.countAll<number>().as("c")).executeTakeFirst(),
      db
        .selectFrom("user")
        .select(["id", "email", "name", "createdAt", "timezone"])
        .orderBy("createdAt", "desc")
        .limit(50)
        .execute(),
    ]);

    res.status(200).json({
      admin: { email: user.email },
      stats: {
        users: Number(usersCount?.c ?? 0),
        foodEntries: Number(entriesCount?.c ?? 0),
        workouts: Number(workoutsCount?.c ?? 0),
        products: Number(productsCount?.c ?? 0),
      },
      users: recentUsers.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        createdAt: u.createdAt,
        timezone: u.timezone,
      })),
      // Whitelist is env-configured for now (not editable in UI).
      whitelist: getAdminEmails(),
    });
  } catch (error) {
    console.error("Error in admin overview:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
