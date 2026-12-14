"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import {
  DefaultChatTransport,
  getToolName,
  isToolUIPart,
  type FileUIPart,
  type UIMessage,
} from "ai";
import {
  ArrowDown,
  ArrowUp,
  ImagePlus,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useStickToBottom } from "use-stick-to-bottom";
import {
  getMutatedFlagsForTools,
  PROVIDER_LABELS,
  type AiMutatedFlags,
} from "@/lib/ai-models";
import { api, type AiSettingsResponse } from "@/lib/api-client";
import ChatMarkdown from "@/components/ChatMarkdown";

const QUICK_PROMPTS = [
  { label: "200g air-fried chicken breast", prompt: "Log 200g air-fried chicken breast" },
  { label: "Scan a nutrition label", prompt: "Save this nutrition label to my catalog and log a serving." },
  {
    label: "Draft today's Upper Day",
    prompt: "Create today's Upper Day workout with my previous Upper Day weights in comments for progressive overload.",
  },
  { label: "How are my macros today?", prompt: "How are my calories and macros looking today?" },
];

const TOOL_LABELS_DONE: Record<string, string> = {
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

const TOOL_LABELS_ACTIVE: Record<string, string> = {
  log_meal: "Logging meal…",
  log_meal_items: "Logging meal items…",
  log_meals: "Logging meals…",
  update_meal: "Updating meal…",
  delete_meal: "Deleting meal…",
  save_product: "Saving product…",
  delete_product: "Deleting product…",
  search_products: "Checking catalog…",
  lookup_barcode: "Looking up barcode…",
  web_search: "Searching web…",
  draft_workout_from_previous: "Drafting workout…",
  log_workout: "Logging workout…",
  import_workouts: "Importing workouts…",
  get_summary: "Reading summary…",
  get_entries: "Reading entries…",
  get_workout: "Reading workout…",
  get_exercise_history: "Checking exercise history…",
  suggest_next_workout: "Suggesting workout…",
  set_goals: "Updating goals…",
  log_weight: "Logging weight…",
};

function formatToolLabel(name: string, active: boolean): string {
  const map = active ? TOOL_LABELS_ACTIVE : TOOL_LABELS_DONE;
  if (map[name]) return map[name];
  const base = name.replace(/_/g, " ");
  return active ? `${base}…` : base;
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

function loadStoredMessages(userId: string): UIMessage[] {
  if (!userId || typeof sessionStorage === "undefined") return [];
  try {
    const raw = sessionStorage.getItem(aiChatStorageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: UIMessage[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const m = item as Record<string, unknown>;
      if (m.role !== "user" && m.role !== "assistant") continue;
      if (typeof m.id !== "string") continue;
      if (Array.isArray(m.parts)) {
        out.push(item as UIMessage);
      } else if (typeof m.text === "string" && m.text.trim()) {
        // Gracefully migrate any pre-streaming sessionStorage messages
        out.push({
          id: m.id,
          role: m.role,
          parts: [{ type: "text", text: m.text }],
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function resizeImageToJpeg(file: File): Promise<FileUIPart> {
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
    return {
      type: "file",
      mediaType: file.type || "image/jpeg",
      url: dataUrl,
    };
  }
  ctx.drawImage(img, 0, 0, width, height);
  const outUrl = canvas.toDataURL("image/jpeg", 0.82);
  return {
    type: "file",
    mediaType: "image/jpeg",
    url: outUrl,
  };
}

function summarizeToolOutput(output: unknown): string {
  if (typeof output === "string") {
    return output.split("\n")[0]?.slice(0, 140) || "Done";
  }
  if (output && typeof output === "object") {
    try {
      return JSON.stringify(output).slice(0, 140);
    } catch {
      return "Done";
    }
  }
  return "Done";
}

function formatChatError(err: Error | undefined): string | null {
  if (!err) return null;
  const msg = err.message?.trim();
  if (!msg) return "Failed to reach AI assistant";
  try {
    const parsed = JSON.parse(msg) as { error?: string; message?: string };
    if (typeof parsed.error === "string" && parsed.error) return parsed.error;
    if (typeof parsed.message === "string" && parsed.message) return parsed.message;
  } catch {
    // Plain text error message
  }
  return msg;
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
  const [input, setInput] = useState("");
  const [pendingImages, setPendingImages] = useState<FileUIPart[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const onMutatedRef = useRef(onMutated);

  useEffect(() => {
    onMutatedRef.current = onMutated;
  }, [onMutated]);

  const initialMessages = useMemo(() => loadStoredMessages(userId), [userId]);

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/api/ai/chat",
        prepareSendMessagesRequest: ({ messages: outgoing, body }) => ({
          body: {
            ...body,
            messages: outgoing.slice(-20),
          },
        }),
      }),
    [],
  );

  const {
    messages,
    setMessages,
    sendMessage,
    regenerate,
    stop,
    status,
    error: chatError,
    clearError,
  } = useChat({
    id: userId ? `rationd-chat-${userId}` : "rationd-chat",
    messages: initialMessages,
    transport,
    onFinish: ({ message }) => {
      const succeededTools: string[] = [];
      for (const part of message.parts) {
        if (isToolUIPart(part) && part.state === "output-available") {
          succeededTools.push(getToolName(part));
        }
      }
      if (succeededTools.length > 0) {
        const flags = getMutatedFlagsForTools(succeededTools);
        if (flags.food || flags.workout || flags.goals || flags.weight) {
          onMutatedRef.current(flags);
        }
      }
    },
  });

  const isBusy = status === "submitted" || status === "streaming";

  const { scrollRef, contentRef, isAtBottom, scrollToBottom } = useStickToBottom({
    initial: "instant",
    resize: "smooth",
  });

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
    if (isBusy) return;
    try {
      // Omit large base64 images from sessionStorage to avoid quota overflow.
      const compact: UIMessage[] = messages.slice(-20).map((m) => ({
        ...m,
        parts: m.parts.filter((p) => p.type !== "file"),
      }));
      sessionStorage.setItem(aiChatStorageKey(userId), JSON.stringify(compact));
    } catch {
      // Ignore quota errors
    }
  }, [messages, userId, isBusy]);

  const handleFiles = useCallback(
    async (files: FileList | File[] | null) => {
      if (!files || files.length === 0) return;
      setLocalError(null);
      const list = Array.from(files).filter((f) => f.type.startsWith("image/"));
      if (list.length === 0) return;
      const remaining = Math.max(0, 4 - pendingImages.length);
      const selected = list.slice(0, remaining);
      if (selected.length === 0) {
        setLocalError("Maximum 4 photos per message");
        return;
      }
      try {
        const processed = await Promise.all(selected.map((f) => resizeImageToJpeg(f)));
        setPendingImages((prev) => [...prev, ...processed].slice(0, 4));
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : "Could not process image");
      }
    },
    [pendingImages.length],
  );

  const submitMessage = useCallback(() => {
    if (isBusy) return;
    const trimmed = input.trim();
    if (!trimmed && pendingImages.length === 0) return;

    setLocalError(null);
    clearError();

    const parts: UIMessage["parts"] = [];
    if (trimmed) {
      parts.push({ type: "text", text: trimmed });
    }
    for (const img of pendingImages) {
      parts.push(img);
    }

    setInput("");
    setPendingImages([]);
    if (textareaRef.current) textareaRef.current.style.height = "auto";

    void sendMessage(
      {
        role: "user",
        parts,
      },
      { body: { currentDate: date } },
    );
    void scrollToBottom();
  }, [clearError, date, input, isBusy, pendingImages, scrollToBottom, sendMessage]);

  function clearChat() {
    if (isBusy) void stop();
    setMessages([]);
    setLocalError(null);
    clearError();
    if (userId) clearAiChatHistory(userId);
  }

  function applyQuickPrompt(prompt: string) {
    setInput(prompt);
    setTimeout(() => {
      textareaRef.current?.focus();
    }, 0);
  }

  const displayError = localError || formatChatError(chatError);

  const providerLabel = settings?.configured
    ? `${PROVIDER_LABELS[settings.provider]} · ${settings.model}`
    : undefined;

  const lastMessage = messages[messages.length - 1];
  const lastAssistantHasVisibleContent =
    lastMessage?.role === "assistant" &&
    lastMessage.parts.some(
      (p) => (p.type === "text" && p.text.trim().length > 0) || isToolUIPart(p),
    );
  const showThinkingIndicator =
    status === "submitted" || (status === "streaming" && !lastAssistantHasVisibleContent);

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
        <div className="flex h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom)-8.5rem)] flex-col">
          <div className="mb-3 flex shrink-0 items-center justify-between gap-2 border-b border-line-soft pb-2.5">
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
            <div className="relative min-h-0 flex-1">
              <div
                ref={scrollRef}
                className="h-full overflow-y-auto overscroll-contain pr-0.5"
              >
                <div ref={contentRef} className="space-y-5 pb-6">
                  {messages.map((m, msgIndex) => {
                    const isLast = msgIndex === messages.length - 1;
                    const isStreamingThis = isLast && m.role === "assistant" && status === "streaming";

                    if (m.role === "user") {
                      const fileParts = m.parts.filter(
                        (p): p is FileUIPart =>
                          p.type === "file" && Boolean(p.mediaType?.startsWith("image/")),
                      );
                      const textParts = m.parts.filter(
                        (p): p is { type: "text"; text: string } => p.type === "text",
                      );
                      const userText = textParts.map((p) => p.text).join("\n").trim();

                      return (
                        <div
                          key={m.id}
                          className="ml-auto max-w-[85%] rounded-lg border border-line bg-panel-2 px-3.5 py-2.5 text-sm leading-relaxed text-ink"
                        >
                          {fileParts.length > 0 && (
                            <div className="mb-2 flex flex-wrap gap-2">
                              {fileParts.map((img, idx) => (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                  key={`${m.id}-img-${idx}`}
                                  src={img.url}
                                  alt={`Attachment ${idx + 1}`}
                                  className="h-20 w-20 rounded object-cover"
                                  style={{ border: "1px solid var(--line)" }}
                                />
                              ))}
                            </div>
                          )}
                          {userText && <div className="whitespace-pre-wrap">{userText}</div>}
                        </div>
                      );
                    }

                    const toolParts = m.parts.filter((p) => isToolUIPart(p));
                    const textParts = m.parts.filter(
                      (p): p is { type: "text"; text: string } =>
                        p.type === "text" && p.text.length > 0,
                    );
                    const combinedText = textParts.map((p) => p.text).join("\n\n");

                    return (
                      <div key={m.id} className="space-y-2">
                        {toolParts.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {toolParts.map((tp, idx) => {
                              const toolName = getToolName(tp);
                              const isRunning =
                                tp.state === "input-streaming" || tp.state === "input-available";
                              const isError = tp.state === "output-error";
                              const tooltip = isError
                                ? tp.errorText || "Tool failed"
                                : tp.state === "output-available"
                                  ? summarizeToolOutput(tp.output)
                                  : undefined;

                              return (
                                <span
                                  key={tp.toolCallId || `${toolName}-${idx}`}
                                  title={tooltip}
                                  className="inline-flex items-center gap-1.5 rounded border border-line-soft bg-panel px-2 py-0.5 text-2xs text-ink-dim"
                                >
                                  <span
                                    className={`inline-block h-1.5 w-1.5 rounded-full ${
                                      isRunning ? "animate-pulse" : ""
                                    }`}
                                    style={{
                                      background: isRunning
                                        ? "var(--accent)"
                                        : isError
                                          ? "var(--over)"
                                          : "var(--ok)",
                                    }}
                                  />
                                  <span>{formatToolLabel(toolName, isRunning)}</span>
                                </span>
                              );
                            })}
                          </div>
                        )}

                        {combinedText && (
                          <ChatMarkdown text={combinedText} isAnimating={isStreamingThis} />
                        )}

                        {isLast && !isBusy && (
                          <div className="flex items-center gap-2 pt-0.5">
                            <button
                              type="button"
                              onClick={() => void regenerate({ body: { currentDate: date } })}
                              className="inline-flex items-center gap-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                              title="Regenerate response"
                            >
                              <RotateCcw size={11} aria-hidden="true" />
                              Retry
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {showThinkingIndicator && (
                    <div className="flex items-center gap-2 py-1 text-xs text-ink-faint">
                      <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                      <span>Thinking…</span>
                    </div>
                  )}
                </div>
              </div>

              {!isAtBottom && (
                <button
                  type="button"
                  onClick={() => void scrollToBottom()}
                  aria-label="Scroll to latest message"
                  className="absolute bottom-2 left-1/2 flex h-7 w-7 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-panel text-ink-dim shadow-sm transition-colors hover:border-accent hover:text-ink"
                >
                  <ArrowDown size={14} />
                </button>
              )}
            </div>
          )}

          {displayError && (
            <div
              role="alert"
              className="mb-2 flex shrink-0 items-center justify-between gap-2 rounded px-3 py-2 text-xs"
              style={{
                background: "color-mix(in srgb, var(--over) 10%, transparent)",
                color: "var(--over)",
              }}
            >
              <span className="min-w-0 break-words">{displayError}</span>
              {chatError && !isBusy && messages.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    clearError();
                    void regenerate({ body: { currentDate: date } });
                  }}
                  className="shrink-0 underline underline-offset-2"
                >
                  Retry
                </button>
              )}
            </div>
          )}

          <div className="shrink-0 bg-bg pt-2">
            <div className="rounded-lg border border-line bg-panel p-1.5 transition-colors focus-within:border-accent">
              {pendingImages.length > 0 && (
                <div className="flex flex-wrap gap-2 px-1.5 pb-2 pt-1">
                  {pendingImages.map((img, idx) => (
                    <div key={idx} className="relative">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={img.url}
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
                  disabled={isBusy || pendingImages.length >= 4}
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
                  onPaste={(e) => {
                    const imageFiles = Array.from(e.clipboardData?.files ?? []).filter((f) =>
                      f.type.startsWith("image/"),
                    );
                    if (imageFiles.length > 0) {
                      e.preventDefault();
                      void handleFiles(imageFiles);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      submitMessage();
                    }
                  }}
                  placeholder='e.g. "Log 200g air-fried chicken breast" or attach a photo…'
                  className="min-h-[36px] flex-1 resize-none bg-transparent px-2 py-1.5 text-[16px] leading-5 text-ink placeholder:text-ink-faint outline-none sm:text-sm"
                />

                {isBusy ? (
                  <button
                    type="button"
                    onClick={() => void stop()}
                    aria-label="Stop generating"
                    title="Stop generating"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-ink text-panel transition-opacity hover:opacity-85"
                  >
                    <Square size={13} className="fill-current" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={submitMessage}
                    disabled={!input.trim() && pendingImages.length === 0}
                    aria-label="Send message"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-ink text-panel transition-opacity disabled:opacity-35"
                  >
                    <ArrowUp size={16} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
