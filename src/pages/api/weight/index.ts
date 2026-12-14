import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { checkSameOriginCsrf, generateId, getAuthUser } from "@/lib/get-user";
import { dayBoundsInTz, isValidCalendarDate, todayInTz } from "@/lib/time";
import {
  BODY_WEIGHT_DECIMALS,
  fromKg,
  isWeightUnit,
  parseStrictNumber,
  toKg,
  type WeightUnit,
} from "@/lib/units";

function serializeWeightLog(
  w: { id: string; user_id: string; weight: number; unit: string; logged_at: string; created_at: string },
  displayUnit: WeightUnit,
) {
  return {
    id: w.id,
    userId: w.user_id,
    weight: fromKg(w.weight, displayUnit, BODY_WEIGHT_DECIMALS),
    weightKg: w.weight,
    unit: w.unit,
    enteredUnit: w.unit,
    loggedAt: w.logged_at,
    createdAt: w.created_at,
  };
}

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

  const display: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";

  switch (method) {
    case "GET": {
      try {
        const fromParam = typeof req.query.from === "string" ? req.query.from : null;
        const toParam = typeof req.query.to === "string" ? req.query.to : null;

        let startIso: string;
        let endIso: string;

        if (fromParam) {
          if (isValidCalendarDate(fromParam)) {
            startIso = dayBoundsInTz(fromParam, user.timezone).start.toISOString();
          } else if (!Number.isNaN(Date.parse(fromParam))) {
            startIso = new Date(fromParam).toISOString();
          } else {
            res.status(422).json({ error: "Invalid from date" });
            return;
          }
        } else {
          startIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        }

        if (toParam) {
          if (isValidCalendarDate(toParam)) {
            endIso = dayBoundsInTz(toParam, user.timezone).end.toISOString();
          } else if (!Number.isNaN(Date.parse(toParam))) {
            endIso = new Date(toParam).toISOString();
          } else {
            res.status(422).json({ error: "Invalid to date" });
            return;
          }
        } else {
          endIso = dayBoundsInTz(todayInTz(user.timezone), user.timezone).end.toISOString();
        }

        const rows = await db
          .selectFrom("weight_log")
          .selectAll()
          .where("user_id", "=", user.id)
          .where("logged_at", ">=", startIso)
          .where("logged_at", "<", endIso)
          .orderBy("logged_at", "asc")
          .execute();

        res.status(200).json({
          unit: display,
          logs: rows.map((r) => serializeWeightLog(r, display)),
        });
        return;
      } catch (err) {
        console.error("Error in weight GET handler:", err);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    case "POST": {
      try {
        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          res.status(400).json({ error: "Invalid JSON body" });
          return;
        }
        const b = body as Record<string, unknown>;

        let entered: WeightUnit = display;
        if (b.unit !== undefined) {
          if (!isWeightUnit(b.unit)) {
            res.status(422).json({ error: "unit must be kg or lb" });
            return;
          }
          entered = b.unit;
        }

        const weight = parseStrictNumber(b.weight);
        if (weight === null || weight <= 0) {
          res.status(422).json({ error: "weight must be > 0" });
          return;
        }
        const weightKg = toKg(weight, entered);
        if (weightKg <= 0 || weightKg > 1000) {
          res.status(422).json({ error: "weight must be > 0 and <= 1000 kg" });
          return;
        }

        let loggedAt = new Date().toISOString();
        if (b.loggedAt !== undefined) {
          if (typeof b.loggedAt !== "string" || Number.isNaN(Date.parse(b.loggedAt))) {
            res.status(422).json({ error: "Invalid loggedAt timestamp" });
            return;
          }
          loggedAt = new Date(b.loggedAt).toISOString();
        }

        const created = await db
          .insertInto("weight_log")
          .values({
            id: generateId(),
            user_id: user.id,
            weight: weightKg,
            unit: entered,
            logged_at: loggedAt,
            created_at: new Date().toISOString(),
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        res.status(201).json({
          log: serializeWeightLog(created, display),
          unit: display,
        });
        return;
      } catch (error) {
        console.error("Error in weight POST handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET", "POST"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
