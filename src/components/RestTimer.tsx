"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { Timer, X, Plus } from "lucide-react";
import { api } from "@/lib/api-client";
import { isPushAlertsEnabledHint } from "@/lib/push-client";

interface RestTimerProps {
  onTimerEnd?: () => void;
}

const STORAGE_PREFIX = "rationd.rest-timer.";
let activeUserId = "";

function storageKey(): string {
  return `${STORAGE_PREFIX}${activeUserId || "default"}`;
}

let audioContext: AudioContext | null = null;
let scheduledChime: {
  at: number;
  startAt: number;
  ctx: AudioContext;
  cancel: () => void;
} | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  try {
    const AudioContextClass =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!audioContext || audioContext.state === "closed") {
      audioContext = new AudioContextClass();
    }
    return audioContext;
  } catch {
    return null;
  }
}

function cancelScheduledChime() {
  if (!scheduledChime) return;
  scheduledChime.cancel();
  scheduledChime = null;
}

function enqueueChimeNodes(ctx: AudioContext, targetTime: number): boolean {
  try {
    const startAt = ctx.currentTime + Math.max(0, (targetTime - Date.now()) / 1000);
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(587.33, startAt); // D5
    osc.frequency.setValueAtTime(880, startAt + 0.15); // A5

    gain.gain.setValueAtTime(0.15, startAt);
    gain.gain.exponentialRampToValueAtTime(0.001, startAt + 0.6);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(startAt);
    osc.stop(startAt + 0.6);

    const entry = {
      at: targetTime,
      startAt,
      ctx,
      cancel: () => {
        try {
          osc.stop(ctx.currentTime);
        } catch {}
        try {
          osc.disconnect();
          gain.disconnect();
        } catch {}
      },
    };
    osc.onended = () => {
      if (scheduledChime === entry) scheduledChime = null;
    };
    scheduledChime = entry;
    return true;
  } catch {
    return false;
  }
}

function scheduleChime(targetTime: number): boolean {
  cancelScheduledChime();
  const ctx = getAudioContext();
  if (!ctx) return false;

  if (ctx.state === "running") {
    return enqueueChimeNodes(ctx, targetTime);
  }

  // iOS Safari leaves AudioContext interrupted/suspended on resume: await resume() before reading currentTime.
  void ctx
    .resume()
    .then(() => {
      if (timer.target === targetTime || targetTime <= Date.now() + 1000) {
        enqueueChimeNodes(ctx, targetTime);
      }
    })
    .catch(() => {});
  return true;
}

const CHIME_SLIP_SECONDS = 0.25;

function chimeHasSlipped(): boolean {
  const entry = scheduledChime;
  if (!entry || entry.ctx.currentTime >= entry.startAt) return false;
  const soundsAt = Date.now() + (entry.startAt - entry.ctx.currentTime) * 1000;
  return soundsAt - entry.at > CHIME_SLIP_SECONDS * 1000;
}

interface TimerSnapshot {
  timerId: string | null;
  target: number | null;
  total: number | null;
  remaining: number;
}

const IDLE: TimerSnapshot = { timerId: null, target: null, total: null, remaining: 0 };

let timer: TimerSnapshot = IDLE;
let hydratedKey = "";
let chimeQueued = false;
let stopWatching: (() => void) | null = null;
let wakeLockSentinel: WakeLockSentinel | null = null;
let wakeLockPending = false;
const listeners = new Set<() => void>();
const endHandlers = new Set<{ current?: () => void }>();
const globalEndCallbacks = new Set<() => void>();

function makeTimerId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `t-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function acquireWakeLock(): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    typeof document === "undefined" ||
    !("wakeLock" in navigator) ||
    document.visibilityState !== "visible" ||
    timer.target === null ||
    wakeLockSentinel ||
    wakeLockPending
  ) {
    return;
  }
  wakeLockPending = true;
  try {
    const sentinel = await navigator.wakeLock.request("screen");
    if (timer.target === null || document.visibilityState !== "visible") {
      await sentinel.release().catch(() => {});
      return;
    }
    wakeLockSentinel = sentinel;
    sentinel.addEventListener("release", () => {
      if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
    });
  } catch {
    // Wake Lock can reject under low-power mode or unpermitted frames
  } finally {
    wakeLockPending = false;
  }
}

function releaseWakeLock(): void {
  const s = wakeLockSentinel;
  wakeLockSentinel = null;
  if (s) {
    void s.release().catch(() => {});
  }
}

function syncPushTimerSchedule(timerId: string, target: number, totalSeconds: number): void {
  if (!isPushAlertsEnabledHint()) return;
  void api
    .scheduleRestTimerPush({
      timerId,
      fireAt: new Date(target).toISOString(),
      totalSeconds: Math.max(5, Math.min(7200, Math.round(totalSeconds))),
    })
    .catch(() => {});
}

function cancelPushTimerSchedule(keepalive = false): void {
  if (!isPushAlertsEnabledHint()) return;
  void api.cancelRestTimerPush({ keepalive }).catch(() => {});
}

export function subscribeRestTimerEnd(cb: () => void): () => void {
  hydrate();
  globalEndCallbacks.add(cb);
  return () => {
    globalEndCallbacks.delete(cb);
  };
}

export function setRestTimerUser(userId: string): void {
  if (activeUserId === userId) return;
  activeUserId = userId;
  hydratedKey = "";
  unwatch();
  releaseWakeLock();
  cancelScheduledChime();
  timer = IDLE;
  hydrate();
  listeners.forEach((l) => l());
}

export function clearRestTimerStorage(userId?: string): void {
  unwatch();
  releaseWakeLock();
  cancelScheduledChime();
  cancelPushTimerSchedule(true);
  chimeQueued = false;
  timer = IDLE;
  if (typeof localStorage !== "undefined") {
    try {
      if (userId) {
        localStorage.removeItem(`${STORAGE_PREFIX}${userId}`);
      } else {
        const keys: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(STORAGE_PREFIX)) keys.push(k);
        }
        for (const k of keys) localStorage.removeItem(k);
      }
    } catch {}
  }
  listeners.forEach((l) => l());
}

function secondsLeft(target: number) {
  return Math.max(0, Math.ceil((target - Date.now()) / 1000));
}

function setTimer(next: TimerSnapshot) {
  timer = next;
  try {
    if (next.target !== null && next.total !== null) {
      localStorage.setItem(
        storageKey(),
        JSON.stringify({ timerId: next.timerId, target: next.target, total: next.total }),
      );
    } else {
      localStorage.removeItem(storageKey());
    }
  } catch {}
  listeners.forEach((listener) => listener());
}

function unwatch() {
  stopWatching?.();
  stopWatching = null;
}

function watch(target: number) {
  unwatch();

  const tick = () => {
    if (timer.target === null) return;
    const remaining = secondsLeft(timer.target);
    if (remaining <= 0) finishTimer();
    else if (remaining !== timer.remaining) setTimer({ ...timer, remaining });
  };

  const onReturn = () => {
    if (document.visibilityState === "visible" && timer.target !== null) {
      if (chimeHasSlipped()) {
        chimeQueued = scheduleChime(timer.target);
      }
      void acquireWakeLock();
    }
    tick();
  };

  const interval = window.setInterval(tick, 250);
  const timeout = window.setTimeout(tick, Math.max(0, target - Date.now()) + 30);
  document.addEventListener("visibilitychange", onReturn);
  window.addEventListener("focus", onReturn);
  window.addEventListener("pageshow", onReturn);

  stopWatching = () => {
    window.clearInterval(interval);
    window.clearTimeout(timeout);
    document.removeEventListener("visibilitychange", onReturn);
    window.removeEventListener("focus", onReturn);
    window.removeEventListener("pageshow", onReturn);
  };
}

function startTimer(seconds: number) {
  const timerId = makeTimerId();
  const target = Date.now() + seconds * 1000;
  chimeQueued = scheduleChime(target);
  setTimer({ timerId, target, total: seconds, remaining: seconds });
  watch(target);
  void acquireWakeLock();
  syncPushTimerSchedule(timerId, target, seconds);
}

function addSeconds(sec: number) {
  if (timer.target === null) return;
  const timerId = timer.timerId || makeTimerId();
  const target = timer.target + sec * 1000;
  const total = (timer.total ?? 0) + sec;
  chimeQueued = scheduleChime(target);
  setTimer({ timerId, target, total, remaining: secondsLeft(target) });
  watch(target);
  void acquireWakeLock();
  syncPushTimerSchedule(timerId, target, total);
}

function dismissTimer() {
  unwatch();
  releaseWakeLock();
  cancelScheduledChime();
  cancelPushTimerSchedule(true);
  chimeQueued = false;
  setTimer(IDLE);
}

function notifyCompletionListeners() {
  for (const cb of globalEndCallbacks) cb();
  for (const handler of endHandlers) {
    if (handler.current) {
      handler.current();
    }
  }
}

function finishTimer() {
  if (timer.target === null) return;
  unwatch();
  releaseWakeLock();
  cancelPushTimerSchedule(true);

  if (!chimeQueued || chimeHasSlipped()) scheduleChime(Date.now());
  chimeQueued = false;

  setTimer({ timerId: null, target: null, total: timer.total, remaining: 0 });

  try {
    navigator.vibrate?.([150, 80, 150]);
  } catch {}

  notifyCompletionListeners();
}

let eventListenerAttached = false;

function hydrate() {
  if (typeof window === "undefined") return;
  const key = storageKey();
  if (hydratedKey === key) return;
  hydratedKey = key;

  if (!eventListenerAttached) {
    eventListenerAttached = true;
    window.addEventListener("start-rest-timer", (e: Event) => {
      const customEvent = e as CustomEvent<{ seconds?: number }>;
      startTimer(customEvent.detail?.seconds ?? 90);
    });
  }

  try {
    const stored = localStorage.getItem(key);
    if (!stored) return;
    const parsed = JSON.parse(stored) as { timerId?: unknown; target?: unknown; total?: unknown };
    const { target, total } = parsed;
    const timerId = typeof parsed.timerId === "string" && parsed.timerId ? parsed.timerId : makeTimerId();
    if (typeof target !== "number" || typeof total !== "number") {
      localStorage.removeItem(key);
      return;
    }

    const left = secondsLeft(target);
    if (left > 0) {
      chimeQueued = false;
      setTimer({ timerId, target, total, remaining: left });
      watch(target);
      void acquireWakeLock();
    } else {
      // Completed while the PWA was killed or backgrounded
      cancelPushTimerSchedule(true);
      setTimer({ timerId: null, target: null, total, remaining: 0 });
      scheduleChime(Date.now());
      try {
        navigator.vibrate?.([150, 80, 150]);
      } catch {}
      notifyCompletionListeners();
    }
  } catch {}
}

function subscribe(listener: () => void) {
  hydrate();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => timer;
const getServerSnapshot = () => IDLE;

export default function RestTimer({ onTimerEnd }: RestTimerProps) {
  const { target, total: totalSeconds, remaining: remainingSeconds } = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );

  const onTimerEndRef = useRef(onTimerEnd);
  useEffect(() => {
    onTimerEndRef.current = onTimerEnd;
  }, [onTimerEnd]);
  useEffect(() => {
    endHandlers.add(onTimerEndRef);
    return () => {
      endHandlers.delete(onTimerEndRef);
    };
  }, []);

  const formatTime = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${s < 10 ? "0" : ""}${s}`;
  };

  const PRESETS = [60, 90, 120, 180];

  if (totalSeconds === null) {
    return (
      <div
        className="motion-state-enter flex items-center justify-between border-t px-3 py-2 text-2xs"
        style={{ borderColor: "var(--line)", background: "var(--panel-2)" }}
      >
        <div className="flex items-center gap-1.5 text-ink-faint">
          <Timer size={14} className="text-ink-dim" aria-hidden="true" />
          <span className="text-2xs font-semibold uppercase tracking-wider">Rest Timer</span>
        </div>
        <div className="flex items-center gap-1">
          {PRESETS.map((sec) => {
            const mins = sec / 60;
            const label =
              sec < 60
                ? `${sec} seconds`
                : mins === 1
                  ? "1 minute"
                  : `${mins} minutes`;
            return (
              <button
                key={sec}
                type="button"
                onClick={() => startTimer(sec)}
                className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded px-2.5 py-1 text-xs text-ink-dim transition-colors hover:text-ink"
                style={{ background: "var(--panel)", border: "1px solid var(--line)" }}
                aria-label={`Start ${label} rest`}
              >
                <span className="num">{sec < 60 ? `${sec}s` : `${mins}m`}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  const progress = totalSeconds > 0 ? (remainingSeconds / totalSeconds) * 100 : 0;
  const isComplete = target === null;

  return (
    <div
      role="timer"
      aria-live="off"
      className="motion-state-enter relative flex items-center justify-between overflow-hidden border-t px-3 py-2.5 text-xs transition-colors"
      style={{
        borderColor: "var(--line)",
        background: isComplete ? "var(--panel-2)" : "var(--panel)",
      }}
    >
      {/* Background progress track */}
      <div
        className="pointer-events-none absolute bottom-0 left-0 top-0 w-full origin-left opacity-15 transition-transform duration-300"
        style={{
          transform: `scaleX(${progress / 100})`,
          background: isComplete ? "var(--ok)" : "var(--accent)",
        }}
      />

      <div className="relative z-10 flex items-center gap-2">
        <Timer
          size={16}
          className={isComplete ? "text-ok" : "text-accent"}
          aria-hidden="true"
        />
        {isComplete ? (
          <span
            role="status"
            aria-live="polite"
            className="text-xs font-semibold tracking-wide"
            style={{ color: "var(--ok)" }}
          >
            Rest Complete
          </span>
        ) : (
          <span className="num text-sm font-semibold tracking-tight text-ink">
            {formatTime(remainingSeconds)}
          </span>
        )}
      </div>

      <div className="relative z-10 flex items-center gap-1">
        {!isComplete && (
          <button
            type="button"
            onClick={() => addSeconds(30)}
            className="flex min-h-[36px] items-center gap-1 rounded px-2 py-1 text-2xs text-ink-dim transition-colors hover:text-ink"
            style={{ background: "var(--panel-2)", border: "1px solid var(--line)" }}
            aria-label="Add 30 seconds to rest"
          >
            <Plus size={12} aria-hidden="true" />
            <span className="num font-medium">30s</span>
          </button>
        )}
        <button
          type="button"
          onClick={dismissTimer}
          aria-label="Dismiss timer"
          className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded p-1 text-ink-faint transition-colors hover:text-ink"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
