import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { checkSameOriginCsrf, getAuthUser, type AuthUser } from "@/lib/get-user";
import { isValidTimeZone } from "@/lib/time";
import { isWeightUnit, parseStrictNumber } from "@/lib/units";

function serializeGoals(user: AuthUser) {
  return {
    dailyCalories: user.daily_calories,
    dailyProtein: user.daily_protein,
    dailyCarbs: user.daily_carbs,
    dailyFat: user.daily_fat,
    dailyFiber: user.daily_fiber,
    dailySugar: user.daily_sugar,
    dailySodium: user.daily_sodium,
    weightUnit: user.weight_unit,
    timezone: user.timezone,
    sex: user.sex,
    birthYear: user.birth_year,
    heightCm: user.height_cm,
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

  switch (method) {
    case "GET": {
      res.status(200).json({ goals: serializeGoals(user) });
      return;
    }

    case "PUT": {
      try {
        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          res.status(400).json({ error: "Invalid JSON body" });
          return;
        }
        const b = body as Record<string, unknown>;
        const update: Record<string, unknown> = {};

        const readGoal = (apiKey: string, dbKey: string, intOnly: boolean, max = 1_000_000) => {
          if (b[apiKey] === undefined) return true;
          if (b[apiKey] === null || b[apiKey] === "") {
            update[dbKey] = null;
            return true;
          }
          const n = parseStrictNumber(b[apiKey]);
          if (n === null || n < 0 || n > max || (intOnly && !Number.isInteger(n))) {
            res.status(422).json({ error: `Invalid ${apiKey}` });
            return false;
          }
          update[dbKey] = intOnly ? Math.round(n) : n;
          return true;
        };

        if (!readGoal("dailyCalories", "daily_calories", true, 100_000)) return;
        if (!readGoal("dailyProtein", "daily_protein", false)) return;
        if (!readGoal("dailyCarbs", "daily_carbs", false)) return;
        if (!readGoal("dailyFat", "daily_fat", false)) return;
        if (!readGoal("dailyFiber", "daily_fiber", false)) return;
        if (!readGoal("dailySugar", "daily_sugar", false)) return;
        if (!readGoal("dailySodium", "daily_sodium", false)) return;

        if (b.weightUnit !== undefined) {
          if (!isWeightUnit(b.weightUnit)) {
            res.status(422).json({ error: "weightUnit must be kg or lb" });
            return;
          }
          update.weight_unit = b.weightUnit;
        }

        if (b.timezone !== undefined) {
          if (typeof b.timezone !== "string" || !isValidTimeZone(b.timezone)) {
            res.status(422).json({ error: "Invalid IANA timezone" });
            return;
          }
          update.timezone = b.timezone;
        }

        if (b.sex !== undefined) {
          if (b.sex !== null && b.sex !== "male" && b.sex !== "female") {
            res.status(422).json({ error: "sex must be male, female, or null" });
            return;
          }
          update.sex = b.sex;
        }

        if (b.birthYear !== undefined) {
          if (b.birthYear === null) {
            update.birth_year = null;
          } else {
            const yr = parseStrictNumber(b.birthYear);
            if (yr === null || !Number.isInteger(yr) || yr < 1900 || yr > 2100) {
              res.status(422).json({ error: "birthYear must be an integer between 1900 and 2100" });
              return;
            }
            update.birth_year = yr;
          }
        }

        if (b.heightCm !== undefined) {
          if (b.heightCm === null) {
            update.height_cm = null;
          } else {
            const h = parseStrictNumber(b.heightCm);
            if (h === null || h < 50 || h > 300) {
              res.status(422).json({ error: "heightCm must be between 50 and 300" });
              return;
            }
            update.height_cm = h;
          }
        }

        if (Object.keys(update).length > 0) {
          update.updatedAt = new Date().toISOString();
          const updated = await db
            .updateTable("user")
            .set(update)
            .where("id", "=", user.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          res.status(200).json({ goals: serializeGoals(updated) });
          return;
        }

        res.status(200).json({ goals: serializeGoals(user) });
        return;
      } catch (error) {
        console.error("Error in goals handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET", "PUT"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
