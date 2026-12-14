import { fromKg, toKg, type WeightUnit } from "./units";
import { isValidCalendarDate } from "./time";

export interface ParsedSet {
  setNumber: number;
  weight: number;
  unit: WeightUnit;
  reps: number;
  isWarmup: boolean;
  isBodyweight: boolean;
  rpe?: number;
  notes?: string;
}

export interface ParsedExercise {
  name: string;
  normalized: string;
  notes?: string;
  sets: ParsedSet[];
}

export interface ParsedWorkout {
  title: string;
  notes?: string;
  exercises: ParsedExercise[];
  rawNote: string;
}

export function normalizeExerciseName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^#+\s*/, "")
    .replace(/^[-*•]\s*/, "")
    .replace(/:+$/, "")
    .replace(/\s+/g, " ");
}

export function calculate1RM(weight: number, reps: number): number {
  if (reps <= 0 || weight <= 0) return 0;
  if (reps === 1) return Math.round(weight * 10) / 10;
  if (reps > 15) return Math.round(weight * 1.5 * 10) / 10;
  return Math.round(weight * (1 + reps / 30) * 10) / 10;
}

const REPS_ONLY_PATTERN = /^[-*•\s]*(\d+)\s*(?:reps?|r)\b/i;
const SETS_BY_REPS_AT_WEIGHT =
  /^(\d+)\s*[xX*×]\s*(\d+)\s*(?:reps?\s*)?@\s*([+-]?\d+(?:\.\d+)?)\s*(kgs?|lbs?)?(.*)$/i;

interface ExtractedSetItem {
  weight: number;
  unit: WeightUnit;
  reps: number;
  isWarmup: boolean;
  isBodyweight: boolean;
  rpe?: number;
  notes?: string;
}

function tryParseSet(
  line: string,
  defaultUnit: WeightUnit,
  currentWeight?: { weight: number; unit: WeightUnit; isBodyweight: boolean },
): ExtractedSetItem | null {
  const clean = line.replace(/^(?:[-*•]|\d+[.)])\s+/, "").trim();
  if (!clean) return null;

  const isWarmup =
    /\(w\)/i.test(clean) ||
    /(?:^|[\s(])(?:warm-?up|wu|w)(?=[\s)]|$)(?!\s*\/)/i.test(clean);
  const rpeMatch = clean.match(/(?:@|rpe\s*:?)\s*(\d+(?:\.\d+)?)/i);
  const rpe = rpeMatch ? parseFloat(rpeMatch[1]) : undefined;

  const repsOnly = clean.match(REPS_ONLY_PATTERN);
  if (repsOnly) {
    const reps = parseInt(repsOnly[1], 10);
    if (reps > 0 && reps <= 200) {
      return {
        weight: currentWeight ? currentWeight.weight : 0,
        unit: currentWeight ? currentWeight.unit : defaultUnit,
        reps,
        isWarmup,
        isBodyweight: currentWeight ? currentWeight.isBodyweight : true,
        rpe: rpe && rpe >= 1 && rpe <= 10 ? rpe : undefined,
      };
    }
  }

  const match = clean.match(
    /(?:^|\s)(?:(?:(body\s*weight|bw|bodyweight)(?:\s*\+\s*)?)?(?:([+-])\s*)?(\d+(?:\.\d+)?)\s*(kgs?|lbs?)?|(body\s*weight|bw|bodyweight))\s*[xX*×]\s*(\d+)(?:\s*reps?)?(?=\s|$|[.,(@])/i,
  );

  if (match) {
    const preBw = match[1];
    const sign = match[2];
    const weightValStr = match[3];
    const unitStr = match[4]?.toLowerCase();
    const postBw = match[5];
    const repsStr = match[6];

    if (repsStr) {
      const reps = parseInt(repsStr, 10);
      if (reps > 0 && reps <= 200) {
        const hasBw = Boolean(preBw || postBw || sign === "+" || sign === "-");
        let isBodyweight = hasBw || (!weightValStr && Boolean(currentWeight?.isBodyweight));
        let unit: WeightUnit = unitStr?.startsWith("lb")
          ? "lb"
          : unitStr?.startsWith("kg")
            ? "kg"
            : defaultUnit;
        let weight = 0;

        if (weightValStr) {
          weight = parseFloat(weightValStr);
          if (sign === "-") weight = -weight;
          if (toKg(Math.abs(weight), unit) > 600) return null;
        } else if (currentWeight && !preBw && !postBw) {
          weight = currentWeight.weight;
          unit = currentWeight.unit;
          isBodyweight = currentWeight.isBodyweight;
        }

        return {
          weight,
          unit,
          reps,
          isWarmup,
          isBodyweight,
          rpe: rpe && rpe >= 1 && rpe <= 10 ? rpe : undefined,
        };
      }
    }
  }

  if (currentWeight) {
    const bareClean = clean
      .replace(/(?:@|rpe\s*:?)\s*\d+(?:\.\d+)?/gi, "")
      .replace(/\((?:w|warm-?up|assisted)\)/gi, "")
      .replace(/(?:^|\s)(?:warm-?up|wu|w)(?=\s|$)(?!\s*\/)/gi, "")
      .trim();
    const bareReps = bareClean.match(/^(\d+)(?:\s*reps?)?$/i);
    if (bareReps) {
      const reps = parseInt(bareReps[1], 10);
      if (reps > 0 && reps <= 200) {
        return {
          weight: currentWeight.weight,
          unit: currentWeight.unit,
          reps,
          isWarmup,
          isBodyweight: currentWeight.isBodyweight,
          rpe: rpe && rpe >= 1 && rpe <= 10 ? rpe : undefined,
        };
      }
    }
  }

  return null;
}

function tryParseMultiSet(
  line: string,
  defaultUnit: WeightUnit,
): ExtractedSetItem[] | null {
  const clean = line.replace(/^(?:[-*•]|\d+[.)])\s+/, "").trim();
  const m = clean.match(SETS_BY_REPS_AT_WEIGHT);
  if (!m) return null;

  const setsCount = parseInt(m[1], 10);
  const reps = parseInt(m[2], 10);
  const weight = parseFloat(m[3]);
  const unitStr = m[4]?.toLowerCase();
  const rest = m[5] ?? "";
  if (setsCount < 1 || setsCount > 20 || reps <= 0 || reps > 200 || !Number.isFinite(weight)) {
    return null;
  }
  const unit: WeightUnit = unitStr?.startsWith("lb")
    ? "lb"
    : unitStr?.startsWith("kg")
      ? "kg"
      : defaultUnit;
  if (toKg(Math.abs(weight), unit) > 600) return null;

  const isWarmup =
    /\(w\)/i.test(rest) ||
    /(?:^|[\s(])(?:warm-?up|wu|w)(?=[\s)]|$)(?!\s*\/)/i.test(rest);
  const rpeMatch = rest.match(/(?:@|rpe\s*:?)\s*(\d+(?:\.\d+)?)/i);
  const rpeVal = rpeMatch ? parseFloat(rpeMatch[1]) : undefined;
  const rpe = rpeVal && rpeVal >= 1 && rpeVal <= 10 ? rpeVal : undefined;

  return Array.from({ length: setsCount }, () => ({
    weight,
    unit,
    reps,
    isWarmup,
    isBodyweight: false,
    rpe,
  }));
}

function tryParseCommaSets(
  segment: string,
  defaultUnit: WeightUnit,
): ExtractedSetItem[] | null {
  const multi = tryParseMultiSet(segment, defaultUnit);
  if (multi) return multi;

  const parts = segment.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  const results: ExtractedSetItem[] = [];
  let lastWeightInfo: { weight: number; unit: WeightUnit; isBodyweight: boolean } | undefined;

  for (const part of parts) {
    const partMulti = tryParseMultiSet(part, defaultUnit);
    if (partMulti) {
      const last = partMulti[partMulti.length - 1];
      lastWeightInfo = { weight: last.weight, unit: last.unit, isBodyweight: last.isBodyweight };
      results.push(...partMulti);
      continue;
    }
    const item = tryParseSet(part, defaultUnit, lastWeightInfo);
    if (!item) return null;
    lastWeightInfo = { weight: item.weight, unit: item.unit, isBodyweight: item.isBodyweight };
    results.push(item);
  }

  return results.length > 0 ? results : null;
}

const NOTES_HEADING = /^#{0,4}\s*notes\s*:?\s*$/i;

export function isNotesHeading(line: string): boolean {
  return NOTES_HEADING.test(line.trim());
}

export function isSetLine(line: string, defaultUnit: WeightUnit = "kg"): boolean {
  const clean = line.replace(/^(?:[-*•]|\d+[.)])\s+/, "").trim();
  if (!clean) return false;
  if (tryParseMultiSet(clean, defaultUnit)) return true;
  const commaSets = tryParseCommaSets(clean, defaultUnit);
  if (commaSets && commaSets.length > 0) return true;
  return tryParseSet(clean, defaultUnit) !== null;
}

function addComment(
  text: string,
  currentExercise: ParsedExercise | null,
  generalNotes: string[],
): void {
  if (!text) return;
  if (currentExercise) {
    currentExercise.notes = currentExercise.notes ? `${currentExercise.notes}\n${text}` : text;
  } else {
    generalNotes.push(text);
  }
}

export function parseWorkoutNote(
  rawNote: string,
  defaultUnit: WeightUnit = "kg",
): ParsedWorkout {
  const lines = rawNote.split("\n");
  let title = "Workout";
  let titleFound = false;

  const exercises: ParsedExercise[] = [];
  let currentExercise: ParsedExercise | null = null;
  const generalNotes: string[] = [];
  let inNotesSection = false;

  for (let i = 0; i < lines.length; i++) {
    const rawTrimmed = lines[i].trim();
    if (!rawTrimmed) continue;

    if (inNotesSection) {
      generalNotes.push(rawTrimmed);
      continue;
    }
    if (NOTES_HEADING.test(rawTrimmed)) {
      inNotesSection = true;
      continue;
    }

    let trailingComment: string | undefined;
    let trimmed = rawTrimmed;
    const commentIdx = trimmed.indexOf("//");
    if (commentIdx !== -1) {
      trailingComment = trimmed.slice(commentIdx + 2).trim() || undefined;
      trimmed = trimmed.slice(0, commentIdx).trim();
    }
    if (!trimmed) {
      addComment(trailingComment ?? "", currentExercise, generalNotes);
      continue;
    }

    if (!titleFound) {
      const h1Match = trimmed.match(/^#\s+(.+)$/);
      const titlePropMatch = trimmed.match(/^(?:workout|title)\s*:\s*(.+)$/i);
      if (h1Match) {
        title = h1Match[1].trim();
        titleFound = true;
        continue;
      }
      if (titlePropMatch) {
        title = titlePropMatch[1].trim();
        titleFound = true;
        continue;
      }
    }

    const colonIndex = trimmed.indexOf(":");
    if (colonIndex > 0 && !trimmed.startsWith("-") && !trimmed.startsWith("*")) {
      const candidateName = trimmed.slice(0, colonIndex).replace(/^#+\s*/, "").trim();
      const rest = trimmed.slice(colonIndex + 1).trim();

      const commaSets = tryParseCommaSets(rest, defaultUnit);
      if (commaSets && commaSets.length > 0) {
        const norm = normalizeExerciseName(candidateName);
        const ex: ParsedExercise = {
          name: candidateName,
          normalized: norm,
          sets: commaSets.map((s, idx) => ({ ...s, setNumber: idx + 1 })),
        };
        if (trailingComment) {
          ex.sets[ex.sets.length - 1].notes = trailingComment;
        }
        exercises.push(ex);
        currentExercise = ex;
        continue;
      }
    }

    if (currentExercise) {
      const cleanLine = trimmed.replace(/^(?:[-*•]|\d+[.)])\s+/, "").trim();
      const commaSets = tryParseCommaSets(cleanLine, defaultUnit);
      if (commaSets && commaSets.length > 0) {
        for (const s of commaSets) {
          currentExercise.sets.push({
            ...s,
            setNumber: currentExercise.sets.length + 1,
          });
        }
        if (trailingComment) {
          currentExercise.sets[currentExercise.sets.length - 1].notes = trailingComment;
        }
        continue;
      }

      const singleSet = tryParseSet(trimmed, defaultUnit);
      if (singleSet) {
        currentExercise.sets.push({
          ...singleSet,
          setNumber: currentExercise.sets.length + 1,
          notes: trailingComment,
        });
        continue;
      }
    }

    if (currentExercise && /^(?:[-*•]|\d+[.)])\s+/.test(trimmed)) {
      const noteContent = trimmed.replace(/^(?:[-*•]|\d+[.)])\s+/, "").trim();
      addComment([noteContent, trailingComment].filter(Boolean).join(" "), currentExercise, generalNotes);
      continue;
    }

    const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
    const exerciseNameCandidate = headingMatch ? headingMatch[1].trim() : trimmed;

    const orphanedCommaSets = tryParseCommaSets(exerciseNameCandidate, defaultUnit);
    const orphanedSet = orphanedCommaSets ? null : tryParseSet(exerciseNameCandidate, defaultUnit);
    if (orphanedCommaSets || orphanedSet) {
      if (!currentExercise) {
        currentExercise = { name: "Exercise", normalized: "exercise", sets: [] };
        exercises.push(currentExercise);
      }
      const itemsToAdd = orphanedCommaSets ?? [orphanedSet!];
      for (let idx = 0; idx < itemsToAdd.length; idx++) {
        currentExercise.sets.push({
          ...itemsToAdd[idx],
          setNumber: currentExercise.sets.length + 1,
          notes: idx === itemsToAdd.length - 1 ? trailingComment : undefined,
        });
      }
      continue;
    }

    const norm = normalizeExerciseName(exerciseNameCandidate);
    const cleanExerciseName = exerciseNameCandidate.replace(/:+$/, "").trim() || exerciseNameCandidate;
    currentExercise = {
      name: cleanExerciseName,
      normalized: norm,
      notes: trailingComment,
      sets: [],
    };
    exercises.push(currentExercise);
  }

  return {
    title: title || "Workout",
    notes: generalNotes.length > 0 ? generalNotes.join("\n") : undefined,
    exercises: exercises.filter((e) => e.sets.length > 0 || e.notes),
    rawNote,
  };
}

export function formatWorkoutNote(workout: {
  title?: string;
  notes?: string;
  exercises: {
    name: string;
    notes?: string;
    sets: {
      weight: number;
      unit?: string;
      reps: number;
      isWarmup?: boolean;
      isBodyweight?: boolean;
      rpe?: number;
      notes?: string;
    }[];
  }[];
}): string {
  const parts: string[] = [];
  if (workout.title) {
    parts.push(`# ${workout.title}\n`);
  }

  for (const ex of workout.exercises) {
    parts.push(ex.name);
    if (ex.notes) {
      for (const line of ex.notes.split("\n")) {
        parts.push(`// ${line}`);
      }
    }
    for (const s of ex.sets) {
      let setStr = "";
      if (s.isBodyweight) {
        if (s.weight > 0) setStr = `+${s.weight}${s.unit || "kg"} x ${s.reps}`;
        else if (s.weight < 0) setStr = `${s.weight}${s.unit || "kg"} x ${s.reps}`;
        else setStr = `BW x ${s.reps}`;
      } else {
        setStr = `${s.weight}${s.unit || "kg"} x ${s.reps}`;
      }

      if (s.isWarmup) setStr += " (warmup)";
      if (s.rpe) setStr += ` @${s.rpe}`;
      if (s.notes) setStr += ` // ${s.notes}`;
      parts.push(`- ${setStr}`);
    }
    parts.push("");
  }

  if (workout.notes) {
    parts.push(`\n## Notes\n${workout.notes}`);
  }

  return parts.join("\n").trim();
}

export interface MultiWorkoutItem {
  date: string;
  title: string;
  rawNote: string;
  parsed: ParsedWorkout;
}

export function parseMultiWorkoutMarkdown(
  text: string,
  defaultUnit: "kg" | "lb" = "kg",
  defaultDate?: string,
): MultiWorkoutItem[] {
  const lines = text.split(/\r?\n/);
  const sections: { date: string; title: string; lines: string[] }[] = [];

  let currentSection: { date: string; title: string; lines: string[] } | null = null;
  const isoDateRegex = /\b(20\d{2})[-/.](0[1-9]|1[0-2])[-/.](0[1-9]|[12]\d|3[01])\b/;
  const standaloneDateRegex =
    /^(?:date\s*:\s*)?(20\d{2})[-/.](0[1-9]|1[0-2])[-/.](0[1-9]|[12]\d|3[01])$/i;

  let startIdx = 0;
  // Skip YAML frontmatter block if the document opens with `---`.
  if (lines[0]?.trim() === "---") {
    const closeIdx = lines.findIndex((l, idx) => idx > 0 && l.trim() === "---");
    if (closeIdx !== -1) {
      const fmLines = lines.slice(1, closeIdx);
      for (const fl of fmLines) {
        const fmDate = fl.trim().match(/^date\s*:\s*['"]?(20\d{2})[-/.](0[1-9]|1[0-2])[-/.](0[1-9]|[12]\d|3[01])['"]?$/i);
        if (fmDate) {
          const normalized = `${fmDate[1]}-${fmDate[2]}-${fmDate[3]}`;
          if (isValidCalendarDate(normalized)) {
            const titleLine = fmLines.find((t) => /^title\s*:/i.test(t.trim()));
            const fmTitle = titleLine
              ? titleLine.trim().replace(/^title\s*:\s*['"]?/i, "").replace(/['"]$/, "").trim()
              : "Workout";
            currentSection = { date: normalized, title: fmTitle || "Workout", lines: [] };
            sections.push(currentSection);
            break;
          }
        }
      }
      startIdx = closeIdx + 1;
    }
  }

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    const isHeading = /^#{1,4}\s+/.test(trimmed);
    const dateMatch = trimmed.match(isoDateRegex);

    if (dateMatch && (isHeading || trimmed.startsWith("date:") || trimmed.startsWith("---"))) {
      const normalizedDate = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
      if (isValidCalendarDate(normalizedDate)) {
        let title = trimmed
          .replace(/^#{1,4}\s+/, "")
          .replace(isoDateRegex, "")
          .replace(/^[-:—·\s]+/, "")
          .replace(/[-:—·\s]+$/, "")
          .trim();

        if (!title || title.toLowerCase() === "workout") {
          title = "Workout";
        }

        currentSection = { date: normalizedDate, title, lines: [] };
        sections.push(currentSection);
        continue;
      }
    }

    const standaloneDateMatch = trimmed.match(standaloneDateRegex);
    if (standaloneDateMatch) {
      const candidate = `${standaloneDateMatch[1]}-${standaloneDateMatch[2]}-${standaloneDateMatch[3]}`;
      if (isValidCalendarDate(candidate)) {
        currentSection = { date: candidate, title: "Workout", lines: [] };
        sections.push(currentSection);
        continue;
      }
    }

    if (currentSection) {
      if (/^---+$/.test(trimmed)) continue;
      currentSection.lines.push(line);
    }
  }

  if (sections.length === 0 && text.trim().length > 0) {
    const single = parseWorkoutNote(text, defaultUnit);
    return [
      {
        date: defaultDate ?? new Date().toISOString().slice(0, 10),
        title: single.title || "Workout",
        rawNote: text.trim(),
        parsed: single,
      },
    ];
  }

  return sections.map((sec) => {
    const rawNote = sec.lines.join("\n").trim();
    const parsed = parseWorkoutNote(rawNote, defaultUnit);
    return {
      date: sec.date,
      title: sec.title !== "Workout" ? sec.title : parsed.title || "Workout",
      rawNote: rawNote || `# ${sec.title}`,
      parsed,
    };
  });
}

export function generateObsidianExport(
  workouts: Array<{ date: string; title: string; rawNote: string }>,
): string {
  const header = `# Workout Vault Export\nGenerated on ${new Date().toISOString().slice(0, 10)}\n\n`;
  const formattedWorkouts = [...workouts]
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((w) => `## ${w.date} · ${w.title || "Workout"}\n\n${w.rawNote.trim()}\n`);

  return header + formattedWorkouts.join("\n---\n\n");
}

export interface SessionMetrics {
  totalVolume: number;
  totalSets: number;
  totalReps: number;
  exerciseCount: number;
}

export function calculateSessionStats(
  exercises: Array<{ sets: Array<{ weight: number; unit?: WeightUnit; reps: number; isWarmup?: boolean }> }>,
  displayUnit?: WeightUnit,
): SessionMetrics {
  let totalVolume = 0;
  let totalSets = 0;
  let totalReps = 0;

  for (const ex of exercises) {
    for (const s of ex.sets) {
      if (!s.isWarmup) {
        totalSets++;
        totalReps += s.reps;
        const clamped = Math.max(0, s.weight);
        const w =
          displayUnit && s.unit && s.unit !== displayUnit
            ? fromKg(toKg(clamped, s.unit), displayUnit)
            : clamped;
        totalVolume += w * s.reps;
      }
    }
  }

  return {
    totalVolume: Math.round(totalVolume * 10) / 10,
    totalSets,
    totalReps,
    exerciseCount: exercises.length,
  };
}
