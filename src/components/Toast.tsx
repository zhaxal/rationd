"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

type ToastKind = "success" | "error" | "info";
/** An optional recovery affordance, so a destructive action need not be final. */
export interface ToastAction {
  label: string;
  onAct: () => void | Promise<void>;
}
interface Toast {
  id: number;
  message: string;
  kind: ToastKind;
  action?: ToastAction;
}

const MAX_ACTIVE_TOASTS = 3;

const ToastContext = createContext<
  (message: string, kind?: ToastKind, action?: ToastAction) => void
>(() => {});

export function useToast() {
  return useContext(ToastContext);
}

let toastPortalCache: HTMLElement | null = null;
const toastPortalListeners = new Set<() => void>();

function getToastPortalRoot(): HTMLElement {
  const existing = document.getElementById("app-toast-root");
  if (existing) return existing;
  const root = document.createElement("div");
  root.id = "app-toast-root";
  document.body.appendChild(root);
  return root;
}

function subscribeToastPortal(cb: () => void) {
  toastPortalListeners.add(cb);
  if (!toastPortalCache && typeof document !== "undefined") {
    queueMicrotask(() => {
      if (!toastPortalCache) {
        toastPortalCache = getToastPortalRoot();
        for (const listener of toastPortalListeners) listener();
      }
    });
  }
  return () => {
    toastPortalListeners.delete(cb);
  };
}

function getToastPortalSnapshot() {
  return toastPortalCache;
}

function getToastPortalServerSnapshot() {
  return null;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const portalRoot = useSyncExternalStore(
    subscribeToastPortal,
    getToastPortalSnapshot,
    getToastPortalServerSnapshot,
  );

  const push = useCallback(
    (message: string, kind: ToastKind = "success", action?: ToastAction) => {
      const id = Date.now() + Math.random();
      setToasts((t) => [...t, { id, message, kind, action }].slice(-MAX_ACTIVE_TOASTS));
    },
    [],
  );

  const dismiss = useCallback((id: number) => setToasts((list) => list.filter((t) => t.id !== id)), []);

  const region = (
    <div
      data-toast-container
      aria-label="Notifications"
      className="pointer-events-none fixed inset-x-0 z-[70] max-h-[45dvh] overflow-y-auto px-3"
      style={{ bottom: "calc(5.25rem + env(safe-area-inset-bottom))" }}
    >
      {/* Stable live regions announce additions without moving keyboard focus. */}
      <div role="status" aria-live="polite" aria-relevant="additions text" className="flex flex-col items-center gap-2">
        {toasts.filter((t) => t.kind !== "error").map((t) => <ToastMessage key={t.id} toast={t} onDismiss={dismiss} />)}
      </div>
      <div role="alert" aria-live="assertive" aria-relevant="additions text" className="mt-2 flex flex-col items-center gap-2">
        {toasts.filter((t) => t.kind === "error").map((t) => <ToastMessage key={t.id} toast={t} onDismiss={dismiss} />)}
      </div>
    </div>
  );

  return (
    <ToastContext.Provider value={push}>
      {children}
      {portalRoot ? createPortal(region, portalRoot) : null}
    </ToastContext.Provider>
  );
}

function ToastMessage({ toast: t, onDismiss }: { toast: Toast; onDismiss: (id: number) => void }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    // Errors and recovery actions remain until used or explicitly dismissed.
    if (t.action || t.kind === "error" || hovered || focused) return;
    const timer = setTimeout(() => onDismiss(t.id), 4000);
    return () => clearTimeout(timer);
  }, [t, hovered, focused, onDismiss]);

  async function act() {
    if (!t.action || pending) return;
    setPending(true);
    try {
      await t.action.onAct();
      onDismiss(t.id);
    } catch {
      setFailure("Could not undo. Try again.");
    } finally { setPending(false); }
  }

  return (
    <div
      onPointerEnter={(e) => {
        if (e.pointerType !== "touch") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
      className={`motion-toast pointer-events-auto flex w-full max-w-xl items-center gap-2 rounded px-3 py-2 text-sm font-medium shadow-lg ${t.kind === "success" ? "bg-accent" : t.kind === "error" ? "bg-over" : "bg-ink"} text-panel`}
    >
      <span className="min-w-0 flex-1 break-words">{failure ?? t.message}</span>
      {t.action && <button type="button" onClick={act} disabled={pending} className="shrink-0 border-l px-2 text-xs font-semibold" style={{ borderColor: "currentColor" }}>
        {pending ? "Undoing…" : t.action.label}
      </button>}
      <button type="button" onClick={() => onDismiss(t.id)} disabled={pending} aria-label={`Dismiss: ${t.message}`} className="glyph-btn">
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
