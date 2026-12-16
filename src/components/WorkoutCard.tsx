"use client";

import { useEffect, useState, useRef, useCallback } from "react";
import {
  Copy,
  Plus,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  api,
  type ClientWorkout,
  type ExerciseStats,
} from "@/lib/api-client";
import {
  parseWorkoutNote,
  formatWorkoutNote,
  calculateSessionStats,
  calculate1RM,
} from "@/lib/workout-parser";
import {
  MUSCLE_GROUPS,
  type MuscleGroupFilter,
  lookupMuscleGroup,
} from "@/lib/default-exercises";
import { WORKOUT_TEMPLATES } from "@/lib/workout-templates";
import { prettyDate } from "@/lib/time-client";
import { toKg, type WeightUnit } from "@/lib/units";
import {
  clearWorkoutDraft,
  deleteCachedWorkout,
  getCachedWorkout,
  readWorkoutDraft,
  setCachedWorkout,
  writeWorkoutDraft,
} from "@/lib/workout-cache";
import RestTimer from "./RestTimer";
import WorkoutNoteEditor from "./WorkoutNoteEditor";
import { AlertDialog, Dialog } from "./Dialog";
import { WorkoutDaySkeleton } from "./DayLoadingSkeleton";

interface WorkoutCardProps {
  userId: string;
  date: string;
  weightUnit: string;
  onToast: (msg: string) => void;
  onWorkoutSaved?: () => void;
  /**
   * Bumped by the Dashboard when a workout changed outside this card —
   * an AI run drafting/logging/importing one, or a wake revalidation.
   * The card otherwise only loads on mount/date change, so without this
   * it would keep showing its first reading while the Navigator and
   * Summary (which already take a refresh trigger) moved on.
   */
  refreshTrigger?: number;
}

interface PendingWorkoutSave {
  userId: string;
  date: string;
  title: string;
  rawNote: string;
}

function initialWorkoutView(userId: string, date: string) {
  const cached = getCachedWorkout(userId, date);
  const draft = readWorkoutDraft(userId, date);
  if (cached?.workout) {
    const serverUpdatedMs = cached.workout.updatedAt
      ? Date.parse(cached.workout.updatedAt)
      : 0;
    if (
      draft &&
      draft.updatedAt > serverUpdatedMs &&
      (draft.rawNote !== cached.workout.rawNote || draft.title !== cached.workout.title)
    ) {
      return {
        workout: cached.workout,
        title: draft.title,
        rawNote: draft.rawNote,
        exerciseStats: cached.exerciseStats,
        saveStatus: "unsaved" as const,
        loading: false,
      };
    }
    return {
      workout: cached.workout,
      title: cached.workout.title,
      rawNote: cached.workout.rawNote,
      exerciseStats: cached.exerciseStats,
      saveStatus: "saved" as const,
      loading: false,
    };
  }
  if (draft) {
    return {
      workout: null,
      title: draft.title,
      rawNote: draft.rawNote,
      exerciseStats: cached?.exerciseStats ?? {},
      saveStatus: "unsaved" as const,
      loading: !cached,
    };
  }
  return {
    workout: null,
    title: "Workout",
    rawNote: "",
    exerciseStats: cached?.exerciseStats ?? {},
    saveStatus: "saved" as const,
    loading: !cached,
  };
}

export default function WorkoutCard({
  userId,
  date,
  weightUnit,
  onToast,
  onWorkoutSaved,
  refreshTrigger = 0,
}: WorkoutCardProps) {
  const unit: WeightUnit = weightUnit === "lb" ? "lb" : "kg";
  const cacheKey = `${userId}:${date}`;
  const [prevCacheKey, setPrevCacheKey] = useState(cacheKey);
  const [prevRefreshTrigger, setPrevRefreshTrigger] = useState(refreshTrigger);
  const [initial] = useState(() => initialWorkoutView(userId, date));

  const [workout, setWorkout] = useState<ClientWorkout | null>(initial.workout);
  const [title, setTitle] = useState<string>(initial.title);
  const [rawNote, setRawNote] = useState<string>(initial.rawNote);
  const [exerciseStats, setExerciseStats] = useState<Record<string, ExerciseStats>>(
    initial.exerciseStats,
  );
  const [loading, setLoading] = useState<boolean>(initial.loading);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState<number>(0);
  const [forceEditorOpen, setForceEditorOpen] = useState<boolean>(false);
  const [saveStatus, setSaveStatus] = useState<"saved" | "saving" | "unsaved">(
    initial.saveStatus,
  );

  // Grace period before displaying skeleton: if data arrives within 100ms,
  // do not flash an abrupt skeleton mid-transition.
  const [skeletonElapsedForKey, setSkeletonElapsedForKey] = useState<string | null>(null);

  const [searchResult, setSearchResult] = useState<{
    key: string;
    exercises: Array<{ id: string; name: string; normalized: string; muscleGroup?: string }>;
    error: boolean;
  }>({ key: "", exercises: [], error: false });
  const [showAddMenu, setShowAddMenu] = useState<boolean>(false);
  const [selectedMuscleGroup, setSelectedMuscleGroup] = useState<MuscleGroupFilter>("All");
  const [exerciseSearchQuery, setExerciseSearchQuery] = useState<string>("");
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false);
  const [showDetails, setShowDetails] = useState<boolean>(false);
  const [copyingLastSession, setCopyingLastSession] = useState(false);
  const [lastSessionInfo, setLastSessionInfo] = useState<{ date: string; title: string } | null>(null);

  // An external workout write (AI run, wake revalidation, import) bumps
  // refreshTrigger: rerun the load effect, which refetches the server row
  // and still honors an in-progress local draft over it.
  if (refreshTrigger !== prevRefreshTrigger) {
    setPrevRefreshTrigger(refreshTrigger);
    setReloadSeq((n) => n + 1);
  }

  if (cacheKey !== prevCacheKey) {
    setPrevCacheKey(cacheKey);
    const next = initialWorkoutView(userId, date);
    setWorkout(next.workout);
    setTitle(next.title);
    setRawNote(next.rawNote);
    setExerciseStats(next.exerciseStats);
    setLoading(next.loading);
    setLoadError(null);
    setForceEditorOpen(false);
    setSaveStatus(next.saveStatus);
    setConfirmDelete(false);
    setShowDetails(false);
  }

  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setSkeletonElapsedForKey(cacheKey), 100);
    return () => clearTimeout(timer);
  }, [loading, cacheKey]);

  const showSkeleton = loading && skeletonElapsedForKey === cacheKey;

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSaveRef = useRef<PendingWorkoutSave | null>(null);
  const editSeqRef = useRef<number>(0);
  const hasEditedRef = useRef<boolean>(false);
  const activeIdentityRef = useRef({ userId, date });
  useEffect(() => {
    activeIdentityRef.current = { userId, date };
  }, [userId, date]);
  const onWorkoutSavedRef = useRef(onWorkoutSaved);
  useEffect(() => {
    onWorkoutSavedRef.current = onWorkoutSaved;
  }, [onWorkoutSaved]);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const exerciseSearchRef = useRef<HTMLInputElement | null>(null);

  // Load previous session metadata for quick "Copy from last session"
  useEffect(() => {
    let cancelled = false;
    api
      .getWorkoutDates()
      .then((res) => {
        if (!cancelled && res.sessions && res.sessions.length > 0) {
          const previous = res.sessions.find((s) => s.date < date);
          if (previous) {
            setLastSessionInfo({ date: previous.date, title: previous.title });
          } else {
            setLastSessionInfo(null);
          }
        } else if (!cancelled) {
          setLastSessionInfo(null);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [date, userId, reloadSeq]);

  // Save workout to backend with sequence guard so older requests never discard newer local drafts
  const persistWorkout = useCallback(
    async (
      noteToSave: string,
      titleToSave: string,
      targetUserId: string,
      targetDate: string,
      saveSeq: number,
    ) => {
      if (!noteToSave.trim()) return;
      if (saveSeq === editSeqRef.current) {
        pendingSaveRef.current = null;
      }
      if (targetUserId === userId && targetDate === date) {
        setSaveStatus("saving");
      }
      try {
        const res = await api.saveWorkout({
          date: targetDate,
          title: titleToSave,
          rawNote: noteToSave,
          source: "ui",
        });
        const stats = res.exerciseStats || {};
        setCachedWorkout(targetUserId, targetDate, {
          workout: res.workout,
          exerciseStats: stats,
        });
        const isStillLatest =
          targetUserId === activeIdentityRef.current.userId &&
          targetDate === activeIdentityRef.current.date &&
          saveSeq === editSeqRef.current;
        if (isStillLatest) {
          clearWorkoutDraft(targetUserId, targetDate);
          setWorkout(res.workout);
          setExerciseStats(stats);
          setSaveStatus("saved");
        }
        onWorkoutSaved?.();
      } catch (err) {
        console.error("Failed to save workout", err);
        if (
          targetUserId === activeIdentityRef.current.userId &&
          targetDate === activeIdentityRef.current.date &&
          saveSeq === editSeqRef.current
        ) {
          pendingSaveRef.current = {
            userId: targetUserId,
            date: targetDate,
            title: titleToSave,
            rawNote: noteToSave,
          };
          setSaveStatus("unsaved");
        }
        onToast("Could not save workout to server — preserved in draft");
      }
    },
    [userId, date, onToast, onWorkoutSaved],
  );

  // Flush dirty note via fetch({ keepalive: true }) on PWA backgrounding / pagehide
  useEffect(() => {
    const flushKeepalive = () => {
      const pending = pendingSaveRef.current;
      if (!pending || !pending.rawNote.trim()) return;
      if (
        pending.userId !== activeIdentityRef.current.userId ||
        pending.date !== activeIdentityRef.current.date
      ) {
        return;
      }
      const seqAtSend = editSeqRef.current;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      pendingSaveRef.current = null;
      try {
        void fetch("/api/workouts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          keepalive: true,
          body: JSON.stringify({
            date: pending.date,
            title: pending.title,
            rawNote: pending.rawNote,
            source: "ui",
          }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((res) => {
            if (!res?.workout) return;
            setCachedWorkout(pending.userId, pending.date, {
              workout: res.workout,
              exerciseStats: res.exerciseStats || {},
            });
            if (
              seqAtSend === editSeqRef.current &&
              pending.userId === activeIdentityRef.current.userId &&
              pending.date === activeIdentityRef.current.date
            ) {
              clearWorkoutDraft(pending.userId, pending.date);
              setWorkout(res.workout);
              setSaveStatus("saved");
            }
            onWorkoutSavedRef.current?.();
          })
          .catch(() => {
            pendingSaveRef.current = pending;
          });
      } catch {
        pendingSaveRef.current = pending;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushKeepalive();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flushKeepalive);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flushKeepalive);
    };
  }, []);

  // Load workout from server or local draft, flushing any pending edit on day change
  useEffect(() => {
    let cancelled = false;
    let draftSyncTimer: ReturnType<typeof setTimeout> | null = null;
    hasEditedRef.current = false;

    api
      .getWorkout(date)
      .then((res) => {
        if (cancelled) return;
        const stats = res.exerciseStats || {};
        setExerciseStats(stats);
        setLoadError(null);
        setCachedWorkout(userId, date, {
          workout: res.workout,
          exerciseStats: stats,
        });

        if (!hasEditedRef.current) {
          const draft = readWorkoutDraft(userId, date);
          if (res.workout) {
            const serverUpdatedMs = res.workout.updatedAt
              ? Date.parse(res.workout.updatedAt)
              : 0;
            if (
              draft &&
              draft.updatedAt > serverUpdatedMs &&
              (draft.rawNote !== res.workout.rawNote || draft.title !== res.workout.title)
            ) {
              setWorkout(res.workout);
              setTitle(draft.title);
              setRawNote(draft.rawNote);
              setSaveStatus("unsaved");
              if (draft.rawNote.trim() && (typeof navigator === "undefined" || navigator.onLine !== false)) {
                const seq = ++editSeqRef.current;
                pendingSaveRef.current = {
                  userId,
                  date,
                  title: draft.title,
                  rawNote: draft.rawNote,
                };
                draftSyncTimer = setTimeout(() => {
                  if (!cancelled) void persistWorkout(draft.rawNote, draft.title, userId, date, seq);
                }, 350);
              }
            } else {
              if (draft) clearWorkoutDraft(userId, date);
              setWorkout(res.workout);
              setTitle(res.workout.title);
              setRawNote(res.workout.rawNote);
              setSaveStatus("saved");
            }
          } else if (draft) {
            setWorkout(null);
            setTitle(draft.title);
            setRawNote(draft.rawNote);
            setSaveStatus("unsaved");
            if (draft.rawNote.trim() && (typeof navigator === "undefined" || navigator.onLine !== false)) {
              const seq = ++editSeqRef.current;
              pendingSaveRef.current = {
                userId,
                date,
                title: draft.title,
                rawNote: draft.rawNote,
              };
              draftSyncTimer = setTimeout(() => {
                if (!cancelled) void persistWorkout(draft.rawNote, draft.title, userId, date, seq);
              }, 350);
            }
          } else {
            setWorkout(null);
            setTitle("Workout");
            setRawNote("");
            setSaveStatus("saved");
          }
        }
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("Failed to load workout", err);
        setLoadError(err instanceof Error ? err.message : "Could not load workout");
        setLoading(false);
      });

    return () => {
      cancelled = true;
      if (draftSyncTimer) clearTimeout(draftSyncTimer);
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const pending = pendingSaveRef.current;
      if (
        pending &&
        pending.userId === userId &&
        pending.date === date &&
        pending.rawNote.trim().length > 0
      ) {
        pendingSaveRef.current = null;
        void api
          .saveWorkout({
            date: pending.date,
            title: pending.title,
            rawNote: pending.rawNote,
            source: "ui",
          })
          .then((res) => {
            setCachedWorkout(pending.userId, pending.date, {
              workout: res.workout,
              exerciseStats: res.exerciseStats || {},
            });
            if (
              pending.userId !== activeIdentityRef.current.userId ||
              pending.date !== activeIdentityRef.current.date
            ) {
              clearWorkoutDraft(pending.userId, pending.date);
            }
            onWorkoutSavedRef.current?.();
          })
          .catch((err) => {
            console.error("Failed to flush workout save on unmount", err);
          });
      }
    };
  }, [userId, date, reloadSeq, persistWorkout]);

  const searchKey = `${exerciseSearchQuery}\0${selectedMuscleGroup}`;

  // Search/filter exercises when menu is opened or query/muscle changes
  useEffect(() => {
    if (!showAddMenu) return;
    let cancelled = false;
    const key = `${exerciseSearchQuery}\0${selectedMuscleGroup}`;
    const timer = setTimeout(() => {
      api
        .searchExercises(exerciseSearchQuery, selectedMuscleGroup, { includeSummary: false })
        .then((res) => {
          if (!cancelled) {
            setSearchResult({
              key,
              exercises: res.exercises ?? [],
              error: false,
            });
          }
        })
        .catch(() => {
          if (!cancelled) {
            setSearchResult({ key, exercises: [], error: true });
          }
        });
    }, 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [showAddMenu, exerciseSearchQuery, selectedMuscleGroup]);

  const searchingExercises = showAddMenu && searchResult.key !== searchKey;
  const suggestedExercises = searchResult.key === searchKey ? searchResult.exercises : [];
  const searchFailed = searchResult.key === searchKey && searchResult.error;

  // Debounced auto-save on change
  const handleNoteChange = (newText: string, titleOverride?: string) => {
    const effectiveTitle = titleOverride ?? title;
    hasEditedRef.current = true;
    const seq = ++editSeqRef.current;
    setRawNote(newText);

    if (!newText.trim()) {
      clearWorkoutDraft(userId, date);
      pendingSaveRef.current = null;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      setSaveStatus(workout ? "unsaved" : "saved");
      return;
    }

    setSaveStatus("unsaved");
    writeWorkoutDraft(userId, date, {
      title: effectiveTitle,
      rawNote: newText,
    });
    pendingSaveRef.current = {
      userId,
      date,
      title: effectiveTitle,
      rawNote: newText,
    };

    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      void persistWorkout(newText, effectiveTitle, userId, date, seq);
    }, 1200);
  };

  const handleTitleChange = (newTitle: string) => {
    hasEditedRef.current = true;
    const seq = ++editSeqRef.current;
    setTitle(newTitle);

    // Keep any leading `# Heading` synced with title input so server parser doesn't revert it.
    let updatedRawNote = rawNote;
    if (/^\s*#\s+[^\n]*/.test(rawNote)) {
      const cleanTitle = newTitle.trim() || "Workout";
      updatedRawNote = rawNote.replace(/^(\s*#\s+)[^\n]*/, `$1${cleanTitle}`);
      if (updatedRawNote !== rawNote) {
        setRawNote(updatedRawNote);
      }
    }

    setSaveStatus("unsaved");
    writeWorkoutDraft(userId, date, {
      title: newTitle,
      rawNote: updatedRawNote,
    });
    pendingSaveRef.current = {
      userId,
      date,
      title: newTitle,
      rawNote: updatedRawNote,
    };

    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      void persistWorkout(updatedRawNote, newTitle, userId, date, seq);
    }, 1200);
  };

  // Delete Workout
  const handleDeleteWorkout = async () => {
    try {
      if (workout?.id) {
        await api.deleteWorkout({ id: workout.id, date });
      } else {
        await api.deleteWorkout({ date });
      }
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status !== 404) {
        setConfirmDelete(false);
        onToast("Could not delete workout — try again");
        return;
      }
    }

    clearWorkoutDraft(userId, date);
    pendingSaveRef.current = null;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }

    setWorkout(null);
    setTitle("Workout");
    setRawNote("");
    setForceEditorOpen(false);
    setSaveStatus("saved");
    deleteCachedWorkout(userId, date);
    setConfirmDelete(false);
    onToast("Workout deleted");
    onWorkoutSaved?.();
  };

  // Smart markdown Enter continuation for bullets
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      const textarea = textareaRef.current;
      if (!textarea) return;

      const { selectionStart, selectionEnd, value } = textarea;
      if (selectionStart !== selectionEnd) return;

      // Find start of current line
      const lastNewline = value.lastIndexOf("\n", selectionStart - 1);
      const lineStart = lastNewline === -1 ? 0 : lastNewline + 1;
      const currentLine = value.substring(lineStart, selectionStart);

      // Check if line begins with a bullet
      const bulletMatch = currentLine.match(/^(\s*[-*•]\s+)/);
      if (bulletMatch) {
        const bullet = bulletMatch[1];
        const textAfterBullet = currentLine.substring(bullet.length);

        if (textAfterBullet.trim().length === 0) {
          // Empty bullet: remove it on Enter
          e.preventDefault();
          const before = value.substring(0, lineStart);
          const after = value.substring(selectionStart);
          const nextValue = before + after;
          handleNoteChange(nextValue);

          setTimeout(() => {
            textarea.selectionStart = lineStart;
            textarea.selectionEnd = lineStart;
          }, 0);
        } else {
          // Line has text: auto-continue bullet
          e.preventDefault();
          const before = value.substring(0, selectionStart);
          const after = value.substring(selectionStart);
          const nextValue = before + "\n- " + after;
          handleNoteChange(nextValue);

          const newPos = selectionStart + 3;
          setTimeout(() => {
            textarea.selectionStart = newPos;
            textarea.selectionEnd = newPos;
          }, 0);
        }
      }
    }
  };

  // One-tap format (refuses to wipe unparsed freeform text)
  const handleFormatNote = () => {
    const parsed = parseWorkoutNote(rawNote, unit);
    if (rawNote.trim().length > 0 && parsed.exercises.length === 0) {
      onToast("No set lines detected yet — kept your note intact");
      return;
    }
    const formatted = formatWorkoutNote(parsed);
    handleNoteChange(formatted);
    onToast("Note formatted");
  };

  // Append exercise from autocomplete chip
  const handleInsertExercise = (exName: string) => {
    const addition = `\n\n${exName}\n- `;
    const updated = rawNote ? rawNote.trimEnd() + addition : `${exName}\n- `;
    handleNoteChange(updated);
    setShowAddMenu(false);
    if (textareaRef.current) {
      textareaRef.current.focus();
    }
  };

  // One-tap apply starter routine template
  const handleApplyTemplate = (templateId: string) => {
    const tmpl = WORKOUT_TEMPLATES.find((t) => t.id === templateId);
    if (!tmpl) return;
    const content = tmpl.rawNote(unit);
    setTitle(tmpl.name);
    handleNoteChange(content, tmpl.name);
    onToast(`Loaded ${tmpl.name} template`);
  };

  // One-tap copy last session
  const handleCopyLastSession = async () => {
    if (!lastSessionInfo) return;
    setCopyingLastSession(true);
    try {
      const res = await api.getWorkout(lastSessionInfo.date);
      if (res.workout?.rawNote) {
        const nextTitle = res.workout.title || "Workout";
        setTitle(nextTitle);
        handleNoteChange(res.workout.rawNote, nextTitle);
        onToast(`Copied ${res.workout.title || "workout"} from ${lastSessionInfo.date}`);
      }
    } catch {
      onToast("Could not copy previous workout");
    } finally {
      setCopyingLastSession(false);
    }
  };

  // Parse current exercises for live badge preview and session volume stats
  const parsedPreview = parseWorkoutNote(rawNote, unit);
  const sessionStats = calculateSessionStats(parsedPreview.exercises, unit);

  // Collect muscle groups targeted in this session
  const sessionMuscles = Array.from(
    new Set(
      parsedPreview.exercises
        .map((ex) => lookupMuscleGroup(ex.normalized))
        .filter((muscle): muscle is string => Boolean(muscle)),
    ),
  );

  const hasContent = forceEditorOpen || rawNote.trim().length > 0 || workout !== null;

  if (loading && showSkeleton) {
    return <WorkoutDaySkeleton date={date} />;
  }

  // ── First-Class Empty State ──────────────────────────────
  if (!hasContent) {
    return (
      <div
        key={`${date}:empty`}
        className="panel p-4 space-y-3 transition-colors"
        style={{ background: "var(--panel)", borderColor: "var(--line)" }}
      >
        <div
          className="flex items-baseline justify-between border-b pb-2"
          style={{ borderColor: "var(--line-soft)" }}
        >
          <span className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">
            No workout logged
          </span>
          <span className="text-2xs uppercase tracking-wider text-ink-faint">
            {prettyDate(date).toLowerCase()}
          </span>
        </div>

        {/* Routine Starters */}
        <div className="space-y-2">
          <span className="text-2xs font-semibold uppercase tracking-wider text-ink-faint block">
            Choose a routine starter
          </span>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
            {WORKOUT_TEMPLATES.map((tmpl) => (
              <button
                key={tmpl.id}
                type="button"
                onClick={() => handleApplyTemplate(tmpl.id)}
                className="p-2 rounded border text-left transition-colors hover:border-accent group"
                style={{ background: "var(--panel-2)", borderColor: "var(--line)" }}
              >
                <div className="text-xs font-bold text-ink group-hover:text-accent transition-colors truncate">
                  {tmpl.name}
                </div>
                <div className="text-2xs text-ink-faint truncate mt-0.5">
                  {tmpl.subtitle}
                </div>
              </button>
            ))}
          </div>

          {/* Quick Copy from previous session */}
          {lastSessionInfo && (
            <button
              type="button"
              onClick={handleCopyLastSession}
              disabled={copyingLastSession}
              className="mt-2 flex w-full items-center justify-between rounded border p-2 text-xs text-ink transition-colors hover:border-accent disabled:cursor-wait disabled:opacity-60"
              style={{ background: "var(--panel-2)", borderColor: "var(--line)" }}
            >
              <div className="flex items-center gap-2 truncate">
                <Copy size={12} className="text-ink-faint shrink-0" aria-hidden="true" />
                <span className="font-semibold truncate">
                  Repeat last: {lastSessionInfo.title}
                </span>
                <span className="num text-2xs text-ink-faint">({lastSessionInfo.date})</span>
              </div>
              <span className="text-2xs font-semibold text-accent uppercase tracking-wider shrink-0 ml-2">
                {copyingLastSession ? "Copying…" : "Copy"}
              </span>
            </button>
          )}

          {loadError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded border px-2.5 py-2 text-2xs"
              style={{ borderColor: "var(--over)", background: "var(--panel-2)", color: "var(--over)" }}
            >
              <span>Could not load workout: {loadError}</span>
              <button
                type="button"
                onClick={() => {
                  setLoading(true);
                  setLoadError(null);
                  setReloadSeq((n) => n + 1);
                }}
                className="font-semibold uppercase tracking-wider text-ink hover:underline shrink-0"
              >
                Retry
              </button>
            </div>
          )}

          <div className="pt-1 text-center">
            <button
              type="button"
              onClick={() => {
                setForceEditorOpen(true);
                handleNoteChange("Bench Press\n- ");
              }}
              className="btn btn-ghost text-xs text-ink-dim hover:text-ink"
            >
              Start blank workout note
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── Active Workout View ─────────────────────────────────
  return (
    <div
      key={`${date}:ready`}
      className="motion-day-surface flex flex-col overflow-hidden rounded border transition-colors"
      style={{ background: "var(--panel)", borderColor: "var(--line)" }}
    >
      {/* Top Bar: Title, Save State & Delete Action */}
      <div
        className="flex items-center justify-between gap-2 border-b px-3 py-2"
        style={{ borderColor: "var(--line)", background: "var(--panel-2)" }}
      >
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <input
            type="text"
            value={title}
            onChange={(e) => handleTitleChange(e.target.value)}
            placeholder="Workout name"
            aria-label="Workout title"
            className="flex-1 min-w-0 bg-transparent text-sm font-bold tracking-tight text-ink placeholder:text-ink-faint focus:outline-none truncate"
          />
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* Save Status telemetry. `relative top-px`: the monospace face
              sits ~1px higher than the sans-serif "Details" label beside it
              at matching box heights — same font size, different ascent —
              so a centered flex row leaves them a pixel out of true. */}
          <span
            className="num relative top-px text-2xs font-mono uppercase tracking-wider shrink-0 whitespace-nowrap"
            style={{
              color: saveStatus === "saved" ? "var(--ink-faint)" : "var(--warn)",
            }}
          >
            {saveStatus === "saving" ? "· saving…" : saveStatus === "saved" ? "· saved" : "· draft"}
          </span>
          {saveStatus === "unsaved" && rawNote.trim().length > 0 && (
            <button
              type="button"
              onClick={() => {
                if (saveTimerRef.current) {
                  clearTimeout(saveTimerRef.current);
                  saveTimerRef.current = null;
                }
                const seq = editSeqRef.current;
                void persistWorkout(rawNote, title, userId, date, seq);
              }}
              className="cell-btn text-2xs font-semibold uppercase tracking-wider text-accent hover:underline"
            >
              Save
            </button>
          )}
          {saveStatus === "unsaved" && !rawNote.trim() && workout !== null && (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="cell-btn text-2xs font-semibold uppercase tracking-wider text-over hover:underline"
            >
              Clear day?
            </button>
          )}

          {parsedPreview.exercises.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => setShowDetails(true)}
                aria-label="Session details: sets, reps, volume, muscle groups, PRs"
                title="Session details"
                className="glyph-btn flex items-center gap-1 text-2xs text-ink-faint hover:text-ink transition-colors"
              >
                <SlidersHorizontal size={12} aria-hidden="true" />
                <span className="uppercase tracking-wider">Details</span>
              </button>
              {/* Hairline separation between safe Details and destructive delete,
                  matching EntryRow's copy/delete divider — prevents tap collisions
                  on a pair of adjacent glyph buttons. */}
              <span className="w-px h-3.5 bg-line shrink-0" aria-hidden="true" />
            </>
          )}

          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            aria-label="Delete this workout"
            title="Delete this workout"
            className="glyph-btn text-2xs text-ink-faint hover:text-over transition-colors"
          >
            ✕
          </button>
        </div>
      </div>

      {/* Main Body */}
      <div className="flex flex-1 flex-col p-3">
          {/* Inline syntax reassurance when raw note has text but no exercises parsed */}
          {rawNote.trim().length > 0 && parsedPreview.exercises.length === 0 && (
            <div
              className="mb-1.5 flex items-center justify-between gap-2 rounded px-2.5 py-1.5 text-2xs border"
              style={{ background: "var(--panel-2)", borderColor: "var(--line)" }}
            >
              <span className="text-warn">
                No exercises parsed yet. Format lines as: <span className="font-mono text-ink">Exercise Name</span> then <span className="font-mono text-ink">- 80kg x 8</span>
              </span>
              <button
                type="button"
                onClick={handleFormatNote}
                className="font-semibold text-accent uppercase tracking-wider shrink-0 hover:underline"
              >
                Auto-format
              </button>
            </div>
          )}

          {/* The note itself (Obsidian Note Feel), painted as it is typed */}
          <WorkoutNoteEditor
            value={rawNote}
            onChange={handleNoteChange}
            onKeyDown={handleKeyDown}
            weightUnit={unit}
            textareaRef={textareaRef}
            placeholder="Bench Press&#10;- 80kg x 8&#10;- 80kg x 8 // prev: 75kg x8&#10;- 85kg x 6&#10;&#10;Incline DB Press&#10;- 30kg x 10&#10;- 30kg x 8"
          />

          {/* Quick Toolbar */}
          <div className="flex items-center justify-between mt-2 text-2xs">
            <div className="flex items-center gap-2">
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowAddMenu(!showAddMenu)}
                  aria-expanded={showAddMenu}
                  aria-label="Add exercise from database"
                  className="min-h-[36px] flex items-center gap-1.5 rounded px-2.5 py-1 border font-medium text-ink-dim hover:text-ink transition-colors"
                  style={{ background: "var(--panel-2)", borderColor: "var(--line)" }}
                >
                  <Plus size={12} aria-hidden="true" />
                  <span>Add Exercise</span>
                </button>

                {/* Always rendered (not gated on showAddMenu) so closing it
                    animates out — conditionally mounting would remove
                    Dialog from the tree before it gets a frame to exit. */}
                <Dialog
                    open={showAddMenu}
                    onClose={() => {
                      setShowAddMenu(false);
                      setExerciseSearchQuery("");
                    }}
                    title="Add Exercise"
                    description="Search the exercise catalog"
                    size="md"
                    initialFocusRef={exerciseSearchRef}
                    bodyClassName="p-0"
                  >
                    <div
                      className="flex min-h-0 flex-col overflow-hidden"
                      style={{ background: "var(--panel)" }}
                    >
                      {/* Search Bar */}
                      <div
                        className="p-2 border-b flex items-center gap-2"
                        style={{ borderColor: "var(--line)", background: "var(--panel-2)" }}
                      >
                        <Search size={13} className="text-ink-faint shrink-0" aria-hidden="true" />
                        <input
                          ref={exerciseSearchRef}
                          type="text"
                          value={exerciseSearchQuery}
                          onChange={(e) => setExerciseSearchQuery(e.target.value)}
                          placeholder="Search 65+ exercises..."
                          aria-label="Search exercises"
                          className="flex-1 min-w-0 bg-transparent text-base sm:text-xs text-ink placeholder:text-ink-faint focus:outline-none"
                        />
                        {exerciseSearchQuery && (
                          <button
                            type="button"
                            onClick={() => setExerciseSearchQuery("")}
                            aria-label="Clear search"
                            className="p-1 text-ink-faint hover:text-ink"
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>

                      {/* Muscle Group Filter Strip */}
                      <div
                        className="flex items-center gap-1 px-2 py-1.5 overflow-x-auto border-b no-scrollbar scroll-fade-x"
                        style={{ borderColor: "var(--line-soft)", background: "var(--panel)" }}
                      >
                        {MUSCLE_GROUPS.map((m) => {
                          const active = selectedMuscleGroup === m;
                          return (
                            <button
                              key={m}
                              type="button"
                              aria-pressed={active}
                              onClick={() => setSelectedMuscleGroup(m)}
                              className={`px-2 py-0.5 rounded text-2xs uppercase tracking-wider shrink-0 transition-colors ${
                                active
                                  ? "bg-ink text-panel font-medium"
                                  : "text-ink-dim hover:text-ink bg-panel-2 border border-line-soft"
                              }`}
                            >
                              {m}
                            </button>
                          );
                        })}
                      </div>

                      {/* Exercises Scroll List */}
                      <div className="max-h-[55dvh] overflow-y-auto divide-y divide-line-soft">
                        {suggestedExercises.length > 0 ? (
                          suggestedExercises.map((s) => (
                            <button
                              key={s.id}
                              type="button"
                              onClick={() => {
                                handleInsertExercise(s.name);
                                setExerciseSearchQuery("");
                              }}
                              className="min-h-[38px] w-full text-left px-3 py-2 text-xs text-ink hover:bg-ink hover:text-panel transition-colors flex items-center justify-between group"
                            >
                              <div className="truncate mr-2">
                                <div className="font-medium truncate">{s.name}</div>
                              </div>
                              <span className="text-2xs uppercase tracking-wider opacity-60 shrink-0 font-mono">
                                {s.muscleGroup || "Other"}
                              </span>
                            </button>
                          ))
                        ) : (
                          <div className="p-4 text-center text-2xs text-ink-faint">
                            {searchingExercises
                              ? "Searching catalog…"
                              : searchFailed
                                ? "Could not load exercises."
                                : "No matching exercises found."}
                          </div>
                        )}
                      </div>
                    </div>
                  </Dialog>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleFormatNote}
                aria-label="Clean up note formatting"
                className="min-h-[36px] px-2 flex items-center text-2xs uppercase tracking-wider text-ink-faint hover:text-ink transition-colors"
              >
                Format note
              </button>
            </div>
          </div>
      </div>

      {/* Embedded Rest Timer */}
      <RestTimer onTimerEnd={() => onToast("Rest time is up! Ready for next set.")} />

      <AlertDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Delete workout?"
        description={`Delete ${title || "this workout"} from ${prettyDate(date).toLowerCase()}? This removes the entire session and cannot be undone.`}
        confirmLabel="Delete workout"
        onConfirm={handleDeleteWorkout}
      />

      {/* Session Details Modal: volume, sets, reps, muscle groups, PRs.
          Always rendered (not gated on showDetails) so closing it animates
          out — conditionally mounting would remove Dialog from the tree
          before it gets a frame to exit. */}
      <Dialog
          open={showDetails}
          onClose={() => setShowDetails(false)}
          title="Session Details"
          description={prettyDate(date)}
          size="md"
        >
          <div
            className="grid grid-cols-3 gap-px overflow-hidden rounded border border-line"
            style={{ background: "var(--line)" }}
          >
            <div className="p-2.5 text-left" style={{ background: "var(--panel-2)" }}>
              <div className="text-2xs text-ink-faint uppercase tracking-wider">Volume</div>
              <div className="num text-sm font-bold text-ink mt-0.5">
                {sessionStats.totalVolume.toLocaleString()}
                <span className="text-2xs font-normal text-ink-faint ml-0.5">{weightUnit}</span>
              </div>
            </div>
            <div className="p-2.5 text-left" style={{ background: "var(--panel-2)" }}>
              <div className="text-2xs text-ink-faint uppercase tracking-wider">Sets</div>
              <div className="num text-sm font-bold text-ink mt-0.5">{sessionStats.totalSets}</div>
            </div>
            <div className="p-2.5 text-left" style={{ background: "var(--panel-2)" }}>
              <div className="text-2xs text-ink-faint uppercase tracking-wider">Reps</div>
              <div className="num text-sm font-bold text-ink mt-0.5">{sessionStats.totalReps}</div>
            </div>
          </div>

          {sessionMuscles.length > 0 && (
            <div className="mt-3">
              <div className="text-2xs text-ink-faint uppercase tracking-wider mb-1.5">
                Muscle Groups
              </div>
              <div className="flex flex-wrap gap-1">
                {sessionMuscles.map((m) => (
                  <span
                    key={m}
                    className="px-1.5 py-0.5 rounded text-2xs uppercase tracking-wider font-mono text-ink-dim"
                    style={{ background: "var(--panel-2)", border: "1px solid var(--line)" }}
                  >
                    {m}
                  </span>
                ))}
              </div>
            </div>
          )}

          {parsedPreview.exercises.length > 0 && (
            <div className="mt-3">
              <div className="text-2xs text-ink-faint uppercase tracking-wider mb-1.5">
                Exercises
              </div>
              <div className="divide-y divide-line rounded border border-line">
                {parsedPreview.exercises.map((ex, idx) => {
                  const stat = exerciseStats[ex.normalized];
                  const hitPr =
                    Boolean(stat && stat.bestWeightKg > 0) &&
                    ex.sets.some((s) => {
                      if (s.isWarmup) return false;
                      const kg = toKg(s.weight, s.unit);
                      return (
                        kg > stat!.bestWeightKg ||
                        calculate1RM(kg, s.reps) > stat!.best1RMKg
                      );
                    });
                  return (
                    <div
                      key={idx}
                      className="flex items-center justify-between gap-2 px-2.5 py-2 text-xs"
                      style={{ borderColor: "var(--line-soft)" }}
                    >
                      <span className="font-semibold text-ink truncate">{ex.name}</span>
                      <div className="flex items-center gap-2 shrink-0 num text-2xs text-ink-dim">
                        <span className={ex.sets.length > 0 ? "" : "text-warn font-semibold"}>
                          {ex.sets.length} set{ex.sets.length === 1 ? "" : "s"}
                        </span>
                        {stat?.lastPerformance && (
                          <span className="font-mono text-ink-faint">{stat.lastPerformance}</span>
                        )}
                        {hitPr && (
                          <span className="font-semibold text-accent">PR</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </Dialog>
    </div>
  );
}
