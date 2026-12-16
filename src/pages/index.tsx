import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/router";
import { useIsomorphicLayoutEffect } from "@/lib/motion";
import {
  api,
  type FoodEntry,
  type Summary,
  type Goals,
  type WeightLog,
  type Favorite,
  type RecentFood,
  type Trends,
  type TrendRange,
} from "@/lib/api-client";
import { todayStr, shiftDate, stripEnding } from "@/lib/time-client";
import { createLatestRequest } from "@/lib/latest-request";
import { clearFoodDrafts, clearFoodDraftsUnless } from "@/lib/food-draft";
import {
  clearAllWorkoutDrafts,
  clearWorkoutDraftsUnless,
  clearWorkoutSessionCache,
} from "@/lib/workout-cache";
import {
  clearSnapshot,
  clearSnapshotUnless,
  readSnapshot,
  writeSnapshot,
} from "@/lib/offline-cache";
import {
  addManyToTray,
  addToTray,
  clearTray,
  clearTrayUnless,
  readTray,
  removeFromTray,
  type CopiedItem,
} from "@/lib/copied";
import { ToastProvider, useToast } from "@/components/Toast";
import BottomNav, { type Tab } from "@/components/BottomNav";
import { clearRestTimerStorage, setRestTimerUser, subscribeRestTimerEnd } from "@/components/RestTimer";
import { hasPendingOfflineAiMessage } from "@/lib/ai-media-store";
import AiChatTab, { clearAiChatHistory } from "@/components/AiChatTab";
import FoodTab, { type Meal } from "@/components/FoodTab";
import SettingsTab from "@/components/SettingsTab";
import ShortcutsModal from "@/components/ShortcutsModal";
import WorkoutCard from "@/components/WorkoutCard";
import WorkoutNavigator from "@/components/WorkoutNavigator";
import WorkoutSummaryCard from "@/components/WorkoutSummaryCard";
import WorkoutImportModal from "@/components/WorkoutImportModal";
import DayTransition from "@/components/DayTransition";
import CrossFade from "@/components/CrossFade";
import { DashboardSkeleton } from "@/components/DayLoadingSkeleton";

// The meal a one-tap log lands in follows the clock, not a stale select. Whatever
// this returns is shown on screen before anything is logged, never inferred silently.
function mealForNow(): Meal {
  const h = new Date().getHours();
  if (h < 10) return "breakfast";
  if (h < 15) return "lunch";
  if (h < 21) return "dinner";
  return "snack";
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

export default function Page() {
  return (
    <ToastProvider>
      <Dashboard />
    </ToastProvider>
  );
}

function Dashboard() {
  const router = useRouter();
  const routerRef = useRef(router);
  useIsomorphicLayoutEffect(() => {
    routerRef.current = router;
  });
  const toast = useToast();
  const [ready, setReady] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);

  // Tab and day live in the URL. Android back now walks the tab history instead
  // of exiting the installed app, and the assistant can link to a specific day.
  const tabParam = typeof router.query.tab === "string" ? router.query.tab : null;
  const tab: Tab =
    tabParam === "workout" || tabParam === "ai" || tabParam === "settings" ? tabParam : "food";
  const tabRef = useRef<Tab>(tab);
  useIsomorphicLayoutEffect(() => {
    tabRef.current = tab;
  }, [tab]);
  const [aiStickyMounted, setAiStickyMounted] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const aiMounted = aiStickyMounted || tab === "ai";

  const dParam = typeof router.query.d === "string" ? router.query.d : null;
  const [currentDay, setCurrentDay] = useState(() => todayStr());
  // A day navigator that cannot show its selected day is worse than no
  // navigator. The native date field already prevents future choices; this
  // guards links, bookmarks, and hand-edited URLs as well.
  const date = dParam && isCalendarDate(dParam) && dParam <= currentDay ? dParam : currentDay;

  // Tab and day are pure client state — nothing server-side depends on them
  // on this all-client-component page. router.push/replace still triggers a
  // full Next.js navigation (including an RSC round-trip to the server) for
  // every keystroke of date-switching, which is what left the screen frozen
  // on the old day before anything — even our own loading skeleton — could
  // appear. The native History API updates the URL and stays in sync with
  // useSearchParams() without leaving the client.
  const writeParams = useCallback(
    (next: { tab?: Tab; d?: string }, mode: "push" | "replace" = "push") => {
      const p = new URLSearchParams(window.location.search);
      if (next.tab) p.set("tab", next.tab);
      if (next.d) p.set("d", next.d);
      const url = `/?${p.toString()}`;
      if (mode === "push") {
        void routerRef.current.push(url, undefined, { shallow: true });
      } else {
        void routerRef.current.replace(url, undefined, { shallow: true });
      }
    },
    [],
  );
  const goTab = useCallback(
    (t: Tab) => {
      if (t === "ai" || tabRef.current === "ai") setAiStickyMounted(true);
      writeParams({ tab: t });
    },
    [writeParams],
  );

  useEffect(() => {
    if (router.isReady && dParam !== null && dParam !== date) {
      writeParams({ d: date }, "replace");
    }
  }, [router.isReady, dParam, date, writeParams]);
  const [workoutRefreshKey, setWorkoutRefreshKey] = useState(0);
  // Separate from workoutRefreshKey: that one also bumps on the card's own
  // saves (so the Navigator/Summary follow along while editing), which
  // would make the card reload after every autosave. This one only moves
  // when a workout changed outside the card — AI runs, wake revalidation,
  // imports — and is the trigger WorkoutCard reloads on.
  const [workoutExternalRefreshKey, setWorkoutExternalRefreshKey] = useState(0);
  const [email, setEmail] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [urlCopied, setUrlCopied] = useState(false);
  const [urlRevealed, setUrlRevealed] = useState(false);
  const [origin, setOrigin] = useState("");
  const [showWorkoutImportModal, setShowWorkoutImportModal] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [confirmingRegenerate, setConfirmingRegenerate] = useState(false);

  const [entries, setEntries] = useState<FoodEntry[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loadedDate, setLoadedDate] = useState<string | null>(null);
  const loadedDateRef = useRef<string | null>(null);
  const dayCacheRef = useRef<Map<string, { entries: FoodEntry[]; summary: Summary | null }>>(
    new Map(),
  );

  const [goals, setGoals] = useState<Goals>({ dailyCalories: null, dailyProtein: null, dailyCarbs: null, dailyFat: null, dailyFiber: null, dailySugar: null, dailySodium: null, weightUnit: "kg", timezone: "UTC", sex: null, birthYear: null, heightCm: null });
  const [weightLogs, setWeightLogs] = useState<WeightLog[]>([]);
  const [favorites, setFavorites] = useState<Favorite[]>([]);
  const [recent, setRecent] = useState<RecentFood[]>([]);
  const [trends, setTrends] = useState<Trends | null>(null);
  const [trendsError, setTrendsError] = useState<string | null>(null);
  const [trendRange, setTrendRange] = useState<TrendRange>(7);
  const [trendsOverride, setTrendsOverride] = useState<boolean | null>(null);
  const trendsOpen = trendsOverride ?? tabParam === "trends";

  // Per-day calorie totals behind the week strip, accumulated from every window
  // that has been read. They used to be lifted out of whatever Trends happened
  // to hold, so the moment you navigated past that window the strip stopped
  // reporting — on exactly the days you had gone back to look at.
  const [dayTotals, setDayTotals] = useState<Map<string, { calories: number; count: number }>>(
    () => new Map(),
  );

  // The copy tray. Device state, not a record - see lib/copied.ts.
  const [copied, setCopied] = useState<CopiedItem[]>([]);
  // A clock is useful for today, but it is not evidence of what someone ate on
  // a previous day. Keep confirmed choices by date so a historical log begins
  // with an intentional meal rather than inheriting the current hour.
  const [mealsByDate, setMealsByDate] = useState<Partial<Record<string, Meal>>>({});
  const meal = mealsByDate[date] ?? mealForNow();
  const mealConfirmed = date === currentDay || mealsByDate[date] !== undefined;
  const setMeal = useCallback((next: Meal) => {
    setMealsByDate((previous) => (
      previous[date] === next ? previous : { ...previous, [date]: next }
    ));
  }, [date]);
  const [showAdd, setShowAdd] = useState(false);
  const [exporting, setExporting] = useState<"json" | "csv" | "vault" | null>(null);
  const [lastLoaded, setLastLoaded] = useState<number | null>(null);
  const lastLoadedRef = useRef<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Set to the moment a displayed reading was taken, whenever what is on screen
  // came from the device rather than the server. Null means the screen is live.
  const [staleSince, setStaleSince] = useState<number | null>(null);
  // Set when a day could not be read at all — distinct from a day that is
  // genuinely empty, which the entries list would otherwise claim it was.
  const [dayError, setDayError] = useState<string | null>(null);
  const todayRef = useRef(todayStr());
  const [userId, setUserId] = useState("");
  const userIdRef = useRef<string | null>(null);
  const stripGenRef = useRef(0);
  const urlCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [trendsReloadSeq, setTrendsReloadSeq] = useState(0);
  const trendsLoadedRef = useRef(false);
  const trendsOpenRef = useRef(trendsOpen);
  const prevWeightUnitRef = useRef<string | null>(null);
  const lastRevalidateAtRef = useRef(0);
  useEffect(() => {
    trendsLoadedRef.current = trends !== null;
  }, [trends]);
  useEffect(() => {
    trendsOpenRef.current = trendsOpen;
  }, [trendsOpen]);

  // The bootstrap effect runs once and must not re-run when the day changes, so
  // it reads the current day through a ref rather than closing over it.
  const dateRef = useRef(date);
  useIsomorphicLayoutEffect(() => {
    dateRef.current = date;
  }, [date]);
  const dayReadsRef = useRef<ReturnType<typeof createLatestRequest> | null>(null);
  const getDayReads = useCallback(() => {
    if (!dayReadsRef.current) {
      dayReadsRef.current = createLatestRequest(() => dateRef.current);
    }
    return dayReadsRef.current;
  }, []);
  useEffect(
    () => () => {
      dayReadsRef.current?.invalidate();
      if (urlCopiedTimerRef.current) clearTimeout(urlCopiedTimerRef.current);
    },
    [],
  );

  const refreshTrendsIfNeeded = useCallback(() => {
    if (trendsOpenRef.current || trendsLoadedRef.current) {
      setTrendsReloadSeq((n) => n + 1);
    }
  }, []);

  const handleWeightLogsChange = useCallback(
    (next: WeightLog[]) => {
      setWeightLogs(next);
      refreshTrendsIfNeeded();
    },
    [refreshTrendsIfNeeded],
  );

  const clearLocalCachesForUser = useCallback(() => {
    dayReadsRef.current?.invalidate();
    userIdRef.current = null;
    setUserId("");
    setIsAdmin(false);
    setRestTimerUser("");
    clearRestTimerStorage();
    clearSnapshot();
    clearTray();
    clearFoodDrafts();
    clearWorkoutSessionCache();
    clearAllWorkoutDrafts();
    clearAiChatHistory();
    dayCacheRef.current.clear();
  }, []);

  const redirectToLoginOnUnauthorized = useCallback(() => {
    clearLocalCachesForUser();
    void routerRef.current.replace("/login");
  }, [clearLocalCachesForUser]);

  const refreshQuickAdd = useCallback(async () => {
    try {
      const { favorites: favs, recent: rec } = await api.listFavorites();
      setFavorites(favs);
      setRecent(rec);
    } catch {
      // A new entry remains valid even if the convenience rail cannot refresh.
    }
  }, []);

  // Everything a snapshot needs beyond the day itself, held in a ref so that
  // writing one does not change `loadDay`'s identity — which would re-run the
  // day-loading effect every time a favorite changed.
  const auxRef = useRef({ email, goals, favorites, recent, weightLogs });
  useEffect(() => {
    auxRef.current = { email, goals, favorites, recent, weightLogs };
  }, [email, goals, favorites, recent, weightLogs]);
  useEffect(() => {
    lastLoadedRef.current = lastLoaded;
  }, [lastLoaded]);

  const setDaySnapshot = useCallback(
    (d: string, dayEntries: FoodEntry[], sum: Summary | null) => {
      const userId = userIdRef.current;
      // One slot, and it holds today. Letting a glance at last Tuesday overwrite
      // it would mean the next offline launch could not show the current day,
      // which is the only thing the offline launch is for.
      if (!userId || d !== todayStr()) return;
      dayCacheRef.current.set(d, { entries: dayEntries, summary: sum });
      const aux = auxRef.current;
      writeSnapshot({
        userId,
        email: aux.email,
        date: d,
        at: Date.now(),
        entries: dayEntries,
        summary: sum,
        goals: aux.goals,
        favorites: aux.favorites,
        recent: aux.recent,
        weightLogs: aux.weightLogs,
      });
    },
    [],
  );

  // A day's totals belong to the strip as much as to the readout, so both are
  // written from one place - otherwise logging on a past day moves the figure
  // above and leaves that day's bar reporting the total it had on load.
  const applySummary = useCallback((d: string, sum: Summary | null) => {
    setSummary(sum);
    if (sum) {
      setDayTotals((prev) =>
        new Map(prev).set(d, { calories: sum.total.calories, count: sum.total.count }),
      );
    }
  }, []);

  const setDate = useCallback(
    (d: string) => {
      const cached = dayCacheRef.current.get(d);
      if (cached) {
        setEntries(cached.entries);
        applySummary(d, cached.summary);
        loadedDateRef.current = d;
        setLoadedDate(d);
        setDayError(null);
      }
      writeParams({ d });
    },
    [writeParams, applySummary],
  );

  const loadDay = useCallback(async (d: string) => {
    const cached = dayCacheRef.current.get(d);
    if (cached && loadedDateRef.current !== d) {
      setEntries(cached.entries);
      applySummary(d, cached.summary);
      loadedDateRef.current = d;
      setLoadedDate(d);
      setDayError(null);
    }
    await getDayReads().run(d,
      () => Promise.all([api.listEntries(d), api.summary(d)]),
      ([{ entries: rows }, sum]) => {
        dayCacheRef.current.set(d, { entries: rows, summary: sum });
        setEntries(rows);
        applySummary(d, sum);
        loadedDateRef.current = d;
        setLoadedDate(d);
        lastLoadedRef.current = Date.now();
        setLastLoaded(lastLoadedRef.current);
        setStaleSince(null);
        setDayError(null);
        setDaySnapshot(d, rows, sum);
      },
      (error) => {
        const status = (error as { status?: number } | null)?.status;
        if (status === 401 || status === 403) {
          redirectToLoginOnUnauthorized();
          return;
        }
        // A same-day refresh failure preserves the reading and labels it stale.
        if (loadedDateRef.current === d && lastLoadedRef.current !== null) {
          setStaleSince(lastLoadedRef.current);
          return;
        }
        const snap = readSnapshot();
        if (snap && snap.date === d && snap.userId === userIdRef.current) {
          setEntries(snap.entries);
          applySummary(d, snap.summary);
          lastLoadedRef.current = snap.at;
          setLastLoaded(snap.at);
          setStaleSince(snap.at);
          setDayError(null);
        } else {
          setEntries([]);
          setSummary(null);
          lastLoadedRef.current = null;
          setLastLoaded(null);
          setStaleSince(null);
          setDayError(error instanceof Error ? error.message : "Could not load this day");
        }
        loadedDateRef.current = d;
        setLoadedDate(d);
      },
    );
  }, [getDayReads, applySummary, setDaySnapshot, redirectToLoginOnUnauthorized]);

  const mergeDayTotals = useCallback(
    (rows: { date: string; calories: number; count: number }[]) => {
      setDayTotals((prev) => {
        const next = new Map(prev);
        for (const r of rows) next.set(r.date, { calories: r.calories, count: r.count });
        return next;
      });
    },
    [],
  );

  /** The seven days the strip is currently showing, whenever they change. */
  const loadStrip = useCallback(
    async (end: string) => {
      const gen = ++stripGenRef.current;
      const activeUser = userIdRef.current;
      const { nutrition } = await api.dayTotals(shiftDate(end, -6), end);
      if (stripGenRef.current !== gen || userIdRef.current !== activeUser) return;
      mergeDayTotals(nutrition);

      // Prefetch only the immediately adjacent days around the active date so
      // background wakes stay gentle on mobile networks and Lambda concurrency.
      const today = todayStr();
      const neighbors = [shiftDate(dateRef.current, -1), shiftDate(dateRef.current, 1)].filter(
        (d) => d <= today && !dayCacheRef.current.has(d),
      );
      for (const d of neighbors) {
        try {
          const [{ entries: rows }, sum] = await Promise.all([
            api.listEntries(d),
            api.summary(d),
          ]);
          if (stripGenRef.current !== gen || userIdRef.current !== activeUser) return;
          dayCacheRef.current.set(d, { entries: rows, summary: sum });
        } catch {
          // Non-fatal prefetch
        }
      }
    },
    [mergeDayTotals],
  );

  const retryTrends = useCallback(() => {
    setTrendsReloadSeq((n) => n + 1);
  }, []);

  const toggleTrends = useCallback(() => {
    setTrendsOverride((prev) => !(prev ?? tabParam === "trends"));
  }, [tabParam]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [{ user }, { goals: g }, { logs }, { favorites: favs, recent: rec }, { apiKey: key }] =
          await Promise.all([api.me(), api.getGoals(), api.listWeight(), api.listFavorites(), api.getApiKey()]);
        if (cancelled) return;
        userIdRef.current = user.id;
        setUserId(user.id);
        setRestTimerUser(user.id);
        setIsAdmin(Boolean(user.isAdmin));
        // A phone gets handed around. Anything stored for a different account
        // goes before this session can render a byte of it.
        clearSnapshotUnless(user.id);
        clearTrayUnless(user.id);
        clearFoodDraftsUnless(user.id);
        clearWorkoutSessionCache();
        clearWorkoutDraftsUnless(user.id);
        setCopied(readTray(user.id));
        setEmail(user.email);

        let effectiveGoals = g;
        const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (browserTz && browserTz !== g.timezone) {
          try {
            const { goals: u } = await api.saveGoals({ timezone: browserTz });
            if (cancelled) return;
            effectiveGoals = u;
          } catch {
            // Non-fatal — keep server goals
          }
        }
        prevWeightUnitRef.current = effectiveGoals.weightUnit;
        setGoals(effectiveGoals);
        setWeightLogs(logs);
        setFavorites(favs);
        setRecent(rec);
        setApiKey(key);
        setOrigin(window.location.origin);
        setReady(true);

        hasPendingOfflineAiMessage(user.id)
          .then((hasOffline) => {
            if (!cancelled && hasOffline) setAiStickyMounted(true);
          })
          .catch(() => {});
        api
          .getAiChat()
          .then((chat) => {
            if (!cancelled && chat.activeRun) setAiStickyMounted(true);
          })
          .catch(() => {});
      } catch (e) {
        if (cancelled) return;
        // Only an auth failure means "log in again". A transient network error
        // previously produced a login screen, implying data loss that had not
        // happened — and the login would have failed too.
        const status = (e as { status?: number } | null)?.status;
        if (status === 401 || status === 403) {
          redirectToLoginOnUnauthorized();
          return;
        }

        // Offline. The installed app used to stop here at a dead end; show the
        // last reading this device took instead, stamped with when it was taken
        // and never presented as current.
        const snap = readSnapshot();
        if (snap) {
          userIdRef.current = snap.userId;
          setUserId(snap.userId);
          setRestTimerUser(snap.userId);
          clearFoodDraftsUnless(snap.userId);
          clearWorkoutSessionCache();
          clearWorkoutDraftsUnless(snap.userId);
          setEmail(snap.email);
          prevWeightUnitRef.current = snap.goals.weightUnit;
          setGoals(snap.goals);
          setFavorites(snap.favorites);
          setRecent(snap.recent);
          setWeightLogs(snap.weightLogs ?? []);
          setCopied(readTray(snap.userId));
          // Only if it is the day being asked for. Painting yesterday's figures
          // under today's heading for one frame is exactly the lie this whole
          // path exists to avoid.
          if (snap.date === dateRef.current) {
            setEntries(snap.entries);
            loadedDateRef.current = snap.date;
            setLoadedDate(snap.date);
            applySummary(snap.date, snap.summary);
            setLastLoaded(snap.at);
            setStaleSince(snap.at);
          }
          setOrigin(window.location.origin);
          setReady(true);
        } else {
          setLoadError(e instanceof Error ? e.message : "Could not reach the server");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applySummary, redirectToLoginOnUnauthorized]);

  useEffect(() => {
    if (!ready) return;
    if (prevWeightUnitRef.current && prevWeightUnitRef.current !== goals.weightUnit) {
      prevWeightUnitRef.current = goals.weightUnit;
      void api.listWeight().then(({ logs }) => setWeightLogs(logs)).catch(() => {});
      refreshTrendsIfNeeded();
      setWorkoutRefreshKey((k) => k + 1);
    } else {
      prevWeightUnitRef.current = goals.weightUnit;
    }
  }, [ready, goals.weightUnit, refreshTrendsIfNeeded]);

  useEffect(() => {
    if (!ready) return;
    return subscribeRestTimerEnd(() => {
      if (tabRef.current !== "workout") {
        toast("Rest timer finished", "info", {
          label: "Workout",
          onAct: async () => goTab("workout"),
        });
      }
    });
  }, [ready, goTab, toast]);

  useEffect(() => {
    if (!ready || tab !== "food") return;
    void loadDay(date);
  }, [ready, tab, date, loadDay]);

  // The strip reads its own window. Seven days is a small query, and it is the
  // only thing that makes the bars true for a day reached by navigating back.
  const stripEnd = stripEnding(date, todayStr());
  useEffect(() => {
    if (ready && tab === "food") loadStrip(stripEnd).catch(() => {});
  }, [ready, tab, stripEnd, loadStrip]);

  useEffect(() => {
    if (!ready || (!trendsOpen && tabParam !== "trends" && trendsReloadSeq === 0)) return;
    let cancelled = false;
    api
      .getTrends(trendRange)
      .then((t) => {
        if (cancelled) return;
        setTrends(t);
        mergeDayTotals(t.nutrition);
        setTrendsError(null);
      })
      .catch((e) => {
        if (cancelled) return;
        setTrendsError(e instanceof Error ? e.message : "Could not load trends");
      });
    return () => {
      cancelled = true;
    };
  }, [ready, trendsOpen, tabParam, trendRange, trendsReloadSeq, mergeDayTotals]);

  const rollMidnightIfNeeded = useCallback((): { now: string; rolled: boolean; activeDate: string } => {
    const now = todayStr();
    const curDate = dateRef.current;
    if (now !== todayRef.current) {
      const wasOnToday = curDate === todayRef.current;
      todayRef.current = now;
      setCurrentDay(now);
      if (wasOnToday) {
        writeParams({ d: now }, "replace");
        return { now, rolled: true, activeDate: now };
      }
      return { now, rolled: true, activeDate: curDate };
    }
    return { now, rolled: false, activeDate: curDate };
  }, [writeParams]);

  // An installed PWA is not remounted when it comes back from the background, so
  // without this the screen keeps showing whatever it loaded hours ago — including
  // a day that an AI assistant has since written to. Revalidate whenever we become visible,
  // and roll the date forward if we slept through midnight while sitting on today.
  const revalidate = useCallback(async (force = false) => {
    const nowMs = Date.now();
    if (!force && nowMs - lastRevalidateAtRef.current < 1500) {
      return;
    }
    lastRevalidateAtRef.current = nowMs;

    setRefreshing(true);
    try {
      const { now, rolled, activeDate } = rollMidnightIfNeeded();
      for (const cachedDate of [...dayCacheRef.current.keys()]) {
        if (cachedDate !== activeDate) {
          dayCacheRef.current.delete(cachedDate);
        }
      }
      clearWorkoutSessionCache();

      // The shared collections refresh on wake no matter which tab is up.
      // They used to be fetched only for the visible tab (favorites/weight
      // on Food, goals alone on AI/Workout), so returning to Food after
      // backgrounding on another tab showed fresh entries over stale
      // favorites, weight, and connector key.
      if (tab === "food" && !rolled) {
        await loadDay(activeDate);
      }

      const [{ favorites: favs, recent: rec }, { goals: g }, { logs }, { apiKey: key }] =
        await Promise.all([api.listFavorites(), api.getGoals(), api.listWeight(), api.getApiKey()]);
      setFavorites(favs);
      setRecent(rec);
      setGoals(g);
      setWeightLogs(logs);
      setApiKey(key);

      if (tab === "food") {
        loadStrip(stripEnding(activeDate, now)).catch(() => {});
        if (trendsOpen || trendsLoadedRef.current) {
          api
            .getTrends(trendRange)
            .then((t) => {
              setTrends(t);
              mergeDayTotals(t.nutrition);
              setTrendsError(null);
            })
            .catch((e) => {
              setTrendsError(e instanceof Error ? e.message : "Could not load trends");
            });
        }
      } else if (tab === "workout") {
        setWorkoutRefreshKey((k) => k + 1);
        setWorkoutExternalRefreshKey((k) => k + 1);
      }
      // AI tab: the chat reconciles its own messages and settings on wake
      // and visibility; the shared collections above cover the Dashboard
      // state it can mutate (goals, weight, favorites).
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (status === 401 || status === 403) {
        redirectToLoginOnUnauthorized();
      }
      // A failed background refresh must not replace the data already on screen.
    } finally {
      setRefreshing(false);
    }
  }, [tab, rollMidnightIfNeeded, loadDay, loadStrip, mergeDayTotals, trendRange, trendsOpen, redirectToLoginOnUnauthorized]);

  useEffect(() => {
    if (!ready) return;
    function onWake() {
      if (document.visibilityState === "visible") void revalidate();
    }
    function onOnline() {
      void revalidate(true);
    }
    const midnightTimer = setInterval(() => {
      rollMidnightIfNeeded();
    }, 60_000);
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    window.addEventListener("pageshow", onWake);
    // The network coming back is the one event that makes a stale screen
    // fixable without the user doing anything.
    window.addEventListener("online", onOnline);
    return () => {
      clearInterval(midnightTimer);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("pageshow", onWake);
      window.removeEventListener("online", onOnline);
    };
  }, [ready, revalidate, rollMidnightIfNeeded]);

  /** An entry as the tray stores it, so one row and a whole meal agree. */
  function asCopy(e: FoodEntry) {
    return {
      name: e.name,
      calories: e.calories,
      protein: e.protein,
      carbs: e.carbs,
      fat: e.fat,
      fiber: e.fiber,
      sugar: e.sugar,
      sodium: e.sodium,
      mealType: e.mealType,
      productId: e.productId ?? null,
      quantity: e.quantity ?? null,
      quantityUnit: e.quantityUnit ?? null,
      fromDate: date,
    };
  }

  // Copying writes nothing to the log. It opens Add food with the row loaded,
  // where the amount can be changed before anything is recorded — because
  // eating the same thing twice rarely means eating the same amount of it.
  function copyEntry(e: FoodEntry) {
    const userId = userIdRef.current;
    if (!userId) return;
    setCopied(addToTray(userId, asCopy(e)));
    setShowAdd(true);
    toast(`Copied ${e.name} — set the amount in Add food`, "info");
  }

  function copyMeal(m: Meal, items: FoodEntry[]) {
    const uid = userIdRef.current;
    if (!uid || items.length === 0) return;
    setCopied(addManyToTray(uid, items.map(asCopy)));
    setShowAdd(true);
    toast(`Copied ${items.length} ${m} ${items.length === 1 ? "entry" : "entries"}`, "info");
  }

  async function clearMeal(m: Meal, items: FoodEntry[]) {
    if (items.length === 0) return;
    const targetDate = date;
    const doomed = [...items];
    dayCacheRef.current.delete(targetDate);
    try {
      for (const item of doomed) {
        await api.deleteEntry(item.id);
      }
      if (dateRef.current === targetDate) {
        await loadDay(targetDate);
      }
      void loadStrip(stripEnding(targetDate, todayStr()));
      refreshTrendsIfNeeded();
      toast(
        `Cleared ${m} (${doomed.length} ${doomed.length === 1 ? "entry" : "entries"})`,
        "info",
        {
          label: "Undo",
          onAct: async () => {
            for (const item of doomed) {
              await api.createEntry({
                name: item.name,
                calories: item.calories,
                protein: item.protein,
                carbs: item.carbs,
                fat: item.fat,
                fiber: item.fiber,
                sugar: item.sugar,
                sodium: item.sodium,
                mealType: item.mealType,
                consumedAt: item.consumedAt,
                productId: item.productId,
                quantity: item.quantity,
                quantityUnit: item.quantityUnit,
                // Restoring a row is not authoring one: the entry goes back
                // with the front door that originally wrote it.
                source: item.source,
              });
            }
            dayCacheRef.current.delete(targetDate);
            if (dateRef.current === targetDate) {
              await loadDay(targetDate);
            }
            void loadStrip(stripEnding(targetDate, todayStr()));
            refreshTrendsIfNeeded();
          },
        },
      );
    } catch (e) {
      if (dateRef.current === targetDate) void loadDay(targetDate);
      toast(e instanceof Error ? e.message : "Could not clear meal", "error");
    }
  }

  function dropCopy(key: string) {
    const userId = userIdRef.current;
    if (!userId) return;
    setCopied(removeFromTray(userId, key));
  }

  async function removeEntry(id: string) {
    const targetDate = date;
    const doomed = entries.find((e) => e.id === id);
    dayCacheRef.current.delete(targetDate);
    try {
      await api.deleteEntry(id);
      if (dateRef.current === targetDate) {
        await loadDay(targetDate);
      }
      void loadStrip(stripEnding(targetDate, todayStr()));
      refreshTrendsIfNeeded();
      toast(
        `Deleted ${doomed?.name ?? "entry"}`,
        "info",
        doomed
          ? {
              label: "Undo",
              onAct: () => {
                // Re-created rather than restored; the row returns with a new id.
                return api
                  .createEntry({
                    name: doomed.name,
                    calories: doomed.calories,
                    protein: doomed.protein,
                    carbs: doomed.carbs,
                    fat: doomed.fat,
                    fiber: doomed.fiber,
                    sugar: doomed.sugar,
                    sodium: doomed.sodium,
                    mealType: doomed.mealType,
                    consumedAt: doomed.consumedAt,
                    productId: doomed.productId,
                    quantity: doomed.quantity,
                    quantityUnit: doomed.quantityUnit,
                    source: doomed.source,
                  })
                  .then(() => {
                    dayCacheRef.current.delete(targetDate);
                    void loadStrip(stripEnding(targetDate, todayStr()));
                    refreshTrendsIfNeeded();
                    if (dateRef.current === targetDate) {
                      return loadDay(targetDate);
                    }
                  });
              },
            }
          : undefined,
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not delete entry", "error");
    }
  }

  function updateEntry(updated: FoodEntry) {
    if (date !== dateRef.current) return;
    dayCacheRef.current.delete(date);
    setEntries((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
    // Use the same guarded read as navigation, including the offline snapshot.
    void loadDay(date);
    void refreshQuickAdd();
    refreshTrendsIfNeeded();
  }

  const mcpUrl = apiKey ? `${origin}/api/mcp?key=${apiKey}` : "";
  const displayedMcpUrl = urlRevealed && mcpUrl
    ? mcpUrl
    : mcpUrl
      ? `${origin}/api/mcp?key=••••••••`
      : "…";

  // `<a download>` gave no signal of any kind when it failed — and it can fail
  // for several reasons that look identical from the outside: an expired
  // session, an installed PWA that will not start a download from a standalone
  // window, or a server error. Fetching it means a failure has a message.
  async function downloadExport(format: "json" | "csv" | "vault") {
    setExporting(format);
    try {
      const endpoint =
        format === "vault"
          ? "/api/workouts/export?format=markdown"
          : `/api/export?format=${format}`;
      const res = await fetch(endpoint, { credentials: "same-origin" });
      if (!res.ok) {
        throw new Error(
          res.status === 401 ? "Your session expired — sign in again" : `Export failed (${res.status})`,
        );
      }
      const blob = await res.blob();
      if (blob.size === 0) throw new Error("The server returned an empty file");

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download =
        format === "vault"
          ? `workouts-vault-${todayStr()}.md`
          : `diet-export-${todayStr()}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Revoke asynchronously; 30s accommodates slower Android/iOS PWA download managers.
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      toast(`Exported ${(blob.size / 1024).toFixed(1)} kB`);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Export failed", "error");
    } finally {
      setExporting(null);
    }
  }

  async function copyUrl() {
    // `navigator.clipboard` is undefined on a plain-HTTP origin, which is exactly
    // how this app gets self-hosted on a LAN. Unguarded, Copy did nothing at all
    // and said nothing about it; the URL is selectable in the field either way.
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(mcpUrl);
      setUrlCopied(true);
      toast("Connector URL copied");
      if (urlCopiedTimerRef.current) clearTimeout(urlCopiedTimerRef.current);
      urlCopiedTimerRef.current = setTimeout(() => {
        urlCopiedTimerRef.current = null;
        setUrlCopied(false);
      }, 2000);
    } catch {
      setUrlRevealed(true);
      toast("Could not copy — select the URL above and copy it manually", "error");
    }
  }

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      if ((e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "t" || e.key === "T") && (tab === "food" || tab === "workout")) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setDate(shiftDate(date, -1));
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          if (date < todayStr()) {
            setDate(shiftDate(date, 1));
          }
        } else {
          e.preventDefault();
          setDate(todayStr());
        }
      } else if (e.key === "n" || e.key === "N" || e.key === "/") {
        e.preventDefault();
        if (tab !== "food") {
          goTab("food");
        }
        setShowAdd((prev) => !prev);
      } else if (e.key === "1") {
        e.preventDefault();
        goTab("food");
      } else if (e.key === "2") {
        e.preventDefault();
        goTab("workout");
      } else if (e.key === "3") {
        e.preventDefault();
        goTab("ai");
      } else if (e.key === "4") {
        e.preventDefault();
        goTab("settings");
      } else if (e.key === "?") {
        e.preventDefault();
        setShowShortcuts((s) => !s);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [date, tab, setDate, goTab]);

  async function regenerateKey() {
    setConfirmingRegenerate(false);
    try {
      const { apiKey: newKey } = await api.regenerateApiKey();
      setApiKey(newKey);
      toast("New key generated", "info");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not regenerate the key", "error");
    }
  }

  async function logout() {
    // Before the request, so a failed logout still leaves nothing readable on
    // the device.
    clearLocalCachesForUser();
    try {
      await api.logout();
    } catch {
      // The cookie may already be gone, or the network may be down. Either way
      // the user asked to leave, so leave — /login re-checks the session.
    }
    void routerRef.current.replace("/login");
  }

  if (!ready && loadError) {
    return (
      <main className="flex min-h-safe items-center justify-center p-3">
        <div className="panel w-full max-w-sm p-3 text-center">
          <p className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">
            Cannot reach the server
          </p>
          <p className="mt-1 text-xs text-ink-faint">{loadError}</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="btn btn-primary mt-3 w-full"
          >
            Retry
          </button>
        </div>
      </main>
    );
  }

  // Cross-faded, not just swapped: the skeleton (same shell and column the
  // ready tree below uses — nav, width, padding, so nothing shifts) settles
  // into the real page instead of the account fetch resolving as a hard cut.
  const content = !ready ? (
    <div className={`mx-auto max-w-2xl px-3 pt-3 ${tab === "ai" ? "pb-24" : "pb-32"}`}>
      <DashboardSkeleton date={date} />
      <BottomNav active={tab} onChange={goTab} aiBusy={aiBusy} />
    </div>
  ) : (
    <div className={`mx-auto max-w-2xl px-3 pt-3 ${tab === "ai" ? "pb-24" : "pb-32"}`}>
      <div className="motion-view">
      <CrossFade transitionKey={tab === "ai" ? "ai-placeholder" : tab} classPrefix="motion-tab-fade" timeoutMs={280}>
      {tab === "food" && (
        <FoodTab
          date={date}
          setDate={setDate}
          goTab={goTab}
          goals={goals}
          weightLogs={weightLogs}
          onWeightLogsChange={handleWeightLogsChange}
          entries={entries}
          summary={summary}
          loadedDate={loadedDate}
          dayError={dayError}
          staleSince={staleSince}
          refreshing={refreshing}
          lastLoaded={lastLoaded}
          revalidate={revalidate}
          loadDay={(d) => {
            refreshTrendsIfNeeded();
            return loadDay(d);
          }}
          updateEntry={updateEntry}
          removeEntry={removeEntry}
          copyEntry={copyEntry}
          copyMeal={copyMeal}
          clearMeal={clearMeal}
          stripEnd={stripEnd}
          dayTotals={dayTotals}
          meal={meal}
          mealConfirmed={mealConfirmed}
          setMeal={setMeal}
          showAdd={showAdd}
          setShowAdd={setShowAdd}
          userId={userId}
          favorites={favorites}
          recent={recent}
          copied={copied}
          dropCopy={dropCopy}
          onQuickAddDataChanged={refreshQuickAdd}
          trends={trends}
          trendsError={trendsError}
          trendRange={trendRange}
          setTrendRange={setTrendRange}
          trendsOpen={trendsOpen}
          toggleTrends={toggleTrends}
          retryTrends={retryTrends}
          onOpenShortcuts={() => setShowShortcuts(true)}
        />
      )}

      {tab === "workout" && (
        <>
          <WorkoutNavigator
            userId={userId}
            currentDate={date}
            onSelectDate={setDate}
            todayDate={todayStr()}
            refreshTrigger={workoutRefreshKey}
          />

          <DayTransition transitionKey={`workout:${date}`}>
            <WorkoutCard
              key={date}
              userId={userId}
              date={date}
              weightUnit={goals.weightUnit || "kg"}
              onToast={(m) => toast(m)}
              onWorkoutSaved={() => setWorkoutRefreshKey((k) => k + 1)}
              refreshTrigger={workoutExternalRefreshKey}
            />
          </DayTransition>

          <div className="mt-3">
            <WorkoutSummaryCard
              weightUnit={goals.weightUnit || "kg"}
              refreshTrigger={workoutRefreshKey}
            />
          </div>
        </>
      )}

      {tab === "settings" && (
        <SettingsTab
          email={email}
          goals={goals}
          setGoals={setGoals}
          latestWeight={weightLogs.length ? weightLogs[weightLogs.length - 1].weight : null}
          mcpUrl={mcpUrl}
          displayedMcpUrl={displayedMcpUrl}
          urlRevealed={urlRevealed}
          setUrlRevealed={setUrlRevealed}
          copyUrl={copyUrl}
          urlCopied={urlCopied}
          regenerateKey={regenerateKey}
          confirmingRegenerate={confirmingRegenerate}
          setConfirmingRegenerate={setConfirmingRegenerate}
          exporting={exporting}
          downloadExport={downloadExport}
          onOpenWorkoutImport={() => setShowWorkoutImportModal(true)}
          onOpenShortcuts={() => setShowShortcuts(true)}
          logout={logout}
          isAdmin={isAdmin}
        />
      )}
      </CrossFade>

      {aiMounted && (
        <div className={tab === "ai" ? "block" : "hidden"} aria-hidden={tab !== "ai"}>
          <AiChatTab
            key={userId || "anon"}
            userId={userId}
            date={date}
            isVisible={tab === "ai"}
            onOpenSettings={() => goTab("settings")}
            onBusyChange={setAiBusy}
            onBackgroundComplete={(summaryText) => {
              toast(summaryText, "info", {
                label: "View",
                onAct: async () => goTab("ai"),
              });
            }}
            onMutated={(flags) => {
              if (flags.food) {
                dayCacheRef.current.clear();
                void loadDay(dateRef.current);
                void refreshQuickAdd();
                void loadStrip(stripEnding(dateRef.current, todayStr()));
                refreshTrendsIfNeeded();
              }
              if (flags.workout) {
                clearWorkoutSessionCache();
                setWorkoutRefreshKey((k) => k + 1);
                setWorkoutExternalRefreshKey((k) => k + 1);
              }
              if (flags.goals) {
                void api.getGoals().then(({ goals: g }) => setGoals(g)).catch(() => {});
              }
              if (flags.weight) {
                void api.listWeight().then(({ logs }) => setWeightLogs(logs)).catch(() => {});
                refreshTrendsIfNeeded();
              }
            }}
          />
        </div>
      )}
      </div>

      {/* Always rendered (not gated on showWorkoutImportModal) so closing it
          animates out — conditionally mounting would remove Dialog from the
          tree before it gets a frame to exit. */}
      <WorkoutImportModal
        open={showWorkoutImportModal}
        weightUnit={goals.weightUnit || "kg"}
        onClose={() => setShowWorkoutImportModal(false)}
        onSuccess={(count) => {
          toast(`Successfully imported ${count} workout${count === 1 ? "" : "s"}`);
          setShowWorkoutImportModal(false);
          clearWorkoutSessionCache();
          setWorkoutRefreshKey((k) => k + 1);
          setWorkoutExternalRefreshKey((k) => k + 1);
        }}
      />

      <ShortcutsModal
        isOpen={showShortcuts}
        onClose={() => setShowShortcuts(false)}
      />

      <BottomNav active={tab} onChange={goTab} aiBusy={aiBusy} />
    </div>
  );

  return <CrossFade transitionKey={ready ? "ready" : "loading"}>{content}</CrossFade>;
}
