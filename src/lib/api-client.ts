import { type AiProvider } from "./ai-models";
import { bumpDataVersion } from "./data-version";
import { type MuscleRegionId } from "./muscle-regions";
import { type QuantityUnit, type ServingUnit, type WeightUnit } from "./units";
// Thin fetch wrapper for the browser UI. Relies on the httpOnly auth cookie
// (sent automatically for same-origin requests), so no token handling here.

export type Meal = "breakfast" | "lunch" | "dinner" | "snack";
export const MEALS: readonly Meal[] = ["breakfast", "lunch", "dinner", "snack"];

export interface FoodEntry {
  id: string;
  name: string;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  sodium: number;
  mealType: Meal;
  productId?: string | null;
  quantity?: number | null;
  quantityUnit?: QuantityUnit | null;
  /** Which front door wrote this row: the screen, the assistant, or an import. */
  source?: "ui" | "mcp" | "import";
  consumedAt: string;
  createdAt: string;
}

export interface Totals {
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  sodium: number;
  count: number;
}

export interface Summary {
  date: string;
  total: Totals;
  byMeal: Record<string, Totals>;
}

export interface Goals {
  dailyCalories: number | null;
  dailyProtein: number | null;
  dailyCarbs: number | null;
  dailyFat: number | null;
  dailyFiber: number | null;
  dailySugar: number | null;
  dailySodium: number | null;
  weightUnit: WeightUnit;
  timezone: string;
  sex: "male" | "female" | null;
  birthYear: number | null;
  heightCm: number | null;
}

export interface WeightLog {
  id: string;
  /** The reading in the account's display unit. Storage is canonical kg. */
  weight: number;
  weightKg: number;
  /** The unit it was originally entered in, which may differ from the display. */
  enteredUnit: WeightUnit;
  loggedAt: string;
  createdAt: string;
}

export interface FoodMacros {
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  sodium: number;
}

export interface Favorite extends FoodMacros {
  id: string;
  name: string;
  mealType?: string;
  createdAt: string;
}

export interface RecentFood extends FoodMacros {
  name: string;
  /** The meal it was last eaten at. */
  mealType: string;
  /** Times eaten in the 30-day window. */
  count: number;
  /** ISO timestamp of the most recent time. */
  lastAt: string;
  /** Occurrences per meal slot, for meal-affinity ranking on the client. */
  byMeal: Record<string, number>;
  // Provenance from the most recent occurrence, so re-logging is not anonymous.
  productId?: string | null;
  quantity?: number | null;
  quantityUnit?: QuantityUnit | null;
}

export interface FoodSearchResult extends FoodMacros {
  name: string;
}

// Reference nutrition data, stored per 100 g/ml.
export interface Product extends FoodMacros {
  id: string;
  name: string;
  brand: string | null;
  barcode: string | null;
  basis: "100g" | "100ml";
  servingSize: number | null;
  servingUnit: ServingUnit | null;
  source: string;
  createdAt: string;
  updatedAt: string;
}

export type ProductInput = Omit<
  Product,
  "id" | "source" | "createdAt" | "updatedAt"
> & { brand?: string | null; barcode?: string | null; servingSize?: number | null; servingUnit?: ServingUnit | null };

export interface TrendDay {
  date: string;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  sodium: number;
  count: number;
}

export type MealTotals = Record<Meal, { calories: number; count: number }>;

/** The presets the range control offers. `all` starts at the first record. */
export type TrendRange = 7 | 30 | 90 | "all";

export interface Trends {
  /** The width of the window that was served, which `all` only resolves at read time. */
  days: number;
  from: string;
  to: string;
  nutrition: TrendDay[];
  weight: { date: string; value: number }[];
  /** Range totals per meal, for the distribution of when calories land. */
  meals: MealTotals;
}

/** An error `fetch` never reached the server with. */
export interface NetworkError extends Error {
  status?: number;
  offline?: boolean;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    });
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === "AbortError") {
      throw caught;
    }
    if (caught instanceof Error && caught.name === "AbortError") {
      throw caught;
    }
    // `fetch` rejects with a bare "Failed to fetch", which every write path was
    // showing the user verbatim. Say what actually happened, and mark it so the
    // caller can tell "nothing was saved" from "the server said no".
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    const reach = offline ? "You are offline" : "Could not reach the server";
    // A failed write has a second fact to report; a failed read does not.
    const write = Boolean(init?.method) && init!.method !== "GET";
    const err = new Error(
      write ? `${reach} — nothing was saved` : reach,
    ) as NetworkError;
    err.status = 0;
    err.offline = offline;
    throw err;
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      // ignore non-JSON error bodies
    }
    // Carry the status so callers can distinguish "log in again" (401/403)
    // from "the network is flaky", which must not look like being signed out.
    const err = new Error(message) as NetworkError;
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) {
    return undefined as T;
  }
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    const err = new Error(`Unexpected response from server (${res.status})`) as NetworkError;
    err.status = res.status;
    throw err;
  }
}

export const api = {
  me: () => request<{ user: { id: string; email: string; timezone?: string; weightUnit?: string; isAdmin?: boolean } }>("/api/auth/me"),
  login: (email: string, password: string) =>
    request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  registrationStatus: () =>
    request<{ open: boolean; inviteRequired: boolean }>("/api/auth/register"),
  register: (email: string, password: string, inviteCode?: string) =>
    request("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password, ...(inviteCode ? { inviteCode } : {}) }),
    }),
  logout: () => request("/api/auth/logout", { method: "POST" }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: true; token?: string }>("/api/auth/password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  getApiKey: () => request<{ apiKey: string }>("/api/auth/apikey"),
  regenerateApiKey: () =>
    request<{ apiKey: string }>("/api/auth/apikey", { method: "POST" }),

  listEntries: (date: string) =>
    request<{ entries: FoodEntry[] }>(`/api/entries?date=${date}`),
  createEntry: (data: Partial<FoodEntry>) =>
    request<{ entry: FoodEntry }>("/api/entries", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updateEntry: (id: string, data: Partial<FoodEntry>) =>
    request<{ entry: FoodEntry }>(`/api/entries/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteEntry: (id: string) =>
    request(`/api/entries/${id}`, { method: "DELETE" }),
  summary: (date: string) => request<Summary>(`/api/summary?date=${date}`),

  getGoals: () => request<{ goals: Goals }>("/api/goals"),
  saveGoals: (data: Partial<Goals>) =>
    request<{ goals: Goals }>("/api/goals", {
      method: "PUT",
      body: JSON.stringify(data),
    }),

  listWeight: () => request<{ logs: WeightLog[]; unit: WeightUnit }>("/api/weight"),
  logWeight: (weight: number, loggedAt?: string, unit?: WeightUnit) =>
    request<{ log: WeightLog; unit: WeightUnit }>("/api/weight", {
      method: "POST",
      body: JSON.stringify({ weight, loggedAt, unit }),
    }),
  deleteWeight: (id: string) =>
    request(`/api/weight/${id}`, { method: "DELETE" }),

  listFavorites: () =>
    request<{ favorites: Favorite[]; recent: RecentFood[] }>("/api/favorites"),
  saveFavorite: (data: Omit<Favorite, "id" | "createdAt">) =>
    request<{ favorite: Favorite }>("/api/favorites", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  deleteFavorite: (id: string) =>
    request(`/api/favorites/${id}`, { method: "DELETE" }),

  getTrends: (range: TrendRange) =>
    request<Trends>(`/api/trends?days=${range}`),

  /**
   * Per-day totals for a named window. The week strip used to read these out of
   * whatever Trends happened to have loaded, so every day older than that
   * window rendered without its bar — a strip that reported nothing for exactly
   * the days you had navigated back to look at.
   */
  dayTotals: (from: string, to: string) =>
    request<Trends>(`/api/trends?from=${from}&to=${to}`),

  /** `unavailable` means the lookup could not be reached, not that it found nothing. */
  searchFoods: (q: string, signal?: AbortSignal) =>
    request<{ results: FoodSearchResult[]; unavailable?: boolean }>(
      `/api/foods/search?q=${encodeURIComponent(q)}`,
      signal ? { signal } : undefined,
    ),

  listProducts: (q?: string, signal?: AbortSignal) =>
    request<{ products: Product[] }>(
      `/api/products${q ? `?q=${encodeURIComponent(q)}` : ""}`,
      signal ? { signal } : undefined,
    ),
  // Product writes bump the shared version so every mounted catalog view
  // (Add food search, the Settings catalog) refetches instead of showing
  // the list it happened to load earlier.
  saveProduct: async (data: Partial<ProductInput>) => {
    const res = await request<{ product: Product }>("/api/products", {
      method: "POST",
      body: JSON.stringify(data),
    });
    bumpDataVersion("products");
    return res;
  },
  updateProduct: async (id: string, data: Partial<ProductInput>) => {
    const res = await request<{ product: Product }>(`/api/products/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    });
    bumpDataVersion("products");
    return res;
  },
  deleteProduct: async (id: string) => {
    const res = await request(`/api/products/${id}`, { method: "DELETE" });
    bumpDataVersion("products");
    return res;
  },

  // Log a saved product by weight — macros scale from the per-100 basis.
  /** The saved catalog first, then Open Food Facts. */
  lookupBarcode: async (code: string, opts?: { autoSave?: boolean }) => {
    const res = await request<{
      source: "saved" | "openfoodfacts" | "none";
      product: (ProductInput & { id?: string }) | null;
      savedProduct?: Product;
      fetchFailed?: boolean;
    }>(`/api/products/barcode/${encodeURIComponent(code)}${opts?.autoSave ? "?autoSave=1" : ""}`);
    // The auto-save happens server-side inside this GET; announce it the
    // same way an explicit saveProduct does, or mounted catalog views
    // keep showing the pre-scan list.
    if (opts?.autoSave && res.savedProduct) {
      bumpDataVersion("products");
    }
    return res;
  },

  getWorkout: (date: string) =>
    request<{ workout: ClientWorkout | null; exerciseStats: Record<string, ExerciseStats> }>(
      `/api/workouts?date=${encodeURIComponent(date)}`,
    ),

  saveWorkout: (data: { date: string; title?: string; rawNote: string; source?: "ui" | "mcp" }) =>
    request<{ workout: ClientWorkout; exerciseStats: Record<string, ExerciseStats> }>("/api/workouts", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  deleteWorkout: (idOrParams: string | { id?: string; date?: string }) => {
    let qs = "";
    if (typeof idOrParams === "string") {
      qs = `id=${encodeURIComponent(idOrParams)}`;
    } else if (idOrParams.id) {
      qs = `id=${encodeURIComponent(idOrParams.id)}`;
    } else if (idOrParams.date) {
      qs = `date=${encodeURIComponent(idOrParams.date)}`;
    }
    return request<{ ok: boolean }>(`/api/workouts?${qs}`, {
      method: "DELETE",
    });
  },

  searchExercises: (q?: string, muscle?: string, opts?: { includeSummary?: boolean }) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (muscle && muscle !== "All") params.set("muscle", muscle);
    if (opts?.includeSummary === false) params.set("includeSummary", "0");
    const qs = params.toString();
    return request<{
      exercises: Array<{
        id: string;
        name: string;
        normalized: string;
        muscleGroup?: string;
        equipment?: string;
        isCustom?: boolean;
        summary?: ExerciseStats;
      }>;
    }>(`/api/exercises${qs ? `?${qs}` : ""}`);
  },

  getExerciseHistory: (id: string) =>
    request<{
      exercise: { id: string; name: string; normalized: string };
      lifetime: { bestWeight: number; best1RM: number; totalVolume: number; totalSessions: number };
      sessions: Array<{
        workoutId: string;
        date: string;
        workoutTitle: string;
        topWeight: number;
        top1RM: number;
        volume: number;
        sets: Array<{
          id: string;
          setNumber: number;
          weight: number;
          unit: string;
          reps: number;
          isWarmup: boolean;
          isBodyweight: boolean;
          rpe?: number;
        }>;
      }>;
    }>(`/api/exercises/${encodeURIComponent(id)}/history`),

  getWorkoutDates: () =>
    request<{
      sessions: Array<{
        id: string;
        date: string;
        title: string;
        setsCount: number;
        volume: number;
      }>;
    }>("/api/workouts/dates"),

  getWorkoutSummary: (days: number = 30) =>
    request<{
      summary: {
        periodDays: number;
        totalWorkouts: number;
        totalVolume: number;
        totalSets: number;
        totalReps: number;
        displayUnit: string;
        muscleGroups: Record<string, { sets: number; percentage: number }>;
        recentWorkouts: Array<{
          id: string;
          date: string;
          title: string;
          exercisesCount: number;
          setsCount: number;
          volume: number;
        }>;
      };
    }>(`/api/workouts/summary?days=${days}`),

  getWorkoutProgress: (days: number = 7, date?: string) =>
    request<{ progress: WorkoutMuscleProgress }>(
      `/api/workouts/progress?days=${days}${date ? `&date=${encodeURIComponent(date)}` : ""}`,
    ),

  importWorkouts: (data: {
    markdown?: string;
    workouts?: Array<{ date: string; title?: string; note: string }>;
    dryRun?: boolean;
    overwrite?: boolean;
  }) =>
    request<{
      ok?: boolean;
      created?: number;
      updated?: number;
      total?: number;
      dryRun?: boolean;
      totalWorkouts?: number;
      totalExercises?: number;
      totalSets?: number;
      workouts?: Array<{
        date: string;
        title: string;
        rawNote: string;
        exercisesCount: number;
        setsCount: number;
        exerciseNames: string[];
      }>;
    }>("/api/workouts/import", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  getAiSettings: () => request<AiSettingsResponse>("/api/ai/settings"),
  // AI settings writes bump the shared version so the (sticky-mounted) AI
  // chat refetches its provider/model badge and configured gate instead of
  // showing whatever Settings held when the chat first mounted.
  saveAiSettings: async (data: {
    provider: AiProvider;
    model: string;
    baseUrl?: string | null;
    apiKey?: string;
  }) => {
    const res = await request<AiSettingsResponse>("/api/ai/settings", {
      method: "PUT",
      body: JSON.stringify(data),
    });
    bumpDataVersion("aiSettings");
    return res;
  },
  deleteAiSettings: async () => {
    const res = await request<{ ok: boolean }>("/api/ai/settings", { method: "DELETE" });
    bumpDataVersion("aiSettings");
    return res;
  },
  listAiModels: (data: { provider: AiProvider; baseUrl?: string | null; apiKey?: string }) =>
    request<{ models: string[] }>("/api/ai/models", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  stageAiAttachment: (data: {
    mediaType: string;
    dataBase64: string;
    filename?: string;
  }) =>
    request<{
      id: string;
      mediaType: string;
      byteSize: number;
      createdAt: string;
      expiresAt: string;
    }>("/api/ai/attachments", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  deleteAiAttachment: (id: string) =>
    request<{ ok: boolean }>(`/api/ai/attachments?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listAiRuns: () => request<{ runs: AiRunResponse[] }>("/api/ai/runs"),
  getAiRun: (id: string) =>
    request<{ run: AiRunResponse }>(`/api/ai/runs/${encodeURIComponent(id)}`),
  cancelAiRun: (id: string) =>
    request<{ ok: boolean; status: string }>(`/api/ai/runs/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  getAiChat: () => request<AiChatStateResponse>("/api/ai/chat"),
  clearAiChat: () =>
    request<{ ok: boolean }>("/api/ai/chat", {
      method: "DELETE",
    }),
};

export interface AiChatStateResponse {
  messages: Array<{
    id: string;
    role: "user" | "assistant";
    parts: Array<Record<string, unknown>>;
  }>;
  activeRun: AiRunResponse | null;
  latestRun: AiRunResponse | null;
}

export type { AiMutatedFlags, AiProvider } from "./ai-models";

export interface AiRunResponse {
  id: string;
  status: "running" | "completed" | "error" | "aborted";
  currentDate: string | null;
  responseMessage: {
    id: string;
    role: "assistant";
    parts: Array<Record<string, unknown>>;
  } | null;
  mutatedTools: string[];
  mutated: {
    food: boolean;
    workout: boolean;
    goals: boolean;
    weight: boolean;
  };
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiSettingsResponse {
  configured: boolean;
  provider: AiProvider;
  model: string;
  baseUrl: string | null;
  keyHint: string | null;
  updatedAt: string | null;
}

export interface ClientWorkoutSet {
  id: string;
  workoutExerciseId: string;
  setNumber: number;
  weight: number;
  unit: string;
  reps: number;
  isWarmup: boolean;
  isBodyweight: boolean;
  rpe?: number | null;
  notes?: string | null;
}

export interface ClientWorkoutExercise {
  id: string;
  workoutId: string;
  exerciseId: string;
  order: number;
  notes?: string | null;
  exercise: {
    id: string;
    name: string;
    normalized: string;
    muscleGroup?: string | null;
  };
  sets: ClientWorkoutSet[];
}

export interface ClientWorkout {
  id: string;
  userId: string;
  date: string;
  title: string;
  rawNote: string;
  notes?: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
  exercises: ClientWorkoutExercise[];
}

export interface ExerciseStats {
  exerciseId: string;
  exerciseName: string;
  normalized: string;
  lastPerformance?: string;
  lastDate?: string;
  bestWeightKg: number;
  best1RMKg: number;
  totalSetsLogged: number;
}

export type ProgressStatus = "up" | "flat" | "down" | "baseline" | "idle";

export interface ExerciseHistoryPoint {
  date: string;
  topWeight: number;
  top1RM: number;
  volume: number;
  bestReps: number;
  totalReps: number;
}

export interface ExerciseProgressItem {
  exerciseId: string;
  name: string;
  currentSets: number;
  previousSets: number;
  currentTopSet: string | null;
  previousTopSet: string | null;
  current1RM: number | null;
  previous1RM: number | null;
  currentVolume: number;
  previousVolume: number;
  strengthDeltaPct: number | null;
  volumeDeltaPct: number | null;
  strengthStatus: ProgressStatus;
  volumeStatus: ProgressStatus;
  isBodyweightOnly: boolean;
  history: ExerciseHistoryPoint[];
}

export interface MuscleRegionProgress {
  id: MuscleRegionId;
  label: string;
  shortLabel: string;
  side: "front" | "back";
  currentSets: number;
  previousSets: number;
  currentVolume: number;
  previousVolume: number;
  strengthDeltaPct: number | null;
  volumeDeltaPct: number | null;
  strengthStatus: ProgressStatus;
  volumeStatus: ProgressStatus;
  matchedExercisesCount: number;
  exercises: ExerciseProgressItem[];
}

export interface WorkoutMuscleProgress {
  periodDays: number;
  displayUnit: WeightUnit;
  window: {
    currentFrom: string;
    currentTo: string;
    previousFrom: string;
    previousTo: string;
  };
  totals: {
    strength: Record<ProgressStatus, number>;
    volume: Record<ProgressStatus, number>;
  };
  hasAnyData: boolean;
  regions: MuscleRegionProgress[];
}

