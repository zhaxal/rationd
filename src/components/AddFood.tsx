"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, ScanBarcode, Star, X } from "lucide-react";
import {
  api,
  MEALS,
  type Favorite,
  type FoodSearchResult,
  type Meal,
  type Product,
  type RecentFood,
} from "@/lib/api-client";
import type { CopiedItem } from "@/lib/copied";
import { readFoodDraft, writeFoodDraft } from "@/lib/food-draft";
import {
  EMPTY_MACRO_STRINGS,
  hasTrace,
  macroStrings,
  parseMacros,
  scaleMacros,
  type MacroStrings,
} from "@/lib/macros";
import { consumedAtFor, todayStr } from "@/lib/time-client";
import { useDataVersion } from "@/lib/data-version";
import { rankRecent } from "@/lib/quick-add-rank";
import {
  baseUnitFor,
  comparableUnits,
  dimensionOf,
  formatQuantity,
  scaleFactor,
  unitLabel,
  unitsFor,
  type Basis as ProductBasis,
  type QuantityUnit,
  type ServingUnit,
} from "@/lib/units";
import BarcodeScanner, { isBarcodeScanningSupported } from "./BarcodeScanner";
import { Dialog } from "./Dialog";
import Select from "./Select";
import { useToast } from "./Toast";

const subscribeNoop = () => () => {};
const getCanScanClient = () => isBarcodeScanningSupported();
const getCanScanServer = () => false;

/**
 * What the numbers in the form describe.
 *
 * Every food in this app arrives quoted against something — a label quotes per
 * 100 g, a copied row quotes the 250 g that was eaten, and a meal you are
 * typing from memory quotes itself. Naming that reference is what lets one
 * amount field mean "scale this" in the first two cases and "record this" in
 * the third, instead of silently doing the wrong one.
 */
type Reference =
  /** The numbers are the entry. An amount, if given, is recorded, not applied. */
  | { kind: "portion" }
  /** The numbers describe this much of it. An amount rescales them. */
  | { kind: "per"; amount: number; unit: QuantityUnit }
  /** The numbers are one helping of unstated size. Only a multiple can move them. */
  | { kind: "unitless" };

interface Origin {
  /** Where the numbers came from, in the label voice. */
  label: string;
  /** What they are quoted against, so the fields below are unambiguous. */
  detail: string;
}

interface Props {
  userId: string;
  date: string;
  meal: Meal;
  mealConfirmed: boolean;
  onMealChange: (m: Meal) => void;
  favorites: Favorite[];
  recent: RecentFood[];
  copied: CopiedItem[];
  onRemoveCopied: (key: string) => void;
  onLogged: () => void;
  onFavoritesChanged: () => void;
  onQuickLog: (food: Favorite | RecentFood) => Promise<void>;
  quickLoggingName: string | null;
  seedQuery?: string;
  onSeedConsumed?: () => void;
  focusSearch?: boolean;
  onSearchFocusHandled?: () => void;
}

const MACRO_FIELDS = [
  { key: "calories", label: "kcal" },
  { key: "protein", label: "Protein g" },
  { key: "carbs", label: "Carbs g" },
  { key: "fat", label: "Fat g" },
] as const;

const TRACE_FIELDS = [
  { key: "fiber", label: "Fiber g" },
  { key: "sugar", label: "Sugar g" },
  { key: "sodium", label: "Sodium mg" },
] as const;

/** Which day a copy came from, as a person would say it. */
function whenLabel(date: string): string {
  const today = todayStr();
  if (date === today) return "today";
  const y = new Date(`${today}T00:00:00`);
  y.setDate(y.getDate() - 1);
  if (date === `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, "0")}-${String(y.getDate()).padStart(2, "0")}`) {
    return "yesterday";
  }
  return new Date(`${date}T00:00:00`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

export default function AddFood({
  userId,
  date,
  meal,
  mealConfirmed,
  onMealChange,
  favorites,
  recent,
  copied,
  onRemoveCopied,
  onLogged,
  onFavoritesChanged,
  onQuickLog,
  quickLoggingName,
  seedQuery = "",
  onSeedConsumed,
  focusSearch = false,
  onSearchFocusHandled,
}: Props) {
  const toast = useToast();
  const [initialDraft] = useState(() => readFoodDraft(userId, date));
  const mountedRef = useRef(false);

  // ── Finding something ────────────────────────────────────────────────────
  const [q, setQ] = useState(initialDraft?.q ?? "");
  const [localSearch, setLocalSearch] = useState<{
    forQuery: string;
    products: Product[];
    failed: boolean;
  }>({ forQuery: "", products: [], failed: false });
  const [onlineSearch, setOnlineSearch] = useState<{
    forQuery: string;
    results: FoodSearchResult[];
    failed: boolean;
  }>({ forQuery: "", results: [], failed: false });
  const [scanning, setScanning] = useState(false);
  // `BarcodeDetector` does not exist during SSR; branching on it directly
  // would desync hydration.
  const canScan = useSyncExternalStore(
    subscribeNoop,
    getCanScanClient,
    getCanScanServer,
  );

  // ── Composing the entry ──────────────────────────────────────────────────
  const [name, setName] = useState(initialDraft?.name ?? "");
  const [vals, setVals] = useState<MacroStrings>(initialDraft?.vals ?? EMPTY_MACRO_STRINGS);
  const [reference, setReference] = useState<Reference>(initialDraft?.reference ?? { kind: "portion" });
  const [amount, setAmount] = useState(initialDraft?.amount ?? "");
  const [unit, setUnit] = useState<QuantityUnit>(initialDraft?.unit ?? "g");
  const [multiple, setMultiple] = useState(initialDraft?.multiple ?? "1");
  const [serving, setServing] = useState<{ size: number; unit: ServingUnit } | null>(initialDraft?.serving ?? null);
  const [productId, setProductId] = useState<string | null>(initialDraft?.productId ?? null);
  const [origin, setOrigin] = useState<Origin | null>(initialDraft?.origin ?? null);
  const [showTrace, setShowTrace] = useState(initialDraft?.showTrace ?? false);
  const [showNutritionDetails, setShowNutritionDetails] = useState(
    () => Boolean(initialDraft && [initialDraft.vals.protein, initialDraft.vals.carbs, initialDraft.vals.fat, initialDraft.vals.fiber, initialDraft.vals.sugar, initialDraft.vals.sodium].some(Boolean)),
  );
  const [showAmount, setShowAmount] = useState(
    () => Boolean(initialDraft?.amount) || initialDraft?.reference.kind === "per",
  );
  const [showManual, setShowManual] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingAux, setSavingAux] = useState(false);
  const savingRef = useRef(false);
  const hasDraft = !!(q || name || amount || Object.values(vals).some((v) => v !== ""));
  const isComposing = Boolean(name.trim() || vals.calories.trim() || origin || showManual);

  // ── Batch selection ──────────────────────────────────────────────────────
  const [batchMode, setBatchMode] = useState(false);
  const [batchSelection, setBatchSelection] = useState<
    Map<
      string,
      {
        name: string;
        calories: number;
        protein: number;
        carbs: number;
        fat: number;
        fiber: number;
        sugar: number;
        sodium: number;
        quantity: number | null;
        quantityUnit: QuantityUnit | null;
        productId: string | null;
      }
    >
  >(new Map());

  function toggleBatch(
    key: string,
    item: {
      name: string;
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
      fiber: number;
      sugar: number;
      sodium: number;
      quantity: number | null;
      quantityUnit: QuantityUnit | null;
      productId: string | null;
    }
  ) {
    setBatchSelection((prev) => {
      const next = new Map(prev);
      if (next.has(key)) next.delete(key);
      else next.set(key, item);
      return next;
    });
  }

  const batchCalories = useMemo(() => {
    let sum = 0;
    for (const item of batchSelection.values()) sum += item.calories;
    return Math.round(sum);
  }, [batchSelection]);

  async function logBatch() {
    if (batchSelection.size === 0 || savingRef.current) return;
    if (!mealConfirmed) {
      toast("Choose a meal before logging this day", "info");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    let loggedCount = 0;
    try {
      const entries = Array.from(batchSelection.entries());
      const settled = await Promise.allSettled(
        entries.map(([, it]) =>
          api.createEntry({
            name: it.name,
            calories: it.calories,
            protein: it.protein,
            carbs: it.carbs,
            fat: it.fat,
            fiber: it.fiber,
            sugar: it.sugar,
            sodium: it.sodium,
            mealType: meal,
            productId: it.productId,
            quantity: it.quantity,
            quantityUnit: it.quantityUnit,
            consumedAt: consumedAtFor(date),
          })
        )
      );
      const succeeded = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      loggedCount = succeeded.length;
      if (succeeded.length === entries.length) {
        toast(`Added ${entries.length} items to ${meal}`, "success", {
          label: "Undo all",
          onAct: async () => {
            await Promise.all(succeeded.map((r) => api.deleteEntry(r.entry.id)));
            onLogged();
          },
        });
        setBatchSelection(new Map());
        setBatchMode(false);
      } else if (succeeded.length > 0) {
        // Keep only the items that failed so retrying never duplicates already-logged entries.
        setBatchSelection((prev) => {
          const next = new Map(prev);
          settled.forEach((res, idx) => {
            if (res.status === "fulfilled") {
              next.delete(entries[idx][0]);
            }
          });
          return next;
        });
        toast(
          `Logged ${succeeded.length} item${succeeded.length === 1 ? "" : "s"}, ${entries.length - succeeded.length} failed — remaining items kept in queue`,
          "error",
        );
      } else {
        const firstRejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
        const reason = firstRejected?.reason;
        toast(reason instanceof Error ? reason.message : "Failed to log batch", "error");
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to log batch", "error");
    } finally {
      if (loggedCount > 0) onLogged();
      savingRef.current = false;
      setSaving(false);
    }
  }

  useEffect(() => {
    if (initialDraft?.meal) onMealChange(initialDraft.meal);
    mountedRef.current = true;
    // Restore once per account/day mount, not whenever the user changes meal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!mountedRef.current) return;
    writeFoodDraft(userId, date, hasDraft
      ? { q, name, vals, reference, amount, unit, multiple, serving, productId, origin, showTrace, meal: mealConfirmed ? meal : null }
      : null);
  }, [userId, date, hasDraft, q, name, vals, reference, amount, unit, multiple, serving, productId, origin, showTrace, meal, mealConfirmed]);

  const searchRef = useRef<HTMLInputElement | null>(null);

  // Quick add hands its query over rather than searching twice. Focus follows
  // it, so the handover lands on a field the user is already typing into.
  const [prevSeed, setPrevSeed] = useState(seedQuery);
  if (seedQuery !== prevSeed) {
    setPrevSeed(seedQuery);
    if (seedQuery) setQ(seedQuery);
  }
  useEffect(() => {
    if (!seedQuery) return;
    searchRef.current?.focus();
    onSeedConsumed?.();
  }, [seedQuery, onSeedConsumed]);

  useEffect(() => {
    if (!focusSearch) return;
    searchRef.current?.focus();
    onSearchFocusHandled?.();
  }, [focusSearch, onSearchFocusHandled]);

  const query = q.trim();

  // Any product write (saving from this form, a barcode auto-save, the
  // Settings catalog, an AI run) bumps the shared version; including it
  // here refetches the current query instead of serving the results that
  // were fetched before the write.
  const productsVersion = useDataVersion("products");

  useEffect(() => {
    if (query.length < 1) return;
    let live = true;
    const controller = new AbortController();
    const t = setTimeout(() => {
      api
        .listProducts(query, controller.signal)
        .then(({ products: rows }) => {
          if (live) setLocalSearch({ forQuery: query, products: rows, failed: false });
        })
        .catch(() => {
          if (live && !controller.signal.aborted) {
            setLocalSearch({ forQuery: query, products: [], failed: true });
          }
        });

      // Open Food Facts is the one outbound call in the app and the slowest
      // thing here, so it is gated behind a second character and never blocks
      // the three local groups from rendering.
      if (query.length < 2) return;
      api
        .searchFoods(query, controller.signal)
        .then(({ results, unavailable }) => {
          if (live) {
            setOnlineSearch({
              forQuery: query,
              results,
              failed: Boolean(unavailable),
            });
          }
        })
        .catch(() => {
          if (live && !controller.signal.aborted) {
            setOnlineSearch({ forQuery: query, results: [], failed: true });
          }
        });
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
      controller.abort();
    };
  }, [query, productsVersion]);

  const products = query.length >= 1 && localSearch.forQuery === query ? localSearch.products : [];
  const productsFailed = query.length >= 1 && localSearch.forQuery === query && localSearch.failed;
  const online = query.length >= 2 && onlineSearch.forQuery === query ? onlineSearch.results : [];
  const onlineFailed = query.length >= 2 && onlineSearch.forQuery === query && onlineSearch.failed;
  const searchingOnline = query.length >= 2 && onlineSearch.forQuery !== query;

  const lower = query.toLowerCase();
  const matchesQuery = useCallback(
    (n: string) => !lower || n.toLowerCase().includes(lower),
    [lower],
  );

  const rankedRecent = useMemo(() => rankRecent(recent, meal), [recent, meal]);
  const copiedHits = useMemo(
    () => (query ? copied.filter((c) => matchesQuery(c.name)) : []),
    [copied, query, matchesQuery],
  );
  const eatenHits = useMemo(() => {
    if (!query) return [];
    // Anything already on the tray is not offered again below it. A copy is the
    // same food carrying the day and the amount it was eaten at, so it stands
    // in for the habit rather than sitting beside an identical-looking row.
    const onTray = new Set(copiedHits.map((c) => c.name.toLowerCase()));
    const fresh = (n: string) => !onTray.has(n.toLowerCase());
    return [
      ...favorites
        .filter((f) => matchesQuery(f.name) && fresh(f.name))
        .map((f) => ({ food: f, pinned: true })),
      ...rankedRecent
        .filter((r) => matchesQuery(r.name) && fresh(r.name))
        .map((r) => ({ food: r, pinned: false })),
    ].slice(0, 6);
  }, [favorites, rankedRecent, query, matchesQuery, copiedHits]);

  // ── Loading something into the form ──────────────────────────────────────

  const focusCompose = useCallback(() => {
    setComposerOpen(true);
  }, []);

  function reset() {
    writeFoodDraft(userId, date, null);
    setQ("");
    setName("");
    setVals(EMPTY_MACRO_STRINGS);
    setReference({ kind: "portion" });
    setAmount("");
    setUnit("g");
    setMultiple("1");
    setServing(null);
    setProductId(null);
    setOrigin(null);
    setShowTrace(false);
    setShowNutritionDetails(false);
    setShowAmount(false);
    setShowManual(false);
    setComposerOpen(false);
  }

  function pickCopied(item: CopiedItem) {
    setName(item.name);
    setVals(macroStrings(item));
    setProductId(item.productId ?? null);
    setServing(null);
    if (item.quantity != null && item.quantityUnit) {
      setReference({ kind: "per", amount: item.quantity, unit: item.quantityUnit });
      setAmount(String(item.quantity));
      setUnit(item.quantityUnit);
    } else {
      // No amount was ever recorded, so there is nothing to state a new one
      // against. A multiple of the helping is the only honest handle.
      setReference({ kind: "unitless" });
      setMultiple("1");
    }
    setOrigin({
      label: "Copied",
      detail:
        item.quantity != null && item.quantityUnit
          ? `${formatQuantity(item.quantity, item.quantityUnit)}, from ${whenLabel(item.fromDate)}`
          : `one helping, from ${whenLabel(item.fromDate)}`,
    });
    setShowTrace(hasTrace(item));
    setQ("");
    focusCompose();
  }

  function pickEaten(food: Favorite | RecentFood, pinned: boolean) {
    setName(food.name);
    setVals(macroStrings(food));
    const qty = "quantity" in food ? food.quantity : null;
    const qtyUnit = "quantityUnit" in food ? food.quantityUnit : null;
    setProductId(("productId" in food ? food.productId : null) ?? null);
    setServing(null);
    if (qty != null && qtyUnit) {
      setReference({ kind: "per", amount: qty, unit: qtyUnit });
      setAmount(String(qty));
      setUnit(qtyUnit);
    } else {
      setReference({ kind: "unitless" });
      setMultiple("1");
    }
    setOrigin({
      label: pinned ? "Favorite" : "Eaten before",
      detail:
        qty != null && qtyUnit ? formatQuantity(qty, qtyUnit) : "one helping, as last logged",
    });
    setShowTrace(hasTrace(food));
    setQ("");
    focusCompose();
  }

  const pickProduct = useCallback((p: Product) => {
    const base = baseUnitFor(p.basis as ProductBasis);
    setName(p.brand ? `${p.name} (${p.brand})` : p.name);
    setVals(macroStrings(p));
    setReference({ kind: "per", amount: 100, unit: base });
    setProductId(p.id);
    const decl = p.servingSize != null ? { size: p.servingSize, unit: (p.servingUnit ?? base) as ServingUnit } : null;
    setServing(decl);
    // One serving if the label defines one, else 100 of its base unit.
    setUnit(decl ? "serving" : base);
    setAmount(decl ? "1" : "100");
    setOrigin({
      label: "Saved label",
      detail: `per ${p.basis === "100ml" ? "100 ml" : "100 g"}${
        decl ? ` · serving ${formatQuantity(decl.size, decl.unit)}` : ""
      }`,
    });
    setShowTrace(hasTrace(p));
    setQ("");
    focusCompose();
  }, [focusCompose]);

  function pickOnline(r: FoodSearchResult) {
    setName(r.name);
    setVals(macroStrings(r));
    setReference({ kind: "per", amount: 100, unit: "g" });
    setProductId(null);
    setServing(null);
    setUnit("g");
    setAmount("100");
    setOrigin({ label: "Open Food Facts", detail: "per 100 g — check it against the pack" });
    setShowTrace(hasTrace(r));
    setQ("");
    focusCompose();
  }

  const onScanned = useCallback(async (code: string) => {
    setScanning(false);
    try {
      const { source, product, savedProduct, fetchFailed } = await api.lookupBarcode(code, {
        autoSave: true,
      });
      if (fetchFailed) {
        toast("Could not reach Open Food Facts — enter the nutrition label manually", "error");
        return;
      }
      if (!product) {
        toast(`Barcode ${code} is not in your catalog or Open Food Facts`, "info");
        return;
      }
      if (source === "saved") {
        pickProduct(product as Product);
        toast(`Found ${product.name}`);
        return;
      }
      if (savedProduct) {
        pickProduct(savedProduct);
        toast(`Saved ${savedProduct.name} from Open Food Facts — check the numbers`);
        return;
      }
      const { product: saved } = await api.saveProduct(product);
      pickProduct(saved);
      toast(`Saved ${saved.name} from Open Food Facts — check the numbers`);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Barcode lookup failed", "error");
    }
  }, [pickProduct, toast]);

  // ── What will actually be logged ─────────────────────────────────────────

  const enteredAmount = Number(amount);
  const hasAmount = amount.trim() !== "" && Number.isFinite(enteredAmount) && enteredAmount > 0;
  const enteredMultiple = Number(multiple);

  /** Null means the amount cannot be reconciled with what the numbers describe. */
  const factor: number | null =
    reference.kind === "portion"
      ? 1
      : reference.kind === "unitless"
        ? Number.isFinite(enteredMultiple) && enteredMultiple > 0
          ? enteredMultiple
          : null
        : hasAmount
          ? scaleFactor({ amount: enteredAmount, unit }, reference, serving)
          : null;

  const source = parseMacros(vals);
  const result = scaleMacros(source, factor ?? 1);

  // Only units this amount can be restated in. A per-100g label offers grams
  // and ounces — and servings when it declares one; an impossible pairing is
  // never offered rather than rejected after the fact.
  //
  // Hand-typed values are the exception, because nothing has been read off a
  // label yet: the basis is still the author's to declare, and it follows
  // whichever unit they pick. Constraining it to the incumbent dimension made
  // "per 100 ml" reachable only by choosing millilitres *before* tapping
  // PER 100 — the same form, two outcomes, decided by tap order and signposted
  // nowhere.
  const offeredUnits: QuantityUnit[] =
    reference.kind === "per"
      ? origin
        ? reference.unit === "serving"
          ? ["serving"]
          : serving
            ? unitsFor(dimensionOf(reference.unit) === "volume" ? "100ml" : "100g", true)
            : comparableUnits(reference.unit)
        : ["g", "oz", "ml", "floz"]
      : ["g", "oz", "ml", "floz", "serving"];

  const manualPerUnit =
    reference.kind === "per"
      ? reference.unit
      : dimensionOf(unit) === "volume"
        ? "ml"
        : "g";
  const manualPerLabel = `PER 100 ${unitLabel(manualPerUnit).toUpperCase()}`;

  function setPerHundred(on: boolean) {
    if (!on) {
      setReference({ kind: "portion" });
      return;
    }
    // Per 100 of *what* follows the amount's own unit, so switching to
    // millilitres does not leave the label quoting grams.
    const base = dimensionOf(unit) === "volume" ? "ml" : "g";
    if (dimensionOf(unit) === "serving") setUnit(base);
    setReference({ kind: "per", amount: 100, unit: base });
    setShowAmount(true);
  }

  function changeUnit(next: QuantityUnit) {
    // Changing the unit restates the amount; it does not reinterpret the number.
    // Switching 241 g to ounces means 8.5 oz — leaving "241" in the box would
    // silently log four kilos of porridge, with the arithmetic all correct.
    // scaleFactor is the arbiter, not a dimension check: a per-100g label with a
    // declared serving genuinely converts grams to servings, and 241 g of a
    // 170 g serving is 1.42 of them.
    const restated = hasAmount
      ? scaleFactor({ amount: enteredAmount, unit }, { amount: 1, unit: next }, serving)
      : null;
    if (restated !== null) {
      // Grams and millilitres are whole numbers — nobody weighs to a hundredth
      // of a gram, and rounding them is also what makes g→oz→g return 241
      // rather than 240.97.
      const whole = next === "g" || next === "ml";
      const rounded = whole ? Math.round(restated) : Math.round(restated * 100) / 100;
      const safeRestated = rounded > 0 ? rounded : Math.round(restated * 100) / 100;
      setAmount(String(safeRestated));
    }
    setUnit(next);

    // In the hand-typed per-100 mode the basis follows the unit: switching to
    // millilitres declares a liquid, so the figures become per 100 ml and the
    // amount keeps its number. Against a saved label the basis must not move —
    // the label says what it says, and only the catalog editor may change it.
    if (!origin && reference.kind === "per" && reference.amount === 100) {
      const base = dimensionOf(next) === "volume" ? "ml" : "g";
      if (dimensionOf(next) !== "serving") setReference({ kind: "per", amount: 100, unit: base });
    }
  }

  /** Why nothing can be logged yet, in the words of the control that is wrong. */
  const problem: string | null =
    !mealConfirmed
      ? "Choose a meal for this day."
      : factor !== null
      ? null
      : reference.kind === "unitless"
        ? "Enter how many helpings."
        : !hasAmount
          ? "Enter an amount."
          : reference.kind === "per"
            ? `Cannot convert ${unitLabel(reference.unit)} to ${unitLabel(unit)} — choose a compatible unit.`
            : "Enter an amount.";

  /** Nothing has been chosen or typed, so there is no reading to preview yet. */
  const touched = name.trim().length > 0 || vals.calories.trim() !== "";

  const canLog =
    mealConfirmed && name.trim().length > 0 && vals.calories.trim() !== "" && factor !== null && !saving;

  async function log(e: React.FormEvent) {
    e.preventDefault();
    if (savingRef.current) return;
    if (!mealConfirmed) {
      toast("Choose a meal before logging this day", "info");
      return;
    }
    if (factor === null) return;
    savingRef.current = true;
    setSaving(true);
    try {
      // A recorded amount is one the entry can be read back against. In the
      // unitless case there is none, and inventing "1 serving" would be a claim
      // the original row never made.
      const recordAmount = reference.kind !== "unitless" && hasAmount;
      const { entry } = await api.createEntry({
        name: name.trim(),
        ...result,
        mealType: meal,
        productId,
        quantity: recordAmount ? enteredAmount : null,
        quantityUnit: recordAmount ? unit : null,
        consumedAt: consumedAtFor(date),
      });
      toast(`Added ${name.trim()}`, "success", {
        label: "Undo",
        onAct: () => {
          return api
            .deleteEntry(entry.id)
            .then(onLogged);
        },
      });
      reset();
      onLogged();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to add entry", "error");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function saveFavorite() {
    if (!mealConfirmed) {
      toast("Choose a meal before saving this favorite", "info");
      return;
    }
    setSavingAux(true);
    try {
      await api.saveFavorite({ name: name.trim(), ...result, mealType: meal });
      onFavoritesChanged();
      toast("Saved to favorites");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not save favorite", "error");
    } finally {
      setSavingAux(false);
    }
  }

  async function deleteFav(id: string, name: string) {
    const doomed = favorites.find((f) => f.id === id);
    try {
      await api.deleteFavorite(id);
      onFavoritesChanged();
      toast(
        `Removed ${name}`,
        "info",
        doomed
          ? {
              label: "Undo",
              onAct: () => {
                return api
                  .saveFavorite({
                    name: doomed.name,
                    calories: doomed.calories,
                    protein: doomed.protein,
                    carbs: doomed.carbs,
                    fat: doomed.fat,
                    fiber: doomed.fiber,
                    sugar: doomed.sugar,
                    sodium: doomed.sodium,
                    mealType: doomed.mealType as Meal | undefined,
                  })
                  .then(() => onFavoritesChanged());
              },
            }
          : undefined,
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not remove favorite", "error");
    }
  }

  // A label is per 100 of something. It can only be derived when the form knows
  // how much its numbers describe — which is why this used to be wrong: the old
  // control saved whatever was typed as a per-100g product even when the
  // numbers were the 250 g actually eaten.
  const per100Basis: ProductBasis | null = (() => {
    const ref =
      reference.kind === "per"
        ? reference
        : reference.kind === "portion" && hasAmount
          ? { amount: enteredAmount, unit }
          : null;
    if (!ref) return null;
    const dim = dimensionOf(ref.unit);
    if (dim === "serving" && !serving) return null;
    const d = dim === "serving" && serving ? dimensionOf(serving.unit) : dim;
    return d === "volume" ? "100ml" : "100g";
  })();

  async function saveProduct() {
    if (!per100Basis) return;
    const base = baseUnitFor(per100Basis);
    const ref =
      reference.kind === "per" ? reference : { amount: enteredAmount, unit };
    const f = scaleFactor({ amount: 100, unit: base }, ref, serving);
    if (f === null) {
      toast("These numbers cannot be restated per 100 — check the unit", "error");
      return;
    }
    setSavingAux(true);
    try {
      await api.saveProduct({
        name: name.trim(),
        ...scaleMacros(source, f),
        basis: per100Basis,
        ...(serving ? { servingSize: serving.size, servingUnit: serving.unit } : {}),
      });
      toast(`Saved to products, per 100 ${base}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not save product", "error");
    } finally {
      setSavingAux(false);
    }
  }

  const resultsShown =
    query.length > 0 &&
    (copiedHits.length > 0 ||
      products.length > 0 ||
      productsFailed ||
      eatenHits.length > 0 ||
      online.length > 0 ||
      searchingOnline ||
      onlineFailed);

  return (
    <div className="space-y-2">
      {hasDraft && (
        <div className="flex items-center justify-between gap-2 text-xs text-ink-dim">
          <span>Draft kept on this device · {mealConfirmed ? meal : "choose a meal"} · {whenLabel(date)}</span>
          <button type="button" onClick={reset} disabled={saving} className="shrink-0 text-ink-dim underline">Discard draft</button>
        </div>
      )}
      <div className="flex gap-1.5">
        <input
          ref={searchRef}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search copied, saved, eaten and online…"
          aria-label="Search foods"
          className="field flex-1"
        />
        {/* Cross-browser barcode scanner: native BarcodeDetector on Chrome/Android,
            pure ZXing polyfill on Safari/iOS, plus photo capture and manual fallback */}
        {canScan && (
          <button
            type="button"
            onClick={() => setScanning(true)}
            className="btn btn-ghost shrink-0 px-2"
            aria-label="Scan a barcode"
            title="Scan a barcode"
          >
            <ScanBarcode size={16} strokeWidth={1.75} />
          </button>
        )}
      </div>

      {scanning && <BarcodeScanner onDetected={onScanned} onClose={() => setScanning(false)} />}

      {query.length > 0 && !resultsShown && (
        <div className="flex items-center justify-between text-xs text-ink-faint py-1">
          <span>Nothing matches “{query}”.</span>
          <button
            type="button"
            onClick={() => {
              setName(query);
              setShowManual(true);
              focusCompose();
            }}
            className="text-accent hover:underline font-medium"
          >
            Create “{query}” →
          </button>
        </div>
      )}

      {resultsShown && (
        <div
          className="max-h-72 overflow-y-auto rounded border"
          style={{ borderColor: "var(--line)" }}
        >
          <Group label="Copied" hint="from your log">
            {copiedHits.map((c) => (
              <ResultRow
                key={c.key}
                name={c.name}
                note={
                  c.quantity != null && c.quantityUnit
                    ? formatQuantity(c.quantity, c.quantityUnit)
                    : whenLabel(c.fromDate)
                }
                figure={`${c.calories}`}
                onPick={() => pickCopied(c)}
              />
            ))}
          </Group>
          <Group label="Saved labels" note={productsFailed ? "could not load" : undefined}>
            {products.map((p) => (
              <ResultRow
                key={p.id}
                name={p.brand ? `${p.name} · ${p.brand}` : p.name}
                note={`per 100${baseUnitFor(p.basis as ProductBasis)}`}
                figure={`${p.calories}`}
                onPick={() => pickProduct(p)}
              />
            ))}
          </Group>
          <Group label="Eaten before">
            {eatenHits.map(({ food, pinned }) => (
              <ResultRow
                key={pinned ? `f:${"id" in food ? food.id : food.name}` : `r:${food.name}`}
                name={`${pinned ? "★ " : ""}${food.name}`}
                note={
                  "quantity" in food && food.quantity != null && food.quantityUnit
                    ? formatQuantity(food.quantity, food.quantityUnit)
                    : "one helping"
                }
                figure={`${food.calories}`}
                onPick={() => pickEaten(food, pinned)}
              />
            ))}
          </Group>
          <Group
            label="Open Food Facts"
            note={
              searchingOnline
                ? "searching…"
                : onlineFailed
                  ? "could not be reached"
                  : query.length >= 2 && online.length === 0
                    ? "no matches"
                    : undefined
            }
          >
            {online.map((r, i) => (
              <ResultRow
                key={`o${i}`}
                name={r.name}
                note="per 100g"
                figure={`${r.calories}`}
                onPick={() => pickOnline(r)}
              />
            ))}
          </Group>
        </div>
      )}

      {/* The tray, when nothing is being searched. Copying a row is only useful
          if the copies are visible without having to remember their names. */}
      {!query && copied.length > 0 && (
        <div>
          <p className="mb-1.5 text-2xs font-semibold uppercase tracking-wider text-ink-dim">
            Copied
          </p>
          <div className="scroll-fade-x overflow-hidden">
            <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
              {copied.map((c) => (
                <div
                  key={c.key}
                  className="flex shrink-0 items-stretch gap-1 rounded border border-line bg-panel-2 py-1 pl-2.5 pr-1"
                >
                  <button type="button" onClick={() => pickCopied(c)} className="text-left">
                    <div className="num text-xs text-ink flex items-center gap-1.5">
                      <span className="truncate max-w-[10rem]">{c.name}</span>
                      <span className="shrink-0 text-ink-faint">{c.calories}</span>
                    </div>
                    <div className="num text-2xs text-ink-faint">
                      {c.quantity != null && c.quantityUnit
                        ? formatQuantity(c.quantity, c.quantityUnit)
                        : "1 helping"}{" "}
                      · {whenLabel(c.fromDate)}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemoveCopied(c.key)}
                    className="glyph-btn ml-1 border-l border-line text-sm leading-none text-ink-faint hover:text-over"
                    aria-label={`Remove ${c.name} from copied`}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Batch action queue bar when batch mode is active */}
      {!query && batchMode && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-accent/40 bg-panel-2 p-2">
          <div className="flex items-baseline gap-1.5 text-2xs">
            <span className="font-semibold uppercase tracking-wider text-accent">Batch queue:</span>
            <span className="num font-semibold text-ink">
              {batchSelection.size} {batchSelection.size === 1 ? "item" : "items"}
            </span>
            <span className="num text-ink-faint">({batchCalories} kcal)</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={batchSelection.size === 0 || saving || !mealConfirmed}
              onClick={logBatch}
              className="btn btn-primary py-1 text-2xs"
            >
              {saving ? "Logging…" : mealConfirmed ? `Log to ${meal}` : "Choose a meal to log"}
            </button>
            <button
              type="button"
              onClick={() => {
                setBatchSelection(new Map());
                setBatchMode(false);
              }}
              className="btn btn-ghost py-1 text-2xs"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Favorites tray, visible when not searching so your staple foods are 1 tap away */}
      {!query && favorites.length > 0 && (
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <p className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">
              Favorites <span className="font-normal text-ink-faint">· 1 tap</span>
            </p>
            <button
              type="button"
              onClick={() => {
                setBatchMode((b) => !b);
                if (batchMode) setBatchSelection(new Map());
              }}
              className="text-2xs font-semibold uppercase tracking-wider text-accent hover:underline"
            >
              {batchMode ? "Done" : "Batch +"}
            </button>
          </div>
          <div className="scroll-fade-x overflow-hidden">
            <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
              {favorites.map((f) => {
                const isSelected = batchSelection.has(`fav:${f.id}`);
                const isLogging = quickLoggingName === f.name;
                return (
                  <div
                    key={f.id}
                    className={`flex shrink-0 items-stretch gap-1 rounded border py-1 pl-2.5 pr-1 transition-colors ${
                      isSelected ? "border-accent bg-panel text-accent" : "border-line bg-panel-2"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (batchMode) {
                          toggleBatch(`fav:${f.id}`, {
                            name: f.name,
                            calories: f.calories,
                            protein: f.protein,
                            carbs: f.carbs,
                            fat: f.fat,
                            fiber: f.fiber,
                            sugar: f.sugar,
                            sodium: f.sodium,
                            quantity: null,
                            quantityUnit: null,
                            productId: null,
                          });
                        } else {
                          void onQuickLog(f);
                        }
                      }}
                      disabled={!batchMode && quickLoggingName !== null}
                      aria-pressed={batchMode ? isSelected : undefined}
                      aria-busy={isLogging || undefined}
                      aria-label={batchMode
                        ? `${isSelected ? "Remove" : "Add"} ${f.name} from the batch`
                        : mealConfirmed
                          ? `Log ${f.name}, ${Math.round(f.calories)} calories, to ${meal}`
                          : `Choose a meal before logging ${f.name}`}
                      className="text-left flex items-center gap-1.5 disabled:cursor-wait disabled:opacity-60"
                    >
                      {batchMode && (
                        <span
                          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-xs border text-2xs ${
                            isSelected
                              ? "border-accent bg-accent text-panel"
                              : "border-ink-faint bg-panel"
                          }`}
                        >
                          {isSelected && <Check size={10} strokeWidth={3} />}
                        </span>
                      )}
                      <div>
                        <div className="flex items-center gap-1 text-xs font-medium text-accent">
                          {isLogging ? (
                            <span>Logging…</span>
                          ) : (
                            <>
                              <Star size={11} className="shrink-0 fill-accent" strokeWidth={1.75} aria-hidden="true" />
                              <span className="truncate max-w-[10rem]">{f.name}</span>
                              <span className="num shrink-0 text-accent">{f.calories}</span>
                            </>
                          )}
                        </div>
                        {!isLogging && (
                          <div className="num text-2xs text-ink-faint">
                            {f.mealType ? `${f.mealType} · saved portion` : "saved portion"}
                          </div>
                        )}
                      </div>
                    </button>
                    {!batchMode && (
                      <button
                        type="button"
                        onClick={() => deleteFav(f.id, f.name)}
                        disabled={quickLoggingName !== null}
                        className="glyph-btn ml-1 border-l border-line text-ink-faint hover:text-over"
                        aria-label={`Remove ${f.name} from favorites`}
                      >
                        <X size={12} strokeWidth={1.75} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Recent strip, visible when not searching to surface habit foods */}
      {!query && rankedRecent.length > 0 && (
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <p className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">
              Recent <span className="font-normal text-ink-faint">· 1 tap</span>
            </p>
            {favorites.length === 0 && (
              <button
                type="button"
                onClick={() => {
                  setBatchMode((b) => !b);
                  if (batchMode) setBatchSelection(new Map());
                }}
                className="text-2xs font-semibold uppercase tracking-wider text-accent hover:underline"
              >
                {batchMode ? "Done" : "Batch +"}
              </button>
            )}
          </div>
          <div className="scroll-fade-x overflow-hidden">
            <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
              {rankedRecent.slice(0, 8).map((r) => {
                const isSelected = batchSelection.has(`rec:${r.name}`);
                const isLogging = quickLoggingName === r.name;
                return (
                  <div
                    key={r.name}
                    className={`flex shrink-0 items-stretch gap-1 rounded border py-1 px-2.5 transition-colors ${
                      isSelected ? "border-accent bg-panel text-accent" : "border-line bg-panel-2"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (batchMode) {
                          toggleBatch(`rec:${r.name}`, {
                            name: r.name,
                            calories: r.calories,
                            protein: r.protein,
                            carbs: r.carbs,
                            fat: r.fat,
                            fiber: r.fiber,
                            sugar: r.sugar,
                            sodium: r.sodium,
                            quantity: r.quantity ?? null,
                            quantityUnit: (r.quantityUnit as QuantityUnit) ?? null,
                            productId: r.productId ?? null,
                          });
                        } else {
                          void onQuickLog(r);
                        }
                      }}
                      disabled={!batchMode && quickLoggingName !== null}
                      aria-pressed={batchMode ? isSelected : undefined}
                      aria-busy={isLogging || undefined}
                      aria-label={batchMode
                        ? `${isSelected ? "Remove" : "Add"} ${r.name} from the batch`
                        : mealConfirmed
                          ? `Log ${r.name}, ${Math.round(r.calories)} calories, to ${meal}`
                          : `Choose a meal before logging ${r.name}`}
                      className="text-left flex items-center gap-1.5 disabled:cursor-wait disabled:opacity-60"
                    >
                      {batchMode && (
                        <span
                          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-xs border text-2xs ${
                            isSelected
                              ? "border-accent bg-accent text-panel"
                              : "border-ink-faint bg-panel"
                          }`}
                        >
                          {isSelected && <Check size={10} strokeWidth={3} />}
                        </span>
                      )}
                      <div>
                        <div className="flex items-center gap-1.5 text-xs font-medium text-ink">
                          {isLogging ? (
                            <span>Logging…</span>
                          ) : (
                            <>
                              <span className="truncate max-w-[10rem]">{r.name}</span>
                              <span className="num shrink-0 text-ink-faint">{r.calories}</span>
                            </>
                          )}
                        </div>
                        {!isLogging && (
                          <div className="num text-2xs text-ink-faint">
                            {r.mealType ? `${r.mealType} · ` : ""}
                            {r.quantity ? formatQuantity(r.quantity, r.quantityUnit || "g") : "last portion"}
                          </div>
                        )}
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {!query && favorites.length === 0 && rankedRecent.length === 0 && copied.length === 0 && (
        <p className="text-2xs text-ink-faint">
          Log your first meal to build your quick-add strip.
        </p>
      )}

      {/* ── Compose ───────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between border-t border-line-soft pt-2">
        <button
          type="button"
          onClick={() => {
            if (!isComposing) setShowManual(true);
            setComposerOpen(true);
          }}
          className="text-2xs font-semibold uppercase tracking-wider text-ink-dim hover:text-accent hover:underline"
        >
          {isComposing ? "Resume food draft" : "Enter food manually"}
        </button>
        <span className="text-2xs text-ink-faint">
          {isComposing ? "Draft retained" : "Or search / pick above"}
        </span>
      </div>

      <Dialog
        open={composerOpen && isComposing}
        onClose={() => {
          setComposerOpen(false);
          if (!hasDraft) setShowManual(false);
        }}
        title={origin ? "Confirm & Scale" : "Manual Food Entry"}
        description={`${mealConfirmed ? meal : "choose a meal"} · ${whenLabel(date)}`}
        size="md"
        bodyClassName="p-4"
      >
          <form onSubmit={log} className="grid grid-cols-2 gap-1.5 min-[360px]:grid-cols-4">
          <div className="col-span-full flex items-end justify-between gap-3 border-b pb-2" style={{ borderColor: "var(--line-soft)" }}>
            <div>
              <span className="block text-2xs uppercase tracking-wider text-ink-faint">Log to</span>
              <span className="mt-0.5 block text-xs font-semibold capitalize text-ink">
                {mealConfirmed ? meal : "Choose a meal"}
              </span>
            </div>
            <Select
              value={mealConfirmed ? meal : ""}
              onChange={(e) => onMealChange(e.target.value as Meal)}
              aria-label="Meal"
              className="capitalize text-xs"
              wrapClassName="w-36 shrink-0"
            >
              <option value="" disabled>Choose a meal</option>
              {MEALS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </Select>
          </div>

          <label className="col-span-full block">
            <span className="block text-2xs uppercase tracking-wider text-ink-faint">Food</span>
            <input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="field mt-0.5 w-full"
              placeholder="What did you eat?"
            />
          </label>

          {/* A hand-entered food needs an explicit basis before the first
              nutrition figure. The selected state is visible and named, so
              label arithmetic never depends on interpreting an inline link. */}
          <div className="col-span-full">
            {origin ? (
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                <span className="min-w-0 truncate text-2xs uppercase tracking-wider text-ink-dim">
                  {origin.label}
                  <span className="ml-1.5 normal-case tracking-normal text-ink-faint">
                    {origin.detail}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={reset}
                  className="ml-auto shrink-0 text-2xs text-ink-faint hover:text-over"
                >
                  clear
                </button>
              </div>
            ) : (
              <fieldset>
                <legend className="text-2xs uppercase tracking-wider text-ink-faint">
                  Nutrition values are
                </legend>
                <div
                  className="mt-1 grid grid-cols-2 overflow-hidden rounded border"
                  style={{ borderColor: "var(--line)" }}
                >
                  <button
                    type="button"
                    aria-pressed={reference.kind !== "per"}
                    onClick={() => setPerHundred(false)}
                    className={`min-h-[36px] px-2 py-1.5 text-2xs font-semibold uppercase tracking-wider transition-colors ${
                      reference.kind !== "per"
                        ? "bg-ink text-panel"
                        : "bg-panel-2 text-ink-dim hover:text-ink"
                    }`}
                  >
                    As eaten
                  </button>
                  <button
                    type="button"
                    aria-pressed={reference.kind === "per"}
                    onClick={() => setPerHundred(true)}
                    className={`border-l px-2 py-1.5 text-2xs font-semibold uppercase tracking-wider transition-colors ${
                      reference.kind === "per"
                        ? "bg-ink text-panel"
                        : "bg-panel-2 text-ink-dim hover:text-ink"
                    }`}
                    style={{ borderColor: "var(--line)" }}
                  >
                    {manualPerLabel}
                  </button>
                </div>
                <p className="mt-1 text-2xs text-ink-faint">
                  {reference.kind === "per"
                    ? `Amount scales this ${manualPerLabel.toLocaleLowerCase()} label.`
                    : "Values describe the portion you ate. An amount records it without scaling."}
                </p>
              </fieldset>
            )}
          </div>

          <NumInput
            className="col-span-2"
            label="Calories (kcal)"
            value={vals.calories}
            onChange={(v) => setVals({ ...vals, calories: v })}
            required
          />
          <div className="col-span-2 flex items-end">
            <button
              type="button"
              onClick={() => setShowNutritionDetails((shown) => !shown)}
              aria-expanded={showNutritionDetails}
              className="min-h-[36px] text-left text-2xs font-medium uppercase tracking-wider text-ink-dim hover:text-accent hover:underline"
            >
              {showNutritionDetails ? "− Fewer nutrition fields" : "+ Protein, carbs & fat"}
            </button>
          </div>

          {showNutritionDetails && (
            <>
              {MACRO_FIELDS.slice(1).map((f) => (
                <NumInput
                  key={f.key}
                  label={f.label}
                  value={vals[f.key]}
                  onChange={(v) => setVals({ ...vals, [f.key]: v })}
                />
              ))}
              {showTrace &&
                TRACE_FIELDS.map((f) => (
                  <NumInput
                    key={f.key}
                    label={f.label}
                    value={vals[f.key]}
                    onChange={(v) => setVals({ ...vals, [f.key]: v })}
                  />
                ))}
              <div className="col-span-full">
                <button
                  type="button"
                  aria-expanded={showTrace}
                  onClick={() => setShowTrace((shown) => !shown)}
                  className="text-2xs uppercase tracking-wider text-ink-faint hover:text-ink transition-colors"
                >
                  {showTrace ? "− Fiber, sugar & sodium" : "+ Fiber, sugar & sodium"}
                </button>
              </div>
            </>
          )}

          {reference.kind === "unitless" ? (
            <label className="col-span-2 block">
              <span className="block text-2xs uppercase tracking-wider text-ink-faint">
                Helpings
              </span>
              <input
                type="number"
                min={0}
                step="any"
                value={multiple}
                onChange={(e) => setMultiple(e.target.value)}
                className="field num mt-0.5 w-full text-right scroll-mb-28"
              />
            </label>
          ) : showAmount || reference.kind === "per" || origin ? (
            <>
              <label className="block">
                <span className="block text-2xs uppercase tracking-wider text-ink-faint">
                  Amount
                </span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  className="field num mt-0.5 w-full text-right scroll-mb-28"
                  aria-label={
                    reference.kind === "per" ? "Amount to log" : "Amount, recorded on the entry"
                  }
                />
              </label>
              <Select
                value={unit}
                onChange={(e) => changeUnit(e.target.value as QuantityUnit)}
                aria-label="Amount unit"
                wrapClassName="self-end"
              >
                {offeredUnits.map((u) => (
                  <option key={u} value={u}>
                    {unitLabel(u)}
                  </option>
                ))}
              </Select>
            </>
          ) : (
            <div className="col-span-full flex items-center justify-between gap-3 border-t pt-2" style={{ borderColor: "var(--line-soft)" }}>
              <span className="text-2xs text-ink-faint">Amount is optional for a portion total.</span>
              <button
                type="button"
                onClick={() => setShowAmount(true)}
                className="shrink-0 text-2xs font-medium uppercase tracking-wider text-ink-dim hover:text-accent hover:underline"
              >
                + Record amount
              </button>
            </div>
          )}

          {/* Saving is available after the core entry is valid, without
              competing with the first decision: record the food. */}
          {canLog && (
            <div className="col-span-full flex flex-wrap items-center justify-end gap-3 pt-1">
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={saveFavorite}
                  disabled={saving || savingAux}
                  className="text-2xs text-accent hover:underline disabled:opacity-50"
                >
                  ★ favorite
                </button>
                {per100Basis && (
                  <button
                    type="button"
                    onClick={saveProduct}
                    disabled={saving || savingAux}
                    className="text-2xs text-accent hover:underline disabled:opacity-50"
                  >
                    ⬚ save label
                  </button>
                )}
              </div>
            </div>
          )}

          {/* What the row will say, before it says it. Under a label this is the
              only place the arithmetic is visible. */}
          <div
            className="sticky bottom-0 col-span-full -mx-3 -mb-3 flex items-baseline gap-2 border-t px-3 pb-3 pt-2.5 sm:static sm:mb-0"
            style={{ borderColor: "var(--line-soft)", background: "var(--panel)" }}
          >
            {!touched ? (
              <div className="flex-1 flex items-baseline justify-between text-2xs text-ink-faint">
                <span>Enter a food and calories to preview it.</span>
                <span className="hidden sm:inline text-ink-faint/80">
                  Tip: AI assistant can log via MCP
                </span>
              </div>
            ) : problem ? (
              <p className="flex-1 text-2xs text-over">{problem}</p>
            ) : (
              <p className="num flex-1 text-2xs text-ink-faint">
                <span className="text-sm font-semibold text-ink">{result.calories}</span> kcal
                <span className="ml-2">
                  P{result.protein} C{result.carbs} F{result.fat}
                </span>
                {/* In "as eaten" the amount annotates rather than multiplies, and
                    the difference is invisible unless the preview names it. */}
                {reference.kind === "portion" && hasAmount && (
                  <span className="ml-2 text-ink-faint">
                    · {formatQuantity(enteredAmount, unit)} recorded
                  </span>
                )}
              </p>
            )}
            <button type="submit" disabled={!canLog} className="btn btn-primary shrink-0">
              {saving ? "Adding…" : "Log"}
            </button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

/** A labelled band inside the results list. Renders nothing when it is empty. */
function Group({
  label,
  hint,
  note,
  children,
}: {
  label: string;
  hint?: string;
  note?: string;
  children: React.ReactNode[];
}) {
  const items = children.filter(Boolean);
  if (items.length === 0 && !note) return null;
  return (
    <div>
      <div
        className="flex items-baseline justify-between border-b px-2.5 py-1"
        style={{ borderColor: "var(--line)", background: "var(--panel-2)" }}
      >
        <span className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">{label}</span>
        {(note ?? hint) && <span className="text-2xs text-ink-faint">{note ?? hint}</span>}
      </div>
      {items.length > 0 && (
        <ul className="divide-y divide-line-soft">
          {items}
        </ul>
      )}
    </div>
  );
}

function ResultRow({
  name,
  note,
  figure,
  onPick,
}: {
  name: string;
  note: string;
  figure: string;
  onPick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onPick}
        className="flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-panel-2"
      >
        <span className="min-w-0 flex-1 truncate text-sm text-ink">{name}</span>
        <span className="num shrink-0 text-2xs text-ink-faint">{note}</span>
        <span className="num w-10 shrink-0 text-right text-sm font-semibold text-ink">
          {figure}
        </span>
      </button>
    </li>
  );
}

function NumInput({
  value,
  onChange,
  label,
  required,
  className = "",
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  required?: boolean;
  className?: string;
}) {
  return (
    <label className={`block ${className}`}>
      <span className="block text-2xs uppercase tracking-wider text-ink-faint">{label}</span>
      <input
        type="number"
        min={0}
        step="any"
        required={required}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="field num mt-0.5 w-full text-right scroll-mb-28"
      />
    </label>
  );
}
