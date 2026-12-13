"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ImagePlus, ArrowUp, Sparkles, Trash2, X } from "lucide-react";
import { PROVIDER_LABELS } from "@/lib/ai-models";
import {
  api,
  type AiChatImage,
  type AiMutatedFlags,
  type AiSettingsResponse,
  type AiToolCallSummary,
} from "@/lib/api-client";
import ChatMarkdown from "@/components/ChatMarkdown";

interface UiMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  images?: AiChatImage[];
  toolCalls?: AiToolCallSummary[];
}

const QUICK_PROMPTS = [
  { label: "200g air-fried chicken breast", prompt: "Log 200g air-fried chicken breast" },
  { label: "Scan a nutrition label", prompt: "Save this nutrition label to my catalog and log a serving." },
  {
    label: "Draft today's Upper Day",
    prompt: "Create today's Upper Day workout with my previous Upper Day weights in comments for progressive overload.",
  },
  { label: "How are my macros today?", prompt: "How are my calories and macros looking today?" },
];

const TOOL_LABELS: Record<string, string> = {
  log_meal: "Logged meal",
  log_meal_items: "Logged meal items",
  log_meals: "Logged meals",
  update_meal: "Updated meal",
  delete_meal: "Deleted meal",
  save_product: "Saved product",
  delete_product: "Deleted product",
  search_products: "Checked catalog",
  lookup_barcode: "Looked up barcode",
  web_search: "Searched web",
  draft_workout_from_previous: "Drafted workout",
  log_workout: "Logged workout",
  import_workouts: "Imported workouts",
  get_summary: "Read summary",
  get_entries: "Read entries",
  get_workout: "Read workout",
  get_exercise_history: "Checked exercise history",
  suggest_next_workout: "Suggested workout",
  set_goals: "Updated goals",
  log_weight: "Logged weight",
};

function formatToolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name.replace(/_/g, " ");
}

export function aiChatStorageKey(userId: string): string {
  return `rationd.ai.chat.${userId}`;
}

export function clearAiChatHistory(userId?: string): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    if (userId) {
      sessionStorage.removeItem(aiChatStorageKey(userId));
      return;
    }
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith("rationd.ai.chat.")) keys.push(k);
    }
    for (const k of keys) sessionStorage.removeItem(k);
  } catch {
    // Ignore unavailable storage
  }
}

async function resizeImageToJpeg(file: File): Promise<AiChatImage> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read image"));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Could not decode image"));
    el.src = dataUrl;
  });

  const maxDim = 1280;
  let { width, height } = img;
  if (width > maxDim || height > maxDim) {
    const scale = maxDim / Math.max(width, height);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    const b64 = dataUrl.split(",")[1] || "";
    return { mimeType: file.type || "image/jpeg", data: b64 };
  }
  ctx.drawImage(img, 0, 0, width, height);
  const outUrl = canvas.toDataURL("image/jpeg", 0.82);
  return {
    mimeType: "image/jpeg",
    data: outUrl.split(",")[1] || "",
  };
}

export default function AiChatTab({
  userId,
  date,
  onOpenSettings,
  onMutated,
}: {
  userId: string;
  date: string;
  onOpenSettings: () => void;
  onMutated: (flags: AiMutatedFlags) => void;
}) {
  const [settings, setSettings] = useState<AiSettingsResponse | null>(null);
  const [loadingSettings, setLoadingSettings] = useState(true);
  const [messages, setMessages] = useState<UiMessage[]>(() => {
    if (!userId || typeof sessionStorage === "undefined") return [];
    try {
      const raw = sessionStorage.getItem(aiChatStorageKey(userId));
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (m): m is UiMessage =>
          Boolean(m) &&
          typeof m === "object" &&
          (m.role === "user" || m.role === "assistant") &&
          typeof m.text === "string",
      );
    } catch {
      return [];
    }
  });
  const [input, setInput] = useState("");
  const [pendingImages, setPendingImages] = useState<AiChatImage[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getAiSettings()
      .then((res) => {
        if (!cancelled) setSettings(res);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingSettings(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!userId || typeof sessionStorage === "undefined") return;
    try {
      // Omit large base64 images from sessionStorage to avoid quota overflow.
      const compact = messages.slice(-20).map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
      }));
      sessionStorage.setItem(aiChatStorageKey(userId), JSON.stringify(compact));
    } catch {
      // Ignore quota errors
    }
  }, [messages, userId]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, sending]);

  const handleFiles = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setError(null);
    const remaining = Math.max(0, 4 - pendingImages.length);
    const selected = Array.from(files).slice(0, remaining);
    if (selected.length === 0) {
      setError("Maximum 4 photos per message");
      return;
    }
    try {
      const processed = await Promise.all(selected.map((f) => resizeImageToJpeg(f)));
      setPendingImages((prev) => [...prev, ...processed].slice(0, 4));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not process image");
    }
  }, [pendingImages.length]);

  const sendMessage = useCallback(async () => {
    if (sending) return;
    const trimmed = input.trim();
    if (!trimmed && pendingImages.length === 0) return;

    setError(null);
    const userMsg: UiMessage = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role: "user",
      text: trimmed,
      ...(pendingImages.length > 0 ? { images: pendingImages } : {}),
    };

    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    setInput("");
    setPendingImages([]);
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    setSending(true);

    try {
      const payloadMessages = nextHistory.slice(-20).map((m) => ({
        role: m.role,
        text: m.text,
        ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
      }));

      const res = await api.sendAiChat({
        messages: payloadMessages,
        currentDate: date,
      });

      setMessages((prev) => [
        ...prev,
        {
          id: `${Date.now()}-reply`,
          role: "assistant",
          text: res.reply,
          toolCalls: res.toolCalls,
        },
      ]);

      if (res.mutated.food || res.mutated.workout || res.mutated.goals || res.mutated.weight) {
        onMutated(res.mutated);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reach AI assistant");
    } finally {
      setSending(false);
    }
  }, [date, input, messages, onMutated, pendingImages, sending]);

  function clearChat() {
    setMessages([]);
    setError(null);
    if (userId) clearAiChatHistory(userId);
  }

  function applyQuickPrompt(prompt: string) {
    setInput(prompt);
    setTimeout(() => {
      textareaRef.current?.focus();
    }, 0);
  }

  const providerLabel = settings?.configured
    ? `${PROVIDER_LABELS[settings.provider]} · ${settings.model}`
    : undefined;

  return (
    <>
      {loadingSettings ? (
        <div className="py-8 text-center text-xs text-ink-faint">Checking AI configuration…</div>
      ) : !settings?.configured ? (
        <div className="flex min-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom)-8.5rem)] flex-col">
          <div className="mb-4 flex items-center justify-between gap-2 border-b border-line-soft pb-2.5">
            <div className="flex items-baseline gap-2">
              <h1 className="text-sm font-semibold uppercase tracking-widest text-ink">AI</h1>
              <span className="num text-2xs text-ink-faint">{date}</span>
            </div>
          </div>

          <section className="panel my-auto p-5">
            <div className="flex items-start gap-3">
              <Sparkles size={18} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
              <div className="space-y-3">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-ink">
                  Connect your own AI key
                </h2>
                <p className="text-sm leading-relaxed text-ink-dim">
                  Add a Gemini, OpenAI, Anthropic, or OpenAI-compatible API key in Settings to log meals by text, snap nutrition labels or receipts, and draft progressive-overload workouts directly inside rationd.
                </p>
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="btn btn-primary"
                >
                  Open Settings
                </button>
              </div>
            </div>
          </section>
        </div>
      ) : (
        <div className="flex min-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom)-8.5rem)] flex-col">
          <div className="mb-4 flex items-center justify-between gap-2 border-b border-line-soft pb-2.5">
            <div className="flex items-baseline gap-2">
              <h1 className="text-sm font-semibold uppercase tracking-widest text-ink">AI</h1>
              <span className="num text-2xs text-ink-faint">{date}</span>
            </div>
            <div className="flex items-center gap-2">
              <span
                title={providerLabel}
                className="num max-w-[160px] truncate rounded border border-line-soft bg-panel-2 px-2 py-0.5 text-2xs text-ink-dim"
              >
                {settings.model}
              </span>
              {messages.length > 0 && (
                <button
                  type="button"
                  onClick={clearChat}
                  className="inline-flex items-center gap-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                >
                  <Trash2 size={12} aria-hidden="true" />
                  Clear
                </button>
              )}
            </div>
          </div>

          {messages.length === 0 ? (
            <div className="my-auto py-8">
              <div className="mb-1.5 flex items-center gap-2">
                <Sparkles size={16} className="text-accent" aria-hidden="true" />
                <h2 className="text-base font-medium text-ink">What did you eat or train?</h2>
              </div>
              <p className="text-sm leading-relaxed text-ink-dim">
                Log meals by text, snap labels or receipts, or draft today&apos;s workout.
              </p>
              <div className="mt-5 grid grid-cols-1 gap-2 min-[480px]:grid-cols-2">
                {QUICK_PROMPTS.map((qp) => (
                  <button
                    key={qp.label}
                    type="button"
                    onClick={() => applyQuickPrompt(qp.prompt)}
                    className="motion-press flex min-h-[44px] items-center rounded border border-line bg-panel px-3.5 py-2.5 text-left text-xs text-ink-dim transition-colors hover:border-accent hover:text-ink"
                  >
                    {qp.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex-1 space-y-5 pb-6">
              {messages.map((m) =>
                m.role === "user" ? (
                  <div
                    key={m.id}
                    className="ml-auto max-w-[85%] rounded-lg border border-line bg-panel-2 px-3.5 py-2.5 text-sm leading-relaxed text-ink"
                  >
                    {m.images && m.images.length > 0 && (
                      <div className="mb-2 flex flex-wrap gap-2">
                        {m.images.map((img, idx) => (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            key={idx}
                            src={`data:${img.mimeType};base64,${img.data}`}
                            alt={`Attachment ${idx + 1}`}
                            className="h-20 w-20 rounded object-cover"
                            style={{ border: "1px solid var(--line)" }}
                          />
                        ))}
                      </div>
                    )}
                    {m.text && <div className="whitespace-pre-wrap">{m.text}</div>}
                  </div>
                ) : (
                  <div key={m.id} className="space-y-2">
                    {m.toolCalls && m.toolCalls.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {m.toolCalls.map((tc, idx) => (
                          <span
                            key={`${tc.name}-${idx}`}
                            title={tc.summary}
                            className="inline-flex items-center gap-1.5 rounded border border-line-soft bg-panel px-2 py-0.5 text-2xs text-ink-dim"
                          >
                            <span
                              className="inline-block h-1.5 w-1.5 rounded-full"
                              style={{ background: tc.ok ? "var(--ok)" : "var(--over)" }}
                            />
                            <span>{formatToolLabel(tc.name)}</span>
                          </span>
                        ))}
                      </div>
                    )}
                    {m.text && <ChatMarkdown text={m.text} />}
                  </div>
                ),
              )}

              {sending && (
                <div className="flex items-center gap-2 py-1 text-xs text-ink-faint">
                  <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                  <span>Thinking…</span>
                </div>
              )}
              <div ref={endRef} />
            </div>
          )}

          {error && (
            <p
              role="alert"
              className="mb-2 rounded px-3 py-2 text-xs"
              style={{
                background: "color-mix(in srgb, var(--over) 10%, transparent)",
                color: "var(--over)",
              }}
            >
              {error}
            </p>
          )}

          <div className="sticky bottom-[calc(4.25rem+env(safe-area-inset-bottom))] z-20 mt-auto bg-bg pt-2.5">
            <div className="rounded-lg border border-line bg-panel p-1.5 transition-colors focus-within:border-accent">
              {pendingImages.length > 0 && (
                <div className="flex flex-wrap gap-2 px-1.5 pb-2 pt-1">
                  {pendingImages.map((img, idx) => (
                    <div key={idx} className="relative">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={`data:${img.mimeType};base64,${img.data}`}
                        alt={`Pending ${idx + 1}`}
                        className="h-14 w-14 rounded object-cover"
                        style={{ border: "1px solid var(--line)" }}
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setPendingImages((prev) => prev.filter((_, i) => i !== idx))
                        }
                        aria-label="Remove image"
                        className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-ink text-panel"
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex items-end gap-1">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    void handleFiles(e.target.files);
                    e.target.value = "";
                  }}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={sending || pendingImages.length >= 4}
                  aria-label="Attach photo"
                  title="Attach photo (label, receipt, or meal)"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded text-ink-dim transition-colors hover:bg-panel-2 hover:text-ink disabled:opacity-40"
                >
                  <ImagePlus size={18} />
                </button>

                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={input}
                  onChange={(e) => {
                    setInput(e.target.value);
                    e.target.style.height = "auto";
                    e.target.style.height = `${Math.min(e.target.scrollHeight, 140)}px`;
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void sendMessage();
                    }
                  }}
                  placeholder='e.g. "Log 200g air-fried chicken breast" or attach a photo…'
                  className="min-h-[36px] flex-1 resize-none bg-transparent px-2 py-1.5 text-[16px] leading-5 text-ink placeholder:text-ink-faint outline-none sm:text-sm"
                  disabled={sending}
                />

                <button
                  type="button"
                  onClick={() => void sendMessage()}
                  disabled={sending || (!input.trim() && pendingImages.length === 0)}
                  aria-label="Send message"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-ink text-panel transition-opacity disabled:opacity-35"
                >
                  <ArrowUp size={16} />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
