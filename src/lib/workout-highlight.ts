import { isNotesHeading, isSetLine } from "./workout-parser";
import type { WeightUnit } from "./units";

export type NoteTokenType =
  | "heading"
  | "exercise"
  | "weight"
  | "unit"
  | "reps"
  | "marker"
  | "rpe"
  | "tag"
  | "comment"
  | "note"
  | "text";

export interface NoteToken {
  text: string;
  type: NoteTokenType;
}

const SET_SCANNER = new RegExp(
  [
    "(?<tag>\\((?:w|warm-?up)\\)|(?:(?<=\\s)|^)(?:warm-?up|wu|w)(?=[\\s)]|$))",
    "(?<rpe>(?:@|\\brpe\\s*:?\\s*)\\d+(?:\\.\\d+)?)",
    "(?<bw>\\bbody\\s*weight\\b|\\b(?:bw|bodyweight)\\b)",
    "(?<num>[+-]?\\d+(?:\\.\\d+)?)(?<unit>\\s*(?:kgs?|lbs?|reps?|r\\b))?",
    "(?<sep>(?<![A-Za-z])[xX](?![A-Za-z])|[*×@])",
    "(?<repword>\\breps?\\b)",
  ].join("|"),
  "gi",
);

const BULLET_PREFIX = /^(?:[-*•]|\d+[.)])\s+/;
const HEADING_PREFIX = /^#{1,4}\s+/;
const TITLE_PROPERTY = /^(?:workout|title)\s*:\s*\S/i;

class TokenLine {
  readonly tokens: NoteToken[] = [];

  push(text: string, type: NoteTokenType): void {
    if (!text) return;
    const last = this.tokens[this.tokens.length - 1];
    if (last && last.type === type) {
      last.text += text;
      return;
    }
    this.tokens.push({ text, type });
  }
}

function tokenizeSetSegment(segment: string, line: TokenLine): void {
  const multiAtIdx = segment.search(/\d+\s*[xX*×]\s*\d+\s*@\s*[+-]?\d/);
  const separatorIndex = segment.search(/(?<![A-Za-z])[xX](?![A-Za-z])|[*×]/);
  let cursor = 0;

  for (const match of segment.matchAll(SET_SCANNER)) {
    const index = match.index ?? 0;
    if (index > cursor) line.push(segment.slice(cursor, index), "text");
    const groups = match.groups ?? {};

    if (groups.num !== undefined) {
      let isReps: boolean;
      if (multiAtIdx !== -1) {
        const atPos = segment.indexOf("@", multiAtIdx);
        isReps = index < atPos;
      } else {
        const unitTrimmed = groups.unit?.trim().toLowerCase() ?? "";
        isReps =
          unitTrimmed === "r" ||
          unitTrimmed.startsWith("rep") ||
          (separatorIndex === -1 ? !groups.unit : index > separatorIndex);
      }
      line.push(groups.num, isReps ? "reps" : "weight");
      if (groups.unit) line.push(groups.unit, "unit");
    } else if (groups.bw !== undefined) {
      line.push(match[0], "weight");
    } else if (groups.sep !== undefined) {
      line.push(match[0], "marker");
    } else if (groups.rpe !== undefined) {
      line.push(match[0], "rpe");
    } else if (groups.tag !== undefined) {
      line.push(match[0], "tag");
    } else if (groups.repword !== undefined) {
      line.push(match[0], "unit");
    } else {
      line.push(match[0], "text");
    }

    cursor = index + match[0].length;
  }

  if (cursor < segment.length) line.push(segment.slice(cursor), "text");
}

function tokenizeSets(body: string, line: TokenLine): void {
  const segments = body.split(",");
  segments.forEach((segment, index) => {
    if (index > 0) line.push(",", "marker");
    tokenizeSetSegment(segment, line);
  });
}

function tokenizeBody(
  body: string,
  line: TokenLine,
  unit: WeightUnit,
  hasExercise: boolean,
): { startsExercise: boolean } {
  const trimmed = body.trim();
  if (!trimmed) {
    line.push(body, "text");
    return { startsExercise: false };
  }

  const bullet = body.match(BULLET_PREFIX);

  const colonIndex = body.indexOf(":");
  const ruledOutOfColonForm = body.startsWith("-") || body.startsWith("*");
  if (!ruledOutOfColonForm && colonIndex > 0 && isSetLine(body.slice(colonIndex + 1), unit)) {
    line.push(body.slice(0, colonIndex), "exercise");
    line.push(":", "marker");
    tokenizeSets(body.slice(colonIndex + 1), line);
    return { startsExercise: true };
  }

  if (isSetLine(body, unit)) {
    if (bullet) line.push(bullet[0], "marker");
    tokenizeSets(bullet ? body.slice(bullet[0].length) : body, line);
    return { startsExercise: false };
  }

  if (bullet) {
    line.push(bullet[0], "marker");
    line.push(body.slice(bullet[0].length), hasExercise ? "note" : "exercise");
    return { startsExercise: !hasExercise };
  }

  line.push(body, "exercise");
  return { startsExercise: true };
}

export function highlightWorkoutNote(
  rawNote: string,
  defaultUnit: WeightUnit = "kg",
): NoteToken[][] {
  const lines = rawNote.split("\n");
  const painted: NoteToken[][] = [];

  let titleFound = false;
  let inNotesSection = false;
  let hasExercise = false;

  for (const raw of lines) {
    const line = new TokenLine();
    painted.push(line.tokens);

    if (inNotesSection) {
      line.push(raw, "note");
      continue;
    }
    if (isNotesHeading(raw)) {
      inNotesSection = true;
      const marker = raw.match(/^\s*#{0,4}\s*/)?.[0] ?? "";
      line.push(marker, "marker");
      line.push(raw.slice(marker.length), "heading");
      continue;
    }

    const commentIndex = raw.indexOf("//");
    const head = commentIndex === -1 ? raw : raw.slice(0, commentIndex);
    const comment = commentIndex === -1 ? "" : raw.slice(commentIndex);

    const indent = head.match(/^\s*/)?.[0] ?? "";
    let body = head.slice(indent.length);
    line.push(indent, "text");

    const headingPrefix = body.match(HEADING_PREFIX);
    if (headingPrefix) {
      line.push(headingPrefix[0], "marker");
      body = body.slice(headingPrefix[0].length);

      if (!titleFound && headingPrefix[0].trimEnd() === "#") {
        titleFound = true;
        line.push(body, "heading");
        line.push(comment, "comment");
        continue;
      }
    } else if (!titleFound && TITLE_PROPERTY.test(body)) {
      const colonIndex = body.indexOf(":");
      titleFound = true;
      line.push(body.slice(0, colonIndex + 1), "marker");
      line.push(body.slice(colonIndex + 1), "heading");
      line.push(comment, "comment");
      continue;
    }

    const { startsExercise } = tokenizeBody(body, line, defaultUnit, hasExercise);
    if (startsExercise) hasExercise = true;
    line.push(comment, "comment");
  }

  return painted;
}
