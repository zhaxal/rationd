"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ImagePlus, Send, Sparkles, Trash2, X } from "lucide-react";
import { PROVIDER_LABELS } from "@/lib/ai-models";
import {
  api,
  type AiChatImage,
  type AiMutatedFlags,
  type AiSettingsResponse,
  type AiToolCallSummary,
} from "@/lib/api-client";
import { Header } from "@/components/Panel";

interface UiMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  images?: AiChatImage[];
  toolCalls?: AiToolCallSummary[];
}

const QUICK_PROMPTS = [
  { label: "Log a meal", prompt: "Log what I ate: " },
  { label: "Scan nutrition label", prompt: "Save this nutrition label to my catalog and log a serving." },
  {
    label: "Draft today's Upper Day",
    prompt: "Create today's Upper Day workout with my previous Upper Day weights in comments for progressive overload.",
  },
  { label: "Today's macro summary", prompt: "How are my calories and macros looking today?" },
];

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
      <Header sub={providerLabel}>AI Assistant</Header>

      {loadingSettings ? (
        <div className="panel p-4 text-xs text-ink-faint">Checking AI configuration…</div>
      ) : !settings?.configured ? (
        <section className="panel p-4">
          <div className="flex items-start gap-2.5">
            <Sparkles size={18} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
            <div className="space-y-2">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-ink">
                Connect your own AI key
              </h2>
              <p className="text-xs leading-relaxed text-ink-dim">
                Add a Gemini, OpenAI, Anthropic, or OpenAI-compatible API key in Settings to snap nutrition labels, receipts, or meals and draft progressive-overload workouts directly inside rationd.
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
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between px-0.5 text-2xs text-ink-faint">
            <span>
              Active date <span className="num text-ink-dim">{date}</span>
            </span>
            {messages.length > 0 && (
              <button
                type="button"
                onClick={clearChat}
                className="inline-flex items-center gap-1 text-ink-faint hover:text-ink"
              >
                <Trash2 size={12} aria-hidden="true" />
                Clear chat
              </button>
            )}
          </div>

          {messages.length === 0 ? (
            <section className="panel p-3">
              <p className="text-xs text-ink-dim">
                Ask to log meals, attach a photo of a nutrition label, receipt, or plate, or draft today&apos;s workout with previous weights in comments.
              </p>
              <div className="mt-2.5 grid grid-cols-1 gap-1.5 min-[480px]:grid-cols-2">
                {QUICK_PROMPTS.map((qp) => (
                  <button
                    key={qp.label}
                    type="button"
                    onClick={() => applyQuickPrompt(qp.prompt)}
                    className="btn btn-ghost justify-start text-left text-2xs"
                    style={{
                      border: "1px solid var(--line-soft)",
                      background: "var(--panel-2)",
                    }}
                  >
                    {qp.label}
                  </button>
                ))}
              </div>
            </section>
          ) : (
            <div className="space-y-2">
              {messages.map((m) => (
                <div
                  key={m.id}
                  className={`panel p-3 ${
                    m.role === "user" ? "ml-6" : "mr-2"
                  }`}
                  style={
                    m.role === "user"
                      ? { background: "var(--panel-2)" }
                      : undefined
                  }
                >
                  <div className="mb-1 flex items-center justify-between text-2xs uppercase tracking-wider text-ink-faint">
                    <span>{m.role === "user" ? "You" : "Assistant"}</span>
                    {m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0 && (
                      <span className="num text-ink-faint">
                        {m.toolCalls.length} action{m.toolCalls.length === 1 ? "" : "s"}
                      </span>
                    )}
                  </div>

                  {m.images && m.images.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-1.5">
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

                  {m.toolCalls && m.toolCalls.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-1">
                      {m.toolCalls.map((tc, idx) => (
                        <span
                          key={`${tc.name}-${idx}`}
                          title={tc.summary}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs"
                          style={{
                            background: "var(--panel-2)",
                            border: "1px solid var(--line-soft)",
                            color: "var(--ink-dim)",
                          }}
                        >
                          <span
                            className="inline-block h-1.5 w-1.5 rounded-full"
                            style={{ background: tc.ok ? "var(--ok)" : "var(--over)" }}
                          />
                          <span className="num">{tc.name}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  {m.text && (
                    <div className="whitespace-pre-wrap text-xs leading-relaxed text-ink">
                      {m.text}
                    </div>
                  )}
                </div>
              ))}

              {sending && (
                <div className="panel mr-2 p-3 text-xs text-ink-faint">
                  Thinking…
                </div>
              )}
              <div ref={endRef} />
            </div>
          )}

          {error && (
            <p
              role="alert"
              className="rounded px-2.5 py-1.5 text-xs"
              style={{
                background: "color-mix(in srgb, var(--over) 10%, transparent)",
                color: "var(--over)",
              }}
            >
              {error}
            </p>
          )}

          <div
            className="panel sticky bottom-20 z-20 p-2.5"
            style={{ boxShadow: "0 4px 16px rgba(0,0,0,0.06)" }}
          >
            {pendingImages.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5">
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

            <div className="flex items-end gap-1.5">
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
                className="btn btn-ghost shrink-0 px-2.5 py-2"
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
                className="field min-h-[38px] flex-1 resize-none leading-5"
                disabled={sending}
              />

              <button
                type="button"
                onClick={() => void sendMessage()}
                disabled={sending || (!input.trim() && pendingImages.length === 0)}
                aria-label="Send message"
                className="btn btn-primary shrink-0 px-3 py-2"
              >
                <Send size={16} />
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
