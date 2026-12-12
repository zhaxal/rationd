"use client";

import { useEffect, useState } from "react";
import {
  api,
  type ExerciseProgressItem,
  type ProgressStatus,
  type WorkoutMuscleProgress,
} from "@/lib/api-client";
import type { MuscleRegionId } from "@/lib/muscle-regions";
import { LineChart } from "./MiniChart";
import MuscleBodyDiagram, {
  formatDeltaLabel,
  statusColorToken,
  type ProgressMetric,
} from "./MuscleBodyDiagram";

interface WorkoutProgressCardProps {
  weightUnit: string;
  refreshTrigger?: number;
}

const PROGRESS_RANGES = [7, 30, 90] as const;
type ProgressRange = (typeof PROGRESS_RANGES)[number];

const shortDate = (iso: string) =>
  new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });

const round1 = (n: number) => Math.round(n * 10) / 10;

function pickDefaultRegion(
  progress: WorkoutMuscleProgress,
  metric: ProgressMetric,
): MuscleRegionId {
  const withDelta = progress.regions.find((r) =>
    metric === "strength"
      ? r.strengthDeltaPct !== null
      : r.volumeDeltaPct !== null,
  );
  if (withDelta) return withDelta.id;
  const trained = progress.regions.find(
    (r) => r.currentSets > 0 || r.previousSets > 0,
  );
  return trained ? trained.id : "chest";
}

function chartColorForStatus(status: ProgressStatus): string {
  if (status === "up") return "var(--ok)";
  if (status === "down") return "var(--over)";
  return "var(--accent)";
}

function ExerciseProgressRow({
  exercise,
  metric,
  weightUnit,
  periodDays,
}: {
  exercise: ExerciseProgressItem;
  metric: ProgressMetric;
  weightUnit: string;
  periodDays: number;
}) {
  const deltaPct =
    metric === "strength" ? exercise.strengthDeltaPct : exercise.volumeDeltaPct;
  const status =
    metric === "strength" ? exercise.strengthStatus : exercise.volumeStatus;
  const deltaText = formatDeltaLabel(deltaPct, status);
  const tone = statusColorToken(status);

  const series = exercise.history.map((pt) => {
    if (exercise.isBodyweightOnly) {
      return metric === "strength" ? pt.bestReps : pt.totalReps;
    }
    return metric === "strength" ? pt.top1RM : pt.volume;
  });
  const seriesUnit = exercise.isBodyweightOnly ? "reps" : weightUnit;

  return (
    <div
      className="rounded border p-2.5"
      style={{ background: "var(--panel-2)", borderColor: "var(--line)" }}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-semibold text-ink truncate">
          {exercise.name}
        </span>
        <span
          className="num text-xs font-bold shrink-0"
          style={{ color: tone }}
        >
          {deltaText}
        </span>
      </div>

      <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-2xs text-ink-dim">
        <span>
          {periodDays === 7 ? "This wk:" : `Last ${periodDays}d:`}{" "}
          <span className="num font-medium text-ink">
            {exercise.currentTopSet ?? "—"}
          </span>
        </span>
        <span>
          {periodDays === 7 ? "Last wk:" : `Prior ${periodDays}d:`}{" "}
          <span className="num text-ink-faint">
            {exercise.previousTopSet ?? "—"}
          </span>
        </span>
        {!exercise.isBodyweightOnly && (
          <span className="num text-ink-faint ml-auto">
            {metric === "strength" ? (
              <>
                1RM {exercise.current1RM ?? "—"}
                {exercise.previous1RM !== null
                  ? ` / ${exercise.previous1RM}${weightUnit}`
                  : exercise.current1RM !== null
                    ? weightUnit
                    : ""}
              </>
            ) : (
              <>
                {Math.round(exercise.currentVolume).toLocaleString()} vs{" "}
                {Math.round(exercise.previousVolume).toLocaleString()}{" "}
                {weightUnit}
              </>
            )}
          </span>
        )}
      </div>

      {exercise.history.length >= 2 ? (
        <div
          className="mt-2 border-t pt-2"
          style={{ borderColor: "var(--line-soft)" }}
        >
          <div className="h-[72px] w-full overflow-hidden">
            <LineChart
              data={series.map((value) => ({ value }))}
              ariaLabel={`${exercise.name} ${
                metric === "strength" ? "strength" : "volume"
              } progression`}
              height={72}
              color={chartColorForStatus(status)}
            />
          </div>
          <div className="mt-1 flex items-center justify-between text-2xs text-ink-faint">
            <span className="num whitespace-nowrap">
              {shortDate(exercise.history[0].date)}
            </span>
            <span className="num whitespace-nowrap">
              {shortDate(exercise.history[exercise.history.length - 1].date)}
            </span>
          </div>
          <div
            className="mt-1.5 grid grid-cols-3 gap-2 border-t pt-1.5 text-2xs"
            style={{ borderColor: "var(--line-soft)" }}
          >
            <div className="min-w-0">
              <span className="uppercase tracking-wider text-ink-faint">min </span>
              <span className="num font-medium text-ink-dim">
                {round1(Math.min(...series)).toLocaleString()}
              </span>
            </div>
            <div className="min-w-0 text-center">
              <span className="uppercase tracking-wider text-ink-faint">latest </span>
              <span className="num font-medium text-ink">
                {round1(series[series.length - 1]).toLocaleString()}
              </span>
            </div>
            <div className="min-w-0 text-right">
              <span className="uppercase tracking-wider text-ink-faint">best </span>
              <span className="num font-medium text-ink-dim">
                {round1(Math.max(...series)).toLocaleString()}{" "}
                <span className="text-ink-faint">{seriesUnit}</span>
              </span>
            </div>
          </div>
        </div>
      ) : (
        <p className="mt-1.5 text-2xs text-ink-faint">
          Log another session to plot the curve
        </p>
      )}
    </div>
  );
}

export default function WorkoutProgressCard({
  weightUnit,
  refreshTrigger = 0,
}: WorkoutProgressCardProps) {
  const [data, setData] = useState<WorkoutMuscleProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [range, setRange] = useState<ProgressRange>(7);
  const [metric, setMetric] = useState<ProgressMetric>("strength");
  const [userSelectedId, setUserSelectedId] = useState<MuscleRegionId | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    api
      .getWorkoutProgress(range)
      .then((res) => {
        if (!cancelled) {
          setError(null);
          if (res.progress) setData(res.progress);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : "Could not load muscle progress",
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [range, refreshTrigger, weightUnit, reloadSeq]);

  if (error && !data) {
    return (
      <section
        className="panel p-3 flex items-center justify-between text-xs text-ink-dim"
        role="alert"
      >
        <span>{error}</span>
        <button
          type="button"
          onClick={() => setReloadSeq((n) => n + 1)}
          className="btn btn-ghost text-2xs"
        >
          Retry
        </button>
      </section>
    );
  }

  if (!data) {
    return null;
  }

  const selectedId = userSelectedId ?? pickDefaultRegion(data, metric);
  const selectedRegion =
    data.regions.find((r) => r.id === selectedId) ?? data.regions[0];
  const counts =
    metric === "strength" ? data.totals.strength : data.totals.volume;
  const comparedCount = counts.up + counts.flat + counts.down;

  const selectedDelta =
    metric === "strength"
      ? selectedRegion.strengthDeltaPct
      : selectedRegion.volumeDeltaPct;
  const selectedStatus =
    metric === "strength"
      ? selectedRegion.strengthStatus
      : selectedRegion.volumeStatus;

  const isUpdatingRange = data.periodDays !== range;

  return (
    <section
      aria-label="Weekly muscle progress"
      className="motion-day-surface panel p-3 text-xs transition-opacity"
      style={{
        background: "var(--panel)",
        borderColor: "var(--line)",
        opacity: isUpdatingRange ? 0.72 : 1,
      }}
    >
      {/* Header + Range Selector */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">
            Muscle Progress
          </h3>
          <div className="num text-2xs text-ink-faint">
            {data.periodDays}d vs prior {data.periodDays}d
          </div>
        </div>

        <div
          className="inline-flex overflow-hidden rounded border shrink-0"
          style={{ borderColor: "var(--line)" }}
          role="group"
          aria-label="Progress range"
        >
          {PROGRESS_RANGES.map((r) => {
            const active = range === r;
            return (
              <button
                key={r}
                type="button"
                onClick={() => setRange(r)}
                aria-pressed={active}
                className="motion-segment border-r px-2.5 py-1 text-2xs font-semibold uppercase tracking-wider transition-colors last:border-r-0"
                style={{
                  borderColor: "var(--line)",
                  background: active ? "var(--ink)" : "transparent",
                  color: active ? "var(--panel)" : "var(--ink-dim)",
                }}
              >
                {r}d
              </button>
            );
          })}
        </div>
      </div>

      {/* Full-width Strength/Volume Toggle */}
      <div
        className="mt-2 flex w-full overflow-hidden rounded border"
        style={{ borderColor: "var(--line)" }}
        role="group"
        aria-label="Progress metric"
      >
        {(["strength", "volume"] as const).map((opt) => {
          const active = metric === opt;
          return (
            <button
              key={opt}
              type="button"
              onClick={() => setMetric(opt)}
              aria-pressed={active}
              className="motion-segment flex-1 border-r px-2.5 py-1 text-2xs font-semibold uppercase tracking-wider transition-colors last:border-r-0"
              style={{
                borderColor: "var(--line)",
                background: active ? "var(--ink)" : "transparent",
                color: active ? "var(--panel)" : "var(--ink-dim)",
              }}
            >
              {opt === "strength" ? "Strength" : "Volume"}
            </button>
          );
        })}
      </div>

      {/* Immediate Verdict Strip */}
      <div
        className="mt-2 rounded border px-2.5 py-1.5 text-2xs"
        style={{ background: "var(--panel-2)", borderColor: "var(--line-soft)" }}
      >
        {!data.hasAnyData ? (
          <span className="text-ink-faint">
            {data.periodDays === 7
              ? "Log workouts across two weeks to track muscle progress."
              : `Log workouts across two ${data.periodDays}-day windows to track muscle progress.`}
          </span>
        ) : comparedCount > 0 ? (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <span className="num font-semibold" style={{ color: "var(--ok)" }}>
              {counts.up} up
            </span>
            <span className="text-ink-faint">·</span>
            <span className="num text-ink-dim">{counts.flat} flat</span>
            <span className="text-ink-faint">·</span>
            <span
              className="num font-semibold"
              style={{
                color: counts.down > 0 ? "var(--over)" : "var(--ink-faint)",
              }}
            >
              {counts.down} down
            </span>
            {counts.baseline > 0 && (
              <>
                <span className="text-ink-faint">·</span>
                <span className="num" style={{ color: "var(--accent)" }}>
                  {counts.baseline} new
                </span>
              </>
            )}
          </div>
        ) : (
          <span className="text-ink-faint">
            {data.periodDays === 7
              ? "Building baseline — train these muscles again next week to see % change."
              : `Building baseline — log these muscles across the next ${data.periodDays}d to see % change.`}
          </span>
        )}
      </div>

      {/* Front & Back Body Schematic */}
      <div className="mt-3">
        <MuscleBodyDiagram
          regions={data.regions}
          metric={metric}
          selectedId={selectedId}
          onSelect={setUserSelectedId}
        />
      </div>

      {/* Inline Selected Muscle Breakdown & Progression Charts */}
      <div
        className="mt-3 border-t pt-3"
        style={{ borderColor: "var(--line)" }}
      >
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex items-baseline gap-2 min-w-0">
            <h4 className="text-xs font-bold uppercase tracking-wider text-ink">
              {selectedRegion.label}
            </h4>
            <span
              className="num text-xs font-bold"
              style={{ color: statusColorToken(selectedStatus) }}
            >
              {formatDeltaLabel(selectedDelta, selectedStatus)}
            </span>
          </div>
          <span className="num text-2xs text-ink-faint shrink-0">
            {selectedRegion.currentSets} sets · prev{" "}
            {selectedRegion.previousSets}
          </span>
        </div>

        {selectedRegion.exercises.length > 0 ? (
          <div className="mt-2 space-y-2">
            {selectedRegion.exercises.map((ex) => (
              <ExerciseProgressRow
                key={ex.exerciseId}
                exercise={ex}
                metric={metric}
                weightUnit={weightUnit}
                periodDays={data.periodDays}
              />
            ))}
          </div>
        ) : (
          <p className="mt-2 text-2xs text-ink-faint">
            No {selectedRegion.label} sets logged in the last{" "}
            {data.periodDays * 2} days.
          </p>
        )}
      </div>
    </section>
  );
}
