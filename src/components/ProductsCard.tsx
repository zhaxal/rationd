"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type Product } from "@/lib/api-client";
import { useDataVersion } from "@/lib/data-version";
import { macroStrings, parseMacros, type MacroStrings } from "@/lib/macros";
import {
  baseUnitFor,
  formatQuantity,
  unitLabel,
  SERVING_UNITS,
  type Basis,
  type ServingUnit,
} from "@/lib/units";
import Select from "./Select";
import { useToast } from "./Toast";
import { Dialog } from "./Dialog";

/**
 * The label catalog.
 *
 * Logging a product happens in Add food now, alongside every other way of
 * finding a food — a saved label is a source of numbers, not a separate way to
 * eat. What is left here is the catalog itself: read the numbers back, correct
 * the ones a photograph or Open Food Facts got wrong, and delete what is gone.
 * Correcting matters because most of these rows were written by the assistant,
 * and the product's second principle asks each front door to make the other's
 * work verifiable.
 */

const PER_100_FIELDS = [
  { key: "calories", label: "kcal" },
  { key: "protein", label: "Protein g" },
  { key: "carbs", label: "Carbs g" },
  { key: "fat", label: "Fat g" },
  { key: "fiber", label: "Fiber g" },
  { key: "sugar", label: "Sugar g" },
  { key: "sodium", label: "Sodium mg" },
] as const;

export default function ProductsCard() {
  const toast = useToast();
  const [q, setQ] = useState("");
  const [products, setProducts] = useState<Product[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  // Products written behind this card's back (Add food saves, barcode
  // auto-saves, AI runs) bump the shared version; refetch when they do
  // instead of showing the list from when the card mounted.
  const productsVersion = useDataVersion("products");

  const reload = useCallback(() => {
    setReloadSeq((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const query = q.trim();
    const t = setTimeout(() => {
      setError(null);
      api
        .listProducts(query || undefined)
        .then(({ products: next }) => {
          if (cancelled) return;
          setProducts(next);
          setLoaded(true);
        })
        .catch((e) => {
          if (cancelled) return;
          setError(e instanceof Error ? e.message : "Could not load saved labels");
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [q, reloadSeq, productsVersion]);

  async function remove(p: Product) {
    try {
      await api.deleteProduct(p.id);
      setProducts((prev) => prev.filter((x) => x.id !== p.id));
      // Re-saving restores the label without re-reading it. Values are the ones
      // already on screen, so this needs no extra request to prepare.
      toast(`Deleted ${p.name}`, "info", {
        label: "Undo",
        onAct: async () => {
          await api.saveProduct({
            name: p.name,
            brand: p.brand ?? undefined,
            barcode: p.barcode ?? undefined,
            calories: p.calories,
            protein: p.protein,
            carbs: p.carbs,
            fat: p.fat,
            fiber: p.fiber,
            sugar: p.sugar,
            sodium: p.sodium,
            basis: p.basis,
            servingSize: p.servingSize ?? undefined,
            servingUnit: p.servingUnit ?? undefined,
          });
          reload();
        },
      });
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed to delete", "error");
    }
  }

  const base = (p: Product) => baseUnitFor(p.basis as Basis);
  const activeProduct = products.find((product) => product.id === editing) ?? null;

  return (
    <div>
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search saved labels…"
        aria-label="Search saved labels"
        className="field w-full"
      />

      {error && <div className="mt-2 text-xs text-ink-dim" role="alert">
        <p>Saved labels could not be refreshed. {error}</p>
        <button type="button" onClick={reload} className="btn btn-ghost mt-2">Retry</button>
      </div>}
      {products.length === 0 ? (!error && (
        <p className="mt-3 text-xs text-ink-faint">
          {!loaded ? "Loading…" : q
            ? `Nothing matches “${q}”.`
            : "No labels saved yet. Scan a barcode in Add food, or photograph a nutrition label and ask your AI assistant to save it — it only has to read the label once."}
        </p>)
      ) : (
        <ul className="mt-2 divide-y divide-line-soft">
          {products.map((p) => (
              <li key={p.id} className="py-2">
                <div className="flex items-baseline justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setEditing(p.id)}
                    className="min-w-0 flex-1 truncate text-left text-sm text-ink hover:text-accent"
                    title="Correct these values"
                  >
                    {p.name}
                    {p.brand && <span className="text-ink-faint"> · {p.brand}</span>}
                  </button>
                  <span className="num shrink-0 text-2xs text-ink-faint">
                    {p.calories}kcal/100{base(p)}
                  </span>
                  <button
                    type="button"
                    onClick={() => remove(p)}
                    className="glyph-btn shrink-0 text-2xs text-ink-faint transition-colors hover:text-over"
                    aria-label={`Delete ${p.name}`}
                  >
                    ✕
                  </button>
                </div>
                <p className="num mt-0.5 text-2xs text-ink-faint">
                  P{p.protein} C{p.carbs} F{p.fat}
                  {p.servingSize
                    ? ` · serving ${formatQuantity(p.servingSize, (p.servingUnit ?? base(p)) as ServingUnit)}`
                    : ""}
                  {p.source !== "manual" ? ` · ${p.source}` : ""}
                </p>
              </li>
          ))}
        </ul>
      )}

      {/* Always rendered (not gated on activeProduct) so closing it
          animates out — conditionally mounting would remove Dialog from the
          tree the instant editing clears, before it gets a frame to play
          its exit. */}
      <ProductEditor
        product={activeProduct}
        open={editing !== null}
        onCancel={() => setEditing(null)}
        onSaved={(updated) => {
          setProducts((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
          setEditing(null);
          toast(`Updated ${updated.name}`);
        }}
      />
    </div>
  );
}

function ProductEditor({
  product,
  open,
  onCancel,
  onSaved,
}: {
  product: Product | null;
  open: boolean;
  onCancel: () => void;
  onSaved: (p: Product) => void;
}) {
  const toast = useToast();
  // Retained across a close so the panel still has something to show while
  // it fades out, rather than going blank the instant `product` clears.
  const [activeProduct, setActiveProduct] = useState(product);
  const [name, setName] = useState("");
  const [brand, setBrand] = useState("");
  const [basis, setBasis] = useState<Basis>("100g");
  const [vals, setVals] = useState<MacroStrings>({
    calories: "", protein: "", carbs: "", fat: "", fiber: "", sugar: "", sodium: "",
  });
  const [servingSize, setServingSize] = useState("");
  const [servingUnit, setServingUnit] = useState<ServingUnit>("g");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  // Which product id the fields currently hold, so a background list
  // refresh (same id, new object reference) never clobbers an in-progress
  // edit, but reopening — even the same product — loads its current values.
  const loadedId = useRef<string | null>(null);

  // Layout effect, not a passive one: the fields must be populated in the
  // same commit `open` turns true, or the dialog opens empty for a frame
  // before this catches up.
  useLayoutEffect(() => {
    if (!open) {
      loadedId.current = null;
      return;
    }
    if (!product || loadedId.current === product.id) return;
    loadedId.current = product.id;
    setActiveProduct(product);
    setName(product.name);
    setBrand(product.brand ?? "");
    setBasis(product.basis as Basis);
    setVals(macroStrings(product));
    setServingSize(product.servingSize != null ? String(product.servingSize) : "");
    setServingUnit((product.servingUnit ?? baseUnitFor(product.basis as Basis)) as ServingUnit);
  }, [open, product]);

  if (!activeProduct) return null;

  async function save() {
    if (!activeProduct || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const size = Number(servingSize);
      const hasServing = servingSize.trim() !== "" && Number.isFinite(size) && size > 0;
      const parsedMacros = parseMacros(vals);
      const { product: updated } = await api.updateProduct(activeProduct.id, {
        name: name.trim(),
        brand: brand.trim() || null,
        basis,
        ...parsedMacros,
        calories: Math.round(parsedMacros.calories),
        servingSize: hasServing ? size : null,
        servingUnit: hasServing ? servingUnit : null,
      });
      onSaved(updated);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not save", "error");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={`Edit ${activeProduct.name}`}
      description={`Saved label · values per ${activeProduct.basis === "100ml" ? "100 ml" : "100 g"}`}
      size="md"
      bodyClassName="p-3"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
        className="grid grid-cols-2 gap-1.5 min-[420px]:grid-cols-4"
      >
        <label className="col-span-2 block min-[420px]:col-span-4">
          <span className="block text-2xs uppercase tracking-wider text-ink-faint">Name</span>
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="field mt-0.5 w-full"
          />
        </label>
        <label className="block">
          <span className="block text-2xs uppercase tracking-wider text-ink-faint">Brand</span>
          <input
            value={brand}
            onChange={(e) => setBrand(e.target.value)}
            className="field mt-0.5 w-full"
          />
        </label>
        <label className="block">
          <span className="block text-2xs uppercase tracking-wider text-ink-faint">
            Values per
          </span>
          <Select
            value={basis}
            onChange={(e) => {
              const nextBasis = e.target.value as Basis;
              setBasis(nextBasis);
              if (nextBasis === "100ml" && (servingUnit === "g" || servingUnit === "oz")) {
                setServingUnit("ml");
              } else if (nextBasis === "100g" && (servingUnit === "ml" || servingUnit === "floz")) {
                setServingUnit("g");
              }
            }}
            aria-label="Values per"
            className="mt-0.5"
          >
            <option value="100g">100 g</option>
            <option value="100ml">100 ml</option>
          </Select>
        </label>

        {PER_100_FIELDS.map(({ key, label }) => (
          <label key={key} className="block">
            <span className="block text-2xs uppercase tracking-wider text-ink-faint">{label}</span>
            <input
              type="number"
              min={0}
              step="any"
              value={vals[key]}
              onChange={(e) => setVals({ ...vals, [key]: e.target.value })}
              className="field num mt-0.5 w-full text-right"
            />
          </label>
        ))}
        <div />

        <label className="block">
          <span className="block text-2xs uppercase tracking-wider text-ink-faint">Serving</span>
          <input
            type="number"
            min={0}
            step="any"
            value={servingSize}
            onChange={(e) => setServingSize(e.target.value)}
            className="field num mt-0.5 w-full text-right"
          />
        </label>
        <Select
          value={servingUnit}
          onChange={(e) => setServingUnit(e.target.value as ServingUnit)}
          aria-label="Serving unit"
          wrapClassName="self-end"
        >
          {SERVING_UNITS.map((u) => (
            <option key={u} value={u}>
              {unitLabel(u)}
            </option>
          ))}
        </Select>
        <div
          className="sticky bottom-0 col-span-2 -mx-3 -mb-3 mt-1 flex gap-2 border-t px-3 pb-3 pt-2 min-[420px]:col-span-4"
          style={{ borderColor: "var(--line)", background: "var(--panel)" }}
        >
          <button type="submit" disabled={saving || !name.trim()} className="btn btn-primary flex-1">
            {saving ? "Saving…" : "Save label"}
          </button>
          <button type="button" onClick={onCancel} className="btn btn-ghost flex-1">
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}
