import bcrypt from "bcryptjs";
import { db, dbType } from "../src/database";
import { generateApiKey, generateId } from "../src/lib/get-user";

async function seed() {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_PROD_SEED !== "1") {
    console.error("Refusing to seed in production without ALLOW_PROD_SEED=1");
    process.exit(1);
  }

  const email = "demo@example.com";
  const now = new Date().toISOString();
  const hash = await bcrypt.hash("password123", 10);

  let user = await db
    .selectFrom("user")
    .selectAll()
    .where("email", "=", email)
    .executeTakeFirst();

  if (!user) {
    const userId = generateId();
    user = await db
      .insertInto("user")
      .values({
        id: userId,
        name: "demo",
        email,
        emailVerified: dbType === "postgres" ? false : 0,
        createdAt: now,
        updatedAt: now,
        api_key: generateApiKey(),
        daily_calories: 2200,
        daily_protein: 150,
        daily_carbs: 230,
        daily_fat: 70,
        weight_unit: "kg",
        timezone: "UTC",
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await db
      .insertInto("account")
      .values({
        id: generateId(),
        accountId: userId,
        providerId: "credential",
        userId,
        password: hash,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
  }

  await db.deleteFrom("food_entry").where("user_id", "=", user.id).execute();

  const today = new Date();
  const sampleEntries = [
    {
      name: "Oatmeal with berries",
      calories: 340,
      protein: 12,
      carbs: 58,
      fat: 6,
      fiber: 8,
      sugar: 11,
      sodium: 120,
      meal_type: "breakfast",
    },
    {
      name: "Chicken breast & rice",
      calories: 560,
      protein: 48,
      carbs: 62,
      fat: 11,
      fiber: 3,
      sugar: 1,
      sodium: 410,
      meal_type: "lunch",
    },
    {
      name: "Greek yoghurt 2%",
      calories: 160,
      protein: 18,
      carbs: 8,
      fat: 4,
      fiber: 0,
      sugar: 7,
      sodium: 75,
      meal_type: "snack",
    },
  ];

  await db
    .insertInto("food_entry")
    .values(
      sampleEntries.map((e, i) => ({
        id: generateId(),
        user_id: user.id,
        ...e,
        source: "ui",
        consumed_at: new Date(today.getTime() - i * 3600_000).toISOString(),
        created_at: now,
      })),
    )
    .execute();

  console.log(`Seeded ${email} (password: password123)`);
}

seed()
  .then(() => db.destroy())
  .catch(async (err) => {
    console.error(err);
    await db.destroy();
    process.exit(1);
  });
