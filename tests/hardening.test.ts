import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { db, isUniqueConstraintError } from "../src/database";
import { clearFoodDrafts, readFoodDraft, writeFoodDraft } from "../src/lib/food-draft";
import { lookupMuscleRegion } from "../src/lib/muscle-regions";
import { dayBoundsInTz, isValidCalendarDate, shiftCalendarDate, todayInTz } from "../src/lib/time";
import { parseMultiWorkoutMarkdown, parseWorkoutNote } from "../src/lib/workout-parser";
import loginHandler from "../src/pages/api/auth/login";
import passwordHandler from "../src/pages/api/auth/password";
import registerHandler from "../src/pages/api/auth/register";
import entryByIdHandler from "../src/pages/api/entries/[id]";
import entriesHandler from "../src/pages/api/entries/index";
import favoritesHandler from "../src/pages/api/favorites/index";
import productByIdHandler from "../src/pages/api/products/[id]";
import productsHandler from "../src/pages/api/products/index";
import templatesHandler from "../src/pages/api/templates/index";
import { createTestUser, invokeHandler } from "./helpers";

describe("security, dual-dialect & domain hardening", () => {
  let userId = "";
  let cookie = "";
  let apiKey = "";

  beforeEach(async () => {
    await db.deleteFrom("user").execute();
    delete process.env.INVITE_CODE;
    clearFoodDrafts();
    const u = await createTestUser("hardening@example.com", "password123");
    userId = u.id;
    cookie = u.cookie;
    apiKey = u.apiKey;
  });

  it("never exposes raw session token on login/register and restricts /api/auth/password to cookie sessions", async () => {
    const loginRes = await invokeHandler(loginHandler, {
      method: "POST",
      body: { email: "hardening@example.com", password: "password123" },
    });
    assert.equal(loginRes.statusCode, 200);
    assert.equal("token" in loginRes.json<Record<string, unknown>>(), false);

    process.env.INVITE_CODE = "inv-123";
    const regRes = await invokeHandler(registerHandler, {
      method: "POST",
      body: {
        email: "second@example.com",
        password: "password123",
        inviteCode: "inv-123",
      },
    });
    assert.equal(regRes.statusCode, 201);
    assert.equal("token" in regRes.json<Record<string, unknown>>(), false);

    // Bearer API key must not change account password
    const bearerPwRes = await invokeHandler(passwordHandler, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      body: { currentPassword: "password123", newPassword: "newpassword456" },
    });
    assert.equal(bearerPwRes.statusCode, 401);

    // Wrong current password returns 403
    const badPwRes = await invokeHandler(passwordHandler, {
      method: "POST",
      headers: { cookie },
      body: { currentPassword: "wrongpassword", newPassword: "newpassword456" },
    });
    assert.equal(badPwRes.statusCode, 403);
  });

  it("blocks cross-origin cookie mutations via CSRF origin check", async () => {
    const csrfRes = await invokeHandler(entriesHandler, {
      method: "POST",
      headers: {
        cookie,
        origin: "https://evil.example",
      },
      body: {
        name: "Injected Meal",
        calories: 500,
        mealType: "lunch",
      },
    });
    assert.equal(csrfRes.statusCode, 403);
  });

  it("detects both Postgres and SQLite unique constraint errors and nulls product_id on product delete", async () => {
    assert.equal(isUniqueConstraintError({ code: "23505" }), true);
    assert.equal(isUniqueConstraintError({ code: "SQLITE_CONSTRAINT_UNIQUE" }), true);
    assert.equal(isUniqueConstraintError({ code: "OTHER" }), false);

    const pRes = await invokeHandler(productsHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        name: "Whey Protein",
        basis: "100g",
        calories: 390,
        protein: 80,
      },
    });
    assert.equal(pRes.statusCode, 201);
    const productId = pRes.json<{ product: { id: string } }>().product.id;

    const eRes = await invokeHandler(entriesHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        name: "Whey Protein Shake",
        calories: 120,
        mealType: "snack",
        productId,
        quantity: 30,
        quantityUnit: "g",
      },
    });
    assert.equal(eRes.statusCode, 201);
    const entryId = eRes.json<{ entry: { id: string } }>().entry.id;

    const delProd = await invokeHandler(productByIdHandler, {
      method: "DELETE",
      headers: { cookie },
      query: { id: productId },
    });
    assert.equal(delProd.statusCode, 200);

    const entryRow = await db
      .selectFrom("food_entry")
      .select("product_id")
      .where("id", "=", entryId)
      .where("user_id", "=", userId)
      .executeTakeFirstOrThrow();
    assert.equal(entryRow.product_id, null);
  });

  it("rejects negative optional macros in favorites/templates and unpaired quantity on entry PATCH", async () => {
    const badFav = await invokeHandler(favoritesHandler, {
      method: "POST",
      headers: { cookie },
      body: { name: "Bad Fav", calories: 100, protein: -5 },
    });
    assert.equal(badFav.statusCode, 422);

    const badTpl = await invokeHandler(templatesHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        name: "Bad Template",
        items: [{ name: "Item", calories: 100, fat: -1, mealType: "snack" }],
      },
    });
    assert.equal(badTpl.statusCode, 422);

    const created = await invokeHandler(entriesHandler, {
      method: "POST",
      headers: { cookie },
      body: { name: "Unitless Snack", calories: 150, mealType: "snack" },
    });
    assert.equal(created.statusCode, 201);
    const entryId = created.json<{ entry: { id: string } }>().entry.id;

    const badPatch = await invokeHandler(entryByIdHandler, {
      method: "PATCH",
      headers: { cookie },
      query: { id: entryId },
      body: { quantity: 50 },
    });
    assert.equal(badPatch.statusCode, 422);
  });

  it("retains food drafts in memory when localStorage is unavailable and handles timezone fallbacks", () => {
    writeFoodDraft(userId, "2026-09-15", {
      q: "oats",
      name: "Rolled Oats",
      vals: {
        calories: "150",
        protein: "5",
        carbs: "27",
        fat: "3",
        fiber: "4",
        sugar: "1",
        sodium: "0",
      },
      reference: { kind: "portion" },
      amount: "40",
      unit: "g",
      multiple: "1",
      serving: null,
      productId: null,
      origin: null,
      showTrace: false,
      meal: "breakfast",
    });
    const readBack = readFoodDraft(userId, "2026-09-15");
    assert.ok(readBack);
    assert.equal(readBack.name, "Rolled Oats");

    assert.match(todayInTz("Invalid/Zone_Name"), /^\d{4}-\d{2}-\d{2}$/);
    const { start, end } = dayBoundsInTz("2026-09-15", "Invalid/Zone_Name");
    assert.equal(end.getTime() - start.getTime(), 86_400_000);
    assert.equal(isValidCalendarDate("2026-02-29"), false);
    assert.equal(isValidCalendarDate("2024-02-29"), true);
    assert.equal(shiftCalendarDate("9999-12-30", 5), "9999-12-31");
  });

  it("parses 3x8 @ weight sets, trailing colons, frontmatter multi-day notes, and added muscle regions", () => {
    const parsed = parseWorkoutNote(
      `# Pull Day

Barbell Row:
- 3x8 @ 80kg

Weighted Pullup:
- +15kg x 5, 5`,
      "kg",
    );
    assert.equal(parsed.exercises.length, 2);
    assert.equal(parsed.exercises[0].name, "Barbell Row");
    assert.equal(parsed.exercises[0].sets.length, 3);
    assert.equal(parsed.exercises[0].sets[0].weight, 80);
    assert.equal(parsed.exercises[0].sets[0].reps, 8);
    assert.equal(parsed.exercises[1].name, "Weighted Pullup");
    assert.equal(parsed.exercises[1].sets.length, 2);
    assert.equal(parsed.exercises[1].sets[0].isBodyweight, true);
    assert.equal(parsed.exercises[1].sets[0].weight, 15);

    const multi = parseMultiWorkoutMarkdown(
      `---
title: Gym Vault
tags: [lifting]
---

## 2026-09-08 · Push
Bench Press
- 80kg x 8

---

## 2026-09-10
Squat
- 100kg x 5`,
      "kg",
    );
    assert.equal(multi.length, 2);
    assert.equal(multi[0].date, "2026-09-08");
    assert.equal(multi[1].date, "2026-09-10");
    assert.equal(multi[1].parsed.exercises[0].name, "Squat");

    assert.equal(lookupMuscleRegion("Tricep Kickback"), "triceps");
    assert.equal(lookupMuscleRegion("Reverse Pec Deck Fly"), "shoulders");
    assert.equal(lookupMuscleRegion("Narrow Grip Bench"), "triceps");
  });
});
