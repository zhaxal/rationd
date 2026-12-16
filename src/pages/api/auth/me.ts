import type { NextApiRequest, NextApiResponse } from "next";
import { isAdminEmail } from "@/lib/admin";
import { getAuthUser } from "@/lib/get-user";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { method } = req;

  switch (method) {
    case "GET": {
      try {
        const user = await getAuthUser(req, res);
        if (!user) {
          res.status(401).json({ error: "Unauthorized" });
          return;
        }
        res.status(200).json({
          user: {
            id: user.id,
            email: user.email,
            timezone: user.timezone,
            weightUnit: user.weight_unit,
            isAdmin: isAdminEmail(user.email),
          },
        });
        return;
      } catch (error) {
        console.error("Error in auth/me handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
