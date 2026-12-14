"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
  clearAiVault,
  loadAiVault,
  saveAiVaultActiveRun,
  saveAiVaultDraft,
  saveAiVaultMessages,
  type LocalDraftAttachment,
  type PersistedAiRun,
} from "@/lib/ai-media-store";
import {
  getMutatedFlagsForTools,
  PROVIDER_LABELS,
  type AiMutatedFlags,
} from "@/lib/ai-models";
import { api, type AiSettingsResponse, type NetworkError } from "@/lib/api-client";
import {
  blobToBase64,
  compressImagesSequentially,
  isLikelyImageFile,
} from "@/lib/image-compress";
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
  delete_entry: "Deleted entry",
  save_favorite: "Saved favorite",
  save_product: "Saved product",
  delete_product: "Deleted product",
  search_products: "Checked catalog",
  lookup_barcode: "Looked up barcode",
  web_search: "Searched web",
  draft_workout_from_previous: "Drafted workout",
  log_workout: "Logged workout",
  import_workouts: "Imported workouts",
  export_workouts: "Exported workouts",
  get_summary: "Read summary",
  list_entries: "Listed entries",
  list_favorites: "Listed favorites",
  list_weight: "Listed weight logs",
  get_workout: "Read workout",
  get_exercise_history: "Checked exercise history",
  suggest_next_workout: "Suggested workout",
  get_workout_summary: "Checked workout stats",
  get_workout_progress: "Checked muscle progress",
  set_goals: "Updated goals",
  log_weight: "Logged weight",
};

const TOOL_LABELS_ACTIVE: Record<string, string> = {
  log_meal: "Logging meal…",
  log_meal_items: "Logging meal items…",
  delete_entry: "Deleting entry…",
  save_favorite: "Saving favorite…",
  save_product: "Saving product…",
  delete_product: "Deleting product…",
  search_products: "Checking catalog…",
  lookup_barcode: "Looking up barcode…",
  web_search: "Searching web…",
  draft_workout_from_previous: "Drafting workout…",
  log_workout: "Logging workout…",
  import_workouts: "Importing workouts…",
  export_workouts: "Exporting workouts…",
  get_summary: "Reading summary…",
  list_entries: "Listing entries…",
  list_favorites: "Listing favorites…",
  list_weight: "Listing weight logs…",
  get_workout: "Reading workout…",
  get_exercise_history: "Checking exercise history…",
  suggest_next_workout: "Suggesting workout…",
  get_workout_summary: "Checking workout stats…",
  get_workout_progress: "Checking muscle progress…",
  set_goals: "Updating goals…",
  log_weight: "Logging weight…",
};

function formatToolLabel(name: string, active: boolean): string {
  const map = active ? TOOL_LABELS_ACTIVE : TOOL_LABELS_DONE;
  if (map[name]) return map[name];
  const base = name.replace(/_/g, " ");
  return active ? `${base}…` : base;
}

function makeClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function clearAiChatHistory(userId?: string): void {
  void clearAiVault(userId);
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

function buildSlimPayloadMessages(
  history: UIMessage[],
  latestUserMessage: UIMessage,
  latestPayloadParts: UIMessage["parts"],
): UIMessage[] {
  const previousTurns = history
    .slice(-19)
    .map((m) => ({
      ...m,
      // Never resend historical image blobs on subsequent turns (stays tiny under 6 MB cap).
      parts: m.parts.filter((p) => p.type !== "file"),
    }))
    .filter((m) => m.parts.length > 0);

  return [
    ...previousTurns,
    {
      ...latestUserMessage,
      parts: latestPayloadParts,
    },
  ];
}

type PendingChatPayload = {
  runId: string;
  currentDate: string;
  messages: UIMessage[];
};

const pendingChatPayloads = new Map<string, PendingChatPayload>();

function createAiChatTransport(instanceKey: string) {
  return new DefaultChatTransport({
    api: "/api/ai/chat",
    prepareSendMessagesRequest: ({ messages: outgoing, body }) => {
      const queued = pendingChatPayloads.get(instanceKey);
      if (queued) {
        pendingChatPayloads.delete(instanceKey);
        return { body: queued };
      }
      const b = (body ?? {}) as Record<string, unknown>;
      const slim = outgoing.slice(-20).map((m, idx, arr) => {
        if (idx < arr.length - 1) {
          return { ...m, parts: m.parts.filter((p) => p.type !== "file") };
        }
        return m;
      });
      return {
        body: {
          ...b,
          messages: slim,
        },
      };
    },
  });
}

function mergeAssistantResponse(prev: UIMessage[], assistantMsg: UIMessage): UIMessage[] {
  const idx = prev.findIndex((m) => m.id === assistantMsg.id);
  if (idx >= 0) {
    const next = [...prev];
    next[idx] = assistantMsg;
    return next;
  }
  return [...prev, assistantMsg];
}

export default function AiChatTab({
  userId,
  date,
  isVisible = true,
  onOpenSettings,
  onMutated,
  onBusyChange,
  onBackgroundComplete,
}: {
  userId: string;
  date: string;
  isVisible?: boolean;
  onOpenSettings: () => void;
  onMutated: (flags: AiMutatedFlags) => void;
  onBusyChange?: (busy: boolean) => void;
  onBackgroundComplete?: (summary: string) => void;
}) {
  const instanceKey = useId();
  const [settings, setSettings] = useState<AiSettingsResponse | null>(null);
  const [loadedSettingsKey, setLoadedSettingsKey] = useState<string | null>(null);
  const [loadedVaultUserId, setLoadedVaultUserId] = useState<string | null>(null);
  const settingsKey = userId || "__anon__";
  const loadingSettings = loadedSettingsKey !== settingsKey;
  const vaultReady = !userId || loadedVaultUserId === userId;
  const [input, setInput] = useState("");
  const [draftAttachments, setDraftAttachments] = useState<LocalDraftAttachment[]>([]);
  const [compressingCount, setCompressingCount] = useState(0);
  const [activeRun, setActiveRun] = useState<PersistedAiRun | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const onMutatedRef = useRef(onMutated);
  const onBusyChangeRef = useRef(onBusyChange);
  const onBackgroundCompleteRef = useRef(onBackgroundComplete);
  const isVisibleRef = useRef(isVisible);
  const activeRunRef = useRef<PersistedAiRun | null>(null);
  const draftAttachmentsRef = useRef<LocalDraftAttachment[]>([]);
  const inputRef = useRef(input);
  const uploadingIdsRef = useRef(new Set<string>());
  const reconcilingRef = useRef(false);
  const mountedUserRef = useRef(userId);

  useEffect(() => {
    onMutatedRef.current = onMutated;
  }, [onMutated]);
  useEffect(() => {
    onBusyChangeRef.current = onBusyChange;
  }, [onBusyChange]);
  useEffect(() => {
    onBackgroundCompleteRef.current = onBackgroundComplete;
  }, [onBackgroundComplete]);
  useEffect(() => {
    isVisibleRef.current = isVisible;
  }, [isVisible]);
  useEffect(() => {
    activeRunRef.current = activeRun;
  }, [activeRun]);
  useEffect(() => {
    draftAttachmentsRef.current = draftAttachments;
  }, [draftAttachments]);
  useEffect(() => {
    inputRef.current = input;
  }, [input]);
  useEffect(() => {
    mountedUserRef.current = userId;
  }, [userId]);

  useEffect(
    () => () => {
      pendingChatPayloads.delete(instanceKey);
    },
    [instanceKey],
  );

  const transport = useMemo(() => createAiChatTransport(instanceKey), [instanceKey]);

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
    transport,
    onFinish: ({ message }) => {
      const currentRun = activeRunRef.current;
      activeRunRef.current = null;
      setActiveRun(null);
      setReconnecting(false);
      if (mountedUserRef.current) {
        void saveAiVaultActiveRun(mountedUserRef.current, null);
      }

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
      if (!isVisibleRef.current && currentRun) {
        onBackgroundCompleteRef.current?.("AI finished processing your request");
      }
    },
    onError: () => {
      // Do not discard activeRunRef — PWA suspension or network blip drops the SSE connection
      // while the detached server continues running! Trigger reconciliation automatically.
      const currentRun = activeRunRef.current;
      if (currentRun) {
        setTimeout(() => {
          void reconcileActiveRunRef.current();
        }, 600);
      }
    },
  });

  const isStreamBusy = status === "submitted" || status === "streaming";
  const isBusy = isStreamBusy || Boolean(activeRun) || reconnecting;

  useEffect(() => {
    onBusyChangeRef.current?.(isBusy);
  }, [isBusy]);

  const { scrollRef, contentRef, isAtBottom, scrollToBottom } = useStickToBottom({
    initial: "instant",
    resize: "smooth",
  });

  // ── Speculative Background Attachment Staging ─────────────────────────
  const stageSingleAttachment = useCallback(
    async (localId: string, override?: LocalDraftAttachment) => {
      const target =
        override ?? draftAttachmentsRef.current.find((a) => a.localId === localId);
      if (!target) return null;
      if (target.status === "staged" && target.serverId) return target.serverId;
      if (uploadingIdsRef.current.has(localId)) return null;

      uploadingIdsRef.current.add(localId);
      setDraftAttachments((prev) =>
        prev.map((a) =>
          a.localId === localId ? { ...a, status: "uploading", error: undefined } : a,
        ),
      );

      try {
        const base64 = await blobToBase64(target.blob);
        const staged = await api.stageAiAttachment({
          mediaType: target.mediaType,
          dataBase64: base64,
          filename: target.filename,
        });
        setDraftAttachments((prev) => {
          const next = prev.map((a) =>
            a.localId === localId
              ? { ...a, status: "staged" as const, serverId: staged.id, error: undefined }
              : a,
          );
          if (mountedUserRef.current) {
            void saveAiVaultDraft(mountedUserRef.current, inputRef.current, next);
          }
          return next;
        });
        return staged.id;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Upload failed";
        setDraftAttachments((prev) => {
          const next = prev.map((a) =>
            a.localId === localId ? { ...a, status: "error" as const, error: msg } : a,
          );
          if (mountedUserRef.current) {
            void saveAiVaultDraft(mountedUserRef.current, inputRef.current, next);
          }
          return next;
        });
        return null;
      } finally {
        uploadingIdsRef.current.delete(localId);
      }
    },
    [],
  );

  const retryPendingUploads = useCallback(async () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const pending = draftAttachmentsRef.current.filter(
      (a) => a.status !== "staged" || !a.serverId,
    );
    for (const att of pending) {
      await stageSingleAttachment(att.localId, att);
    }
  }, [stageSingleAttachment]);

  // ── Dispatch Run Helper ────────────────────────────────────────────────
  const dispatchRun = useCallback(
    async (run: PersistedAiRun) => {
      activeRunRef.current = run;
      setActiveRun(run);
      if (mountedUserRef.current) {
        await saveAiVaultActiveRun(mountedUserRef.current, run);
      }

      const lastUserMsg = [...run.payloadMessages].reverse().find((m) => m.role === "user");
      if (!lastUserMsg) return;

      clearError();
      setLocalError(null);
      pendingChatPayloads.set(instanceKey, {
        runId: run.runId,
        currentDate: run.currentDate,
        messages: run.payloadMessages,
      });
      await sendMessage(
        {
          id: lastUserMsg.id,
          role: "user",
          parts: lastUserMsg.parts,
        },
        {
          body: {
            runId: run.runId,
            currentDate: run.currentDate,
            messages: run.payloadMessages,
          },
        },
      );
    },
    [clearError, instanceKey, sendMessage],
  );

  // ── Reconcile Detached / Backgrounded Runs ────────────────────────────
  const reconcileActiveRun = useCallback(async () => {
    if (reconcilingRef.current) return;
    const current = activeRunRef.current;
    if (!current) {
      void retryPendingUploads();
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return;
    }

    reconcilingRef.current = true;
    try {
      await retryPendingUploads();

      if (current.status === "queued") {
        // Dispatched while offline — re-send now that we are back online.
        const updatedRun: PersistedAiRun = { ...current, status: "sending" };
        await dispatchRun(updatedRun);
        return;
      }

      setReconnecting(true);
      const { run } = await api.getAiRun(current.runId);

      if (run.responseMessage) {
        const msg = run.responseMessage as unknown as UIMessage;
        setMessages((prev) => mergeAssistantResponse(prev, msg));
      }

      if (run.status === "completed") {
        activeRunRef.current = null;
        setActiveRun(null);
        setReconnecting(false);
        clearError();
        if (mountedUserRef.current) {
          await saveAiVaultActiveRun(mountedUserRef.current, null);
        }
        if (run.mutated.food || run.mutated.workout || run.mutated.goals || run.mutated.weight) {
          onMutatedRef.current(run.mutated);
        }
        if (!isVisibleRef.current) {
          onBackgroundCompleteRef.current?.("AI finished processing your request");
        }
        return;
      }

      if (run.status === "error" || run.status === "aborted") {
        activeRunRef.current = null;
        setActiveRun(null);
        setReconnecting(false);
        if (mountedUserRef.current) {
          await saveAiVaultActiveRun(mountedUserRef.current, null);
        }
        if (run.mutated.food || run.mutated.workout || run.mutated.goals || run.mutated.weight) {
          onMutatedRef.current(run.mutated);
        }
        if (run.status === "error") {
          setLocalError(run.error || "AI request failed");
        }
        return;
      }

      // Still running on server — stay in reconnecting state until next poll tick.
      activeRunRef.current = { ...current, status: "running" };
      setActiveRun({ ...current, status: "running" });
    } catch (err) {
      const netErr = err as NetworkError | undefined;
      if (netErr?.status === 404 && Date.now() - current.startedAt < 90_000) {
        // Client lost connection before the POST reached the server: safely re-dispatch same runId!
        setReconnecting(false);
        try {
          await dispatchRun({ ...current, status: "sending" });
        } catch {
          // Leave activeRun persisted for next wake
        }
      }
    } finally {
      reconcilingRef.current = false;
    }
  }, [clearError, dispatchRun, retryPendingUploads, setMessages]);

  const reconcileActiveRunRef = useRef(reconcileActiveRun);
  useEffect(() => {
    reconcileActiveRunRef.current = reconcileActiveRun;
  }, [reconcileActiveRun]);

  // Load AI settings + hydrate IndexedDB vault on mount / userId change
  useEffect(() => {
    let cancelled = false;

    api
      .getAiSettings()
      .then((res) => {
        if (!cancelled) setSettings(res);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadedSettingsKey(settingsKey);
      });

    if (userId) {
      loadAiVault(userId)
        .then(async (vault) => {
          if (cancelled) return;
          if (vault.messages.length > 0) {
            setMessages(vault.messages);
          }
          if (vault.draftText) {
            setInput(vault.draftText);
          }
          if (vault.draftAttachments.length > 0) {
            setDraftAttachments(vault.draftAttachments);
            for (const att of vault.draftAttachments) {
              if (att.status !== "staged" || !att.serverId) {
                void stageSingleAttachment(att.localId, att);
              }
            }
          }
          if (vault.activeRun) {
            activeRunRef.current = vault.activeRun;
            setActiveRun(vault.activeRun);
            void reconcileActiveRunRef.current();
          } else {
            // Check server for any running run initiated on another tab/reload
            try {
              const { runs } = await api.listAiRuns();
              if (!cancelled) {
                const running = runs.find((r) => r.status === "running");
                if (running) {
                  const recovered: PersistedAiRun = {
                    runId: running.id,
                    userMessageId: "",
                    currentDate: running.currentDate ?? date,
                    status: "running",
                    startedAt: Date.parse(running.createdAt) || Date.now(),
                    payloadMessages: [],
                  };
                  activeRunRef.current = recovered;
                  setActiveRun(recovered);
                  void reconcileActiveRunRef.current();
                }
              }
            } catch {
              // Ignore
            }
          }
        })
        .finally(() => {
          if (!cancelled) setLoadedVaultUserId(userId);
        });
    }

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // Persist messages to IndexedDB whenever they settle
  useEffect(() => {
    if (!userId || !vaultReady) return;
    void saveAiVaultMessages(userId, messages);
  }, [messages, userId, vaultReady]);

  // Persist draft text & attachments
  useEffect(() => {
    if (!userId || !vaultReady) return;
    const t = setTimeout(() => {
      void saveAiVaultDraft(userId, input, draftAttachments);
    }, 180);
    return () => clearTimeout(t);
  }, [draftAttachments, input, userId, vaultReady]);

  // Poll while an active detached run is reconnecting
  useEffect(() => {
    if (!activeRun || isStreamBusy) return;
    const interval = setInterval(() => {
      void reconcileActiveRunRef.current();
    }, 1600);
    return () => clearInterval(interval);
  }, [activeRun, isStreamBusy]);

  // Wake reconciliation: visibilitychange, pageshow, focus, online
  useEffect(() => {
    let wakeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleWakeReconcile = () => {
      if (wakeTimer) clearTimeout(wakeTimer);
      wakeTimer = setTimeout(() => {
        void reconcileActiveRunRef.current();
      }, 250);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        scheduleWakeReconcile();
      } else if (userId && vaultReady) {
        void saveAiVaultDraft(userId, inputRef.current, draftAttachmentsRef.current);
      }
    };
    const onPageShow = () => scheduleWakeReconcile();
    const onFocus = () => scheduleWakeReconcile();
    const onOnline = () => scheduleWakeReconcile();

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    return () => {
      if (wakeTimer) clearTimeout(wakeTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
    };
  }, [userId, vaultReady]);

  const handleFiles = useCallback(
    async (files: FileList | File[] | null) => {
      if (!files || files.length === 0) return;
      setLocalError(null);

      const candidates = Array.from(files);
      const imageFiles: File[] = [];
      for (const f of candidates) {
        if (await isLikelyImageFile(f)) {
          imageFiles.push(f);
        }
      }
      if (imageFiles.length === 0) {
        setLocalError("Please choose photo files (JPEG, PNG, WebP)");
        return;
      }

      const remaining = Math.max(0, 4 - draftAttachmentsRef.current.length);
      const selected = imageFiles.slice(0, remaining);
      if (selected.length === 0) {
        setLocalError("Maximum 4 photos per message");
        return;
      }

      setCompressingCount((n) => n + selected.length);
      try {
        const compressed = await compressImagesSequentially(selected);
        const created: LocalDraftAttachment[] = compressed.map((item) => ({
          localId: makeClientId(),
          filename: item.filename,
          mediaType: item.mediaType,
          byteSize: item.byteSize,
          blob: item.blob,
          previewUrl: item.previewDataUrl,
          status: "uploading",
        }));

        const updatedList = [...draftAttachmentsRef.current, ...created].slice(0, 4);
        setDraftAttachments(updatedList);
        if (mountedUserRef.current) {
          await saveAiVaultDraft(mountedUserRef.current, inputRef.current, updatedList);
        }

        // Speculative background upload so sending is instant (<50 KB payload)
        for (const att of created) {
          void stageSingleAttachment(att.localId, att);
        }
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : "Could not process image");
      } finally {
        setCompressingCount((n) => Math.max(0, n - selected.length));
      }
    },
    [stageSingleAttachment],
  );

  const removeDraftAttachment = useCallback((localId: string) => {
    const existing = draftAttachmentsRef.current.find((a) => a.localId === localId);
    const next = draftAttachmentsRef.current.filter((a) => a.localId !== localId);
    setDraftAttachments(next);
    if (mountedUserRef.current) {
      void saveAiVaultDraft(mountedUserRef.current, inputRef.current, next);
    }
    if (existing?.serverId) {
      void api.deleteAiAttachment(existing.serverId).catch(() => undefined);
    }
  }, []);

  const submitMessage = useCallback(async () => {
    if (isBusy || compressingCount > 0) return;
    const trimmed = inputRef.current.trim();
    const currentAttachments = draftAttachmentsRef.current;
    if (!trimmed && currentAttachments.length === 0) return;

    setLocalError(null);
    clearError();

    // Ensure every attachment has a staged server ID before building payload
    const stagedIds: string[] = [];
    for (const att of currentAttachments) {
      if (att.status === "staged" && att.serverId) {
        stagedIds.push(att.serverId);
      } else {
        const uploadedId = await stageSingleAttachment(att.localId, att);
        if (uploadedId) {
          stagedIds.push(uploadedId);
        }
      }
    }

    const stillMissing = stagedIds.length < currentAttachments.length;

    const runId = makeClientId();
    const userMsgId = makeClientId();

    const displayParts: UIMessage["parts"] = [];
    const payloadParts: UIMessage["parts"] = [];

    if (trimmed) {
      displayParts.push({ type: "text", text: trimmed });
      payloadParts.push({ type: "text", text: trimmed });
    }
    currentAttachments.forEach((att, idx) => {
      displayParts.push({
        type: "file",
        mediaType: att.mediaType,
        url: att.previewUrl,
        filename: att.filename,
      });
      const sid = att.serverId ?? stagedIds[idx];
      if (sid) {
        payloadParts.push({
          type: "file",
          mediaType: att.mediaType,
          url: `attachment://${sid}`,
          filename: att.filename,
        });
      }
    });

    if (stillMissing && typeof navigator !== "undefined" && navigator.onLine === false) {
      setLocalError("Offline — photo and message saved in draft. Will send when back online.");
      return;
    }
    if (stillMissing) {
      setLocalError("One or more photos failed to stage. Tap Retry on the photo or try again.");
      return;
    }

    const userDisplayMessage: UIMessage = {
      id: userMsgId,
      role: "user",
      parts: displayParts,
    };
    const payloadMessages = buildSlimPayloadMessages(messages, userDisplayMessage, payloadParts);

    const runRecord: PersistedAiRun = {
      runId,
      userMessageId: userMsgId,
      currentDate: date,
      status: typeof navigator !== "undefined" && navigator.onLine === false ? "queued" : "sending",
      startedAt: Date.now(),
      payloadMessages,
    };

    // Persist activeRun + clear draft atomically in IndexedDB before clearing composer UI
    activeRunRef.current = runRecord;
    setActiveRun(runRecord);
    if (mountedUserRef.current) {
      await saveAiVaultActiveRun(mountedUserRef.current, runRecord);
      await saveAiVaultDraft(mountedUserRef.current, "", []);
    }

    setInput("");
    setDraftAttachments([]);
    if (textareaRef.current) textareaRef.current.style.height = "auto";

    if (runRecord.status === "queued") {
      setMessages((prev) => [...prev, userDisplayMessage]);
      setLocalError("Offline — request queued and will send automatically when reconnected.");
      return;
    }

    pendingChatPayloads.set(instanceKey, {
      runId,
      currentDate: date,
      messages: payloadMessages,
    });

    void sendMessage(
      {
        id: userMsgId,
        role: "user",
        parts: displayParts,
      },
      {
        body: {
          runId,
          currentDate: date,
          messages: payloadMessages,
        },
      },
    );
    void scrollToBottom();
  }, [
    clearError,
    compressingCount,
    date,
    instanceKey,
    isBusy,
    messages,
    scrollToBottom,
    sendMessage,
    setMessages,
    stageSingleAttachment,
  ]);

  function handleStop() {
    const runId = activeRunRef.current?.runId;
    void stop();
    if (runId) {
      void api.cancelAiRun(runId).catch(() => undefined);
    }
    activeRunRef.current = null;
    setActiveRun(null);
    setReconnecting(false);
    if (userId) {
      void saveAiVaultActiveRun(userId, null);
    }
  }

  function clearChat() {
    if (isBusy) handleStop();
    setMessages([]);
    setDraftAttachments([]);
    setInput("");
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

  const displayError = localError || (reconnecting ? null : formatChatError(chatError));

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
    (isBusy && !lastAssistantHasVisibleContent) || reconnecting;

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
                Log meals by text, snap labels or receipts, or draft today&apos;s workout. Photos and requests stay resilient even if you leave the app.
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
                          p.type === "file" &&
                          Boolean(p.url) &&
                          Boolean(p.mediaType?.startsWith("image/")),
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
                          {userText && <div className="whitespace-pre-wrap break-words">{userText}</div>}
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
                              onClick={() => void regenerate({ body: { runId: makeClientId(), currentDate: date } })}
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
                      <span>{reconnecting ? "Syncing background response…" : "Thinking…"}</span>
                    </div>
                  )}
                </div>
              </div>

              {!isAtBottom && (
                <button
                  type="button"
                  onClick={() => void scrollToBottom()}
                  aria-label="Scroll to latest message"
                  className="cell-btn absolute bottom-2 left-1/2 flex h-7 w-7 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-panel text-ink-dim shadow-sm transition-colors hover:border-accent hover:text-ink"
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
              {!isBusy && activeRun && (
                <button
                  type="button"
                  onClick={() => void reconcileActiveRun()}
                  className="cell-btn shrink-0 underline underline-offset-2"
                >
                  Sync
                </button>
              )}
            </div>
          )}

          <div className="shrink-0 bg-bg pt-2">
            <div className="rounded-lg border border-line bg-panel p-1.5 transition-colors focus-within:border-accent">
              {(draftAttachments.length > 0 || compressingCount > 0) && (
                <div className="flex flex-wrap items-center gap-2 px-1.5 pb-2 pt-1">
                  {draftAttachments.map((att) => (
                    <div key={att.localId} className="relative">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={att.previewUrl}
                        alt={att.filename}
                        className="h-14 w-14 rounded object-cover"
                        style={{
                          border:
                            att.status === "error"
                              ? "1px solid var(--over)"
                              : "1px solid var(--line)",
                          opacity: att.status === "uploading" ? 0.72 : 1,
                        }}
                      />
                      {att.status === "uploading" && (
                        <span
                          className="num absolute inset-x-0 bottom-0 truncate rounded-b px-1 py-0.5 text-center text-[9px] font-medium text-ink"
                          style={{ background: "color-mix(in srgb, var(--panel) 85%, transparent)" }}
                        >
                          Staging…
                        </span>
                      )}
                      {att.status === "error" && (
                        <button
                          type="button"
                          onClick={() => void stageSingleAttachment(att.localId, att)}
                          className="cell-btn num absolute inset-x-0 bottom-0 truncate rounded-b px-1 py-0.5 text-center text-[9px] font-medium"
                          style={{
                            background: "color-mix(in srgb, var(--panel) 92%, transparent)",
                            color: "var(--over)",
                          }}
                          title={att.error || "Tap to retry upload"}
                        >
                          Retry
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => removeDraftAttachment(att.localId)}
                        aria-label="Remove image"
                        className="cell-btn absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-ink text-panel"
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                  {compressingCount > 0 && (
                    <span className="num text-2xs text-ink-faint">
                      Preparing {compressingCount} photo{compressingCount === 1 ? "" : "s"}…
                    </span>
                  )}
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
                  disabled={isBusy || draftAttachments.length >= 4}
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
                      f.type.startsWith("image/") || !f.type,
                    );
                    if (imageFiles.length > 0) {
                      e.preventDefault();
                      void handleFiles(imageFiles);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submitMessage();
                    }
                  }}
                  placeholder='e.g. "Log 200g air-fried chicken breast" or attach a photo…'
                  className="min-h-[36px] flex-1 resize-none bg-transparent px-2 py-1.5 text-[16px] leading-5 text-ink placeholder:text-ink-faint outline-none sm:text-sm"
                />

                {isBusy ? (
                  <button
                    type="button"
                    onClick={handleStop}
                    aria-label="Stop generating"
                    title="Stop generating"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-ink text-panel transition-opacity hover:opacity-85"
                  >
                    <Square size={13} className="fill-current" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void submitMessage()}
                    disabled={
                      compressingCount > 0 ||
                      (!input.trim() && draftAttachments.length === 0)
                    }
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
