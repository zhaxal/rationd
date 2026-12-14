import type { NextApiRequest, NextApiResponse } from "next";
import { getAuthUser } from "@/lib/get-user";
import {
  ensureLocalBootRecovery,
  getDeliveryMode,
  getUserPushSubscriptionStatus,
} from "@/lib/push-dispatch";
import { getVapidConfig } from "@/lib/web-push";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    ensureLocalBootRecovery();
    const vapid = getVapidConfig();
    const subStatus = await getUserPushSubscriptionStatus(user.id);
    res.status(200).json({
      configured: vapid.configured,
      publicKey: vapid.publicKey,
      subscribed: subStatus.subscribed,
      subscriptionCount: subStatus.subscriptionCount,
      deliveryMode: getDeliveryMode(),
    });
  } catch (err) {
    console.error("Error in push/config GET handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
