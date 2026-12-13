import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/database";
import exercisesHandler from "../src/pages/api/exercises/index";
import exerciseHistoryHandler from "../src/pages/api/exercises/[id]/history";
import workoutsHandler from "../src/pages/api/workouts/index";
import workoutDatesHandler from "../src/pages/api/workouts/dates";
import workoutExportHandler from "../src/pages/api/workouts/export";
import workoutImportHandler from "../src/pages/api/workouts/import";
import workoutProgressHandler from "../src/pages/api/workouts/progress";
import workoutSummaryHandler from "../src/pages/api/workouts/summary";
import { createTestUser, invokeHandler } from "./helpers";

describe("workout & exercise API", () => {
  let cookie = "";

  beforeEach(async () => {
    await db.deleteFrom("user").execute();
    const u = await createTestUser();
    cookie = u.cookie;
  });

  it("logs, queries, summarizes, computes progress, imports, exports, and deletes workouts", async () => {
    const save1 = await invokeHandler(workoutsHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        date: "2026-09-01",
        title: "Push",
        rawNote: "# Push\n\nBench Press\n- 80kg x 8\n- 80kg x 8",
      },
    });
    assert.equal(save1.statusCode, 200);

    const save2 = await invokeHandler(workoutsHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        date: "2026-09-08",
        title: "Push",
        rawNote: "# Push\n\nBench Press\n- 85kg x 8\n- 85kg x 8",
      },
    });
    assert.equal(save2.statusCode, 200);

    const getRes = await invokeHandler(workoutsHandler, {
      method: "GET",
      query: { date: "2026-09-08" },
      headers: { cookie },
    });
    assert.equal(getRes.statusCode, 200);
    const body = getRes.json<{
      workout: { title: string; exercises: Array<{ exerciseId: string }> };
      exerciseStats: Record<string, { lastPerformance?: string }>;
    }>();
    assert.equal(body.workout.title, "Push");
    assert.ok(body.exerciseStats["bench press"]?.lastPerformance?.includes("80kg"));

    const datesRes = await invokeHandler(workoutDatesHandler, {
      method: "GET",
      headers: { cookie },
    });
    assert.equal(datesRes.json<{ sessions: unknown[] }>().sessions.length, 2);

    const exRes = await invokeHandler(exercisesHandler, {
      method: "GET",
      query: { q: "bench" },
      headers: { cookie },
    });
    const benchId = exRes.json<{ exercises: Array<{ id: string; isCustom: boolean }> }>().exercises.find(
      (e) => e.isCustom,
    )!.id;

    const histRes = await invokeHandler(exerciseHistoryHandler, {
      method: "GET",
      query: { id: benchId },
      headers: { cookie },
    });
    assert.equal(histRes.statusCode, 200);
    assert.equal(histRes.json<{ lifetime: { bestWeight: number } }>().lifetime.bestWeight, 85);

    const progRes = await invokeHandler(workoutProgressHandler, {
      method: "GET",
      query: { days: "7", date: "2026-09-10" },
      headers: { cookie },
    });
    assert.equal(progRes.statusCode, 200);
    const chest = progRes.json<{
      progress: { regions: Array<{ id: string; strengthStatus: string }> };
    }>().progress.regions.find((r) => r.id === "chest");
    assert.equal(chest?.strengthStatus, "up");

    const sumRes = await invokeHandler(workoutSummaryHandler, {
      method: "GET",
      query: { days: "30" },
      headers: { cookie },
    });
    assert.equal(sumRes.statusCode, 200);

    const importDry = await invokeHandler(workoutImportHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        markdown: "## 2026-09-11 Pull\nBarbell Row\n- 70kg x 8",
        dryRun: true,
      },
    });
    assert.equal(importDry.statusCode, 200);
    assert.equal(importDry.json<{ totalWorkouts: number }>().totalWorkouts, 1);

    const expRes = await invokeHandler(workoutExportHandler, {
      method: "GET",
      query: { format: "markdown" },
      headers: { cookie },
    });
    assert.equal(expRes.statusCode, 200);
    assert.ok(expRes.body.includes("Workout Vault Export"));

    const delRes = await invokeHandler(workoutsHandler, {
      method: "DELETE",
      query: { date: "2026-09-01" },
      headers: { cookie },
    });
    assert.equal(delRes.statusCode, 200);
  });

  it("caps exercises/sets per workout and escapes LIKE wildcards in exercise search", async () => {
    const tooManyExercises = Array.from({ length: 51 }, (_, i) => `Exercise ${i + 1}\n- 10kg x 5`).join("\n\n");
    const exCapRes = await invokeHandler(workoutsHandler, {
      method: "POST",
      headers: { cookie },
      body: { date: "2026-09-02", rawNote: tooManyExercises },
    });
    assert.equal(exCapRes.statusCode, 422);

    const tooManySets = `Bench Press\n${Array.from({ length: 51 }, () => "- 60kg x 5").join("\n")}`;
    const setCapRes = await invokeHandler(workoutsHandler, {
      method: "POST",
      headers: { cookie },
      body: { date: "2026-09-02", rawNote: tooManySets },
    });
    assert.equal(setCapRes.statusCode, 422);

    const save = await invokeHandler(workoutsHandler, {
      method: "POST",
      headers: { cookie },
      body: {
        date: "2026-09-03",
        rawNote: "Bench Press\n- 80kg x 8\n\n100% Effort Squat\n- 100kg x 5",
      },
    });
    assert.equal(save.statusCode, 200);

    const searchPct = await invokeHandler(exercisesHandler, {
      method: "GET",
      query: { q: "%" },
      headers: { cookie },
    });
    assert.equal(searchPct.statusCode, 200);
    const customNames = searchPct
      .json<{ exercises: Array<{ name: string; isCustom: boolean }> }>()
      .exercises.filter((e) => e.isCustom)
      .map((e) => e.name);
    assert.deepEqual(customNames, ["100% Effort Squat"]);
  });
});
