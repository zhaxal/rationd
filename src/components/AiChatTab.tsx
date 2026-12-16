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
  saveAiVaultDraft,
  saveAiVaultPendingMessage,
  type LocalDraftAttachment,
  type PendingOfflineMessage,
} from "@/lib/ai-media-store";
import {
  getMutatedFlagsForTools,
  PROVIDER_LABELS,
  type AiMutatedFlags,
} from "@/lib/ai-models";
import {
  api,
  type AiRunResponse,
  type AiSettingsResponse,
} from "@/lib/api-client";
import {
  blobToBase64,
  compressImagesSequentially,
  isLikelyImageFile,
} from "@/lib/image-compress";
import { useDataVersion } from "@/lib/data-version";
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

// Only clears local IndexedDB drafts/offline queue on logout; server chat stays saved for the user.
export function clearAiChatHistory(userId?: string): void {
  void clearAiVault(userId);
}

function resolveAttachmentDisplayUrl(url: string): string {
  if (url.startsWith("attachment://")) {
    const id = url.slice("attachment://".length);
    return `/api/ai/attachments?id=${encodeURIComponent(id)}`;
  }
  return url;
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

type PendingRequestBody =
  | {
      runId: string;
      currentDate: string;
      mode: "send";
      message: UIMessage;
    }
  | {
      runId: string;
      currentDate: string;
      mode: "regenerate";
    };

const pendingChatPayloads = new Map<string, PendingRequestBody>();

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
      return {
        body: {
          ...b,
          messages: outgoing.slice(-20),
        },
      };
    },
  });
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
  const [loadedChatUserId, setLoadedChatUserId] = useState<string | null>(null);
  const settingsKey = userId || "__anon__";
  const loadingSettings = loadedSettingsKey !== settingsKey;
  const vaultReady = !userId || loadedVaultUserId === userId;
  const loadingChat = Boolean(userId) && loadedChatUserId !== userId;

  const [input, setInput] = useState("");
  const [draftAttachments, setDraftAttachments] = useState<LocalDraftAttachment[]>([]);
  const [compressingCount, setCompressingCount] = useState(0);
  const [serverActiveRun, setServerActiveRun] = useState<AiRunResponse | null>(null);
  const [pendingOffline, setPendingOffline] = useState<PendingOfflineMessage | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [failedImageUrls, setFailedImageUrls] = useState<Record<string, true>>({});
  // Bumped by the API client after every AI-settings write (Settings tab).
  // This tab is sticky-mounted, so without watching the version its
  // provider/model badge would keep showing the first settings it loaded.
  const aiSettingsVersion = useDataVersion("aiSettings");

  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const onMutatedRef = useRef(onMutated);
  const onBusyChangeRef = useRef(onBusyChange);
  const onBackgroundCompleteRef = useRef(onBackgroundComplete);
  const isVisibleRef = useRef(isVisible);
  const serverActiveRunRef = useRef<AiRunResponse | null>(null);
  const pendingOfflineRef = useRef<PendingOfflineMessage | null>(null);
  const draftAttachmentsRef = useRef<LocalDraftAttachment[]>([]);
  const inputRef = useRef(input);
  const uploadingIdsRef = useRef(new Set<string>());
  const dispatchingOfflineRef = useRef(false);
  const syncingRef = useRef(false);
  const syncEpochRef = useRef(0);
  const knownInFlightRunIdRef = useRef<string | null>(null);
  const lastHandledRunIdRef = useRef<string | null>(null);
  const isStreamBusyRef = useRef(false);
  const mountedUserRef = useRef(userId);
  const settingsFetchSeqRef = useRef(0);
  const prevIsVisibleRef = useRef(isVisible);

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
    serverActiveRunRef.current = serverActiveRun;
  }, [serverActiveRun]);
  useEffect(() => {
    pendingOfflineRef.current = pendingOffline;
  }, [pendingOffline]);
  useEffect(() => {
    draftAttachmentsRef.current = draftAttachments;
  }, [draftAttachments]);
  useEffect(() => {
    inputRef.current = input;
  }, [input]);
  useEffect(() => {
    mountedUserRef.current = userId;
  }, [userId]);

  // Re-read AI settings on demand. Used for the initial load and again on
  // every external write signal, tab return, and wake — settings are owned
  // by the Settings tab, so this component's first fetch goes stale the
  // moment the user saves a new provider/model/key here.
  const refreshSettings = useCallback(async () => {
    const seq = ++settingsFetchSeqRef.current;
    const activeUserId = mountedUserRef.current;
    const key = settingsKey;
    try {
      const res = await api.getAiSettings();
      if (settingsFetchSeqRef.current !== seq || mountedUserRef.current !== activeUserId) return;
      setSettings(res);
    } catch {
      // Keep the last known settings; the next wake/visibility refresh retries.
    } finally {
      if (settingsFetchSeqRef.current === seq) {
        setLoadedSettingsKey(key);
      }
    }
  }, [settingsKey]);

  const refreshSettingsRef = useRef(refreshSettings);
  useEffect(() => {
    refreshSettingsRef.current = refreshSettings;
  }, [refreshSettings]);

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
      const finishedRunId = knownInFlightRunIdRef.current;
      if (finishedRunId) {
        lastHandledRunIdRef.current = finishedRunId;
      }
      knownInFlightRunIdRef.current = null;
      serverActiveRunRef.current = null;
      setServerActiveRun(null);
      setReconnecting(false);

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
      if (!isVisibleRef.current && finishedRunId) {
        onBackgroundCompleteRef.current?.("AI finished processing your request");
      }
      // Align client state quietly with canonical server rows.
      setTimeout(() => {
        if (!isStreamBusyRef.current) {
          void syncFromServerRef.current({});
        }
      }, 150);
    },
    onError: () => {
      // Do not discard knownInFlightRunIdRef — PWA suspension drops the SSE socket while
      // the server continues running! Reconcile directly against GET /api/ai/chat.
      setTimeout(() => {
        void syncFromServerRef.current({ forceSnap: true });
      }, 600);
    },
  });

  const isStreamBusy = status === "submitted" || status === "streaming";
  useEffect(() => {
    isStreamBusyRef.current = isStreamBusy;
  }, [isStreamBusy]);

  const isBusy = isStreamBusy || Boolean(serverActiveRun) || reconnecting;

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

  // ── Dispatch Queued Offline Message Once Reconnected ─────────────────
  const dispatchOfflineMessage = useCallback(
    async (offlineMsg: PendingOfflineMessage) => {
      if (dispatchingOfflineRef.current) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (!mountedUserRef.current) return;

      dispatchingOfflineRef.current = true;
      try {
        const updatedAttachments: LocalDraftAttachment[] = [];
        let allStaged = true;

        for (const att of offlineMsg.attachments) {
          if (att.status === "staged" && att.serverId) {
            updatedAttachments.push(att);
            continue;
          }
          try {
            const base64 = await blobToBase64(att.blob);
            const staged = await api.stageAiAttachment({
              mediaType: att.mediaType,
              dataBase64: base64,
              filename: att.filename,
            });
            updatedAttachments.push({
              ...att,
              status: "staged",
              serverId: staged.id,
              error: undefined,
            });
          } catch {
            allStaged = false;
            updatedAttachments.push(att);
          }
        }

        if (!allStaged) {
          const updatedPending = { ...offlineMsg, attachments: updatedAttachments };
          pendingOfflineRef.current = updatedPending;
          setPendingOffline(updatedPending);
          if (mountedUserRef.current) {
            await saveAiVaultPendingMessage(mountedUserRef.current, updatedPending);
          }
          setLocalError("Waiting to upload queued photo — will retry automatically.");
          return;
        }

        const parts: UIMessage["parts"] = [];
        if (offlineMsg.text) {
          parts.push({ type: "text", text: offlineMsg.text });
        }
        for (const att of updatedAttachments) {
          if (att.serverId) {
            parts.push({
              type: "file",
              mediaType: att.mediaType,
              url: `attachment://${att.serverId}`,
              filename: att.filename,
            });
          }
        }
        if (parts.length === 0) return;

        const userMsg: UIMessage = {
          id: offlineMsg.userMessageId,
          role: "user",
          parts,
        };

        syncEpochRef.current += 1;
        pendingOfflineRef.current = null;
        setPendingOffline(null);
        if (mountedUserRef.current) {
          await saveAiVaultPendingMessage(mountedUserRef.current, null);
        }

        clearError();
        setLocalError(null);
        knownInFlightRunIdRef.current = offlineMsg.runId;

        const reqBody: PendingRequestBody = {
          runId: offlineMsg.runId,
          currentDate: offlineMsg.currentDate,
          mode: "send",
          message: userMsg,
        };
        pendingChatPayloads.set(instanceKey, reqBody);
        await sendMessage(userMsg, { body: reqBody });
      } finally {
        dispatchingOfflineRef.current = false;
      }
    },
    [clearError, instanceKey, sendMessage],
  );

  // ── Canonical Server Sync (Initial Load, Polling, & Wake Recovery) ────
  const syncFromServer = useCallback(
    async ({ isInitial = false, forceSnap = false }: { isInitial?: boolean; forceSnap?: boolean }) => {
      const activeUserId = mountedUserRef.current;
      if (!activeUserId) return;
      if (syncingRef.current && !isInitial) return;

      syncingRef.current = true;
      const myEpoch = syncEpochRef.current;
      let triggeredOfflineDispatch = false;

      try {
        await retryPendingUploads();

        if (
          pendingOfflineRef.current &&
          (typeof navigator === "undefined" || navigator.onLine !== false)
        ) {
          const queued = pendingOfflineRef.current;
          triggeredOfflineDispatch = true;
          syncingRef.current = false;
          await dispatchOfflineMessage(queued);
          return;
        }

        const state = await api.getAiChat();
        if (mountedUserRef.current !== activeUserId || myEpoch !== syncEpochRef.current) {
          return;
        }

        if (isInitial) {
          setMessages(state.messages as unknown as UIMessage[]);
          serverActiveRunRef.current = state.activeRun;
          setServerActiveRun(state.activeRun);
          setLocalError(null);
          setFailedImageUrls({});
          if (state.activeRun) {
            knownInFlightRunIdRef.current = state.activeRun.id;
            setReconnecting(true);
          } else {
            setReconnecting(false);
            if (state.latestRun) {
              lastHandledRunIdRef.current = state.latestRun.id;
            }
          }
          return;
        }

        const streamWasBusy = isStreamBusyRef.current;
        if (forceSnap && streamWasBusy && !state.activeRun) {
          void stop();
        }

        const canApplyServerState = !streamWasBusy || (forceSnap && !state.activeRun);
        if (!canApplyServerState) {
          return;
        }

        const prevActive = serverActiveRunRef.current;
        setMessages(state.messages as unknown as UIMessage[]);
        serverActiveRunRef.current = state.activeRun;
        setServerActiveRun(state.activeRun);
        setReconnecting(Boolean(state.activeRun));

        if (state.activeRun) {
          knownInFlightRunIdRef.current = state.activeRun.id;
          clearError();
          setLocalError(null);
          return;
        }

        const lr = state.latestRun;
        const wasInFlight = Boolean(
          lr && (knownInFlightRunIdRef.current === lr.id || prevActive?.id === lr.id),
        );

        if (lr && lr.id !== lastHandledRunIdRef.current) {
          lastHandledRunIdRef.current = lr.id;
          if (knownInFlightRunIdRef.current === lr.id) {
            knownInFlightRunIdRef.current = null;
          }

          if (lr.status === "completed") {
            clearError();
            setLocalError(null);
          } else if (lr.status === "error" && wasInFlight) {
            clearError();
            setLocalError(lr.error || "AI request failed");
          } else if (lr.status === "aborted" && wasInFlight) {
            clearError();
          }

          if (
            wasInFlight &&
            (lr.mutated.food || lr.mutated.workout || lr.mutated.goals || lr.mutated.weight)
          ) {
            onMutatedRef.current(lr.mutated);
          }
          if (wasInFlight && !isVisibleRef.current && lr.status === "completed") {
            onBackgroundCompleteRef.current?.("AI finished processing your request");
          }
        }
      } catch {
        // Offline or transient error: leave UI intact and retry on next wake/poll.
      } finally {
        if (!triggeredOfflineDispatch) {
          syncingRef.current = false;
        }
      }
    },
    [clearError, dispatchOfflineMessage, retryPendingUploads, setMessages, stop],
  );

  const syncFromServerRef = useRef(syncFromServer);
  useEffect(() => {
    syncFromServerRef.current = syncFromServer;
  }, [syncFromServer]);

  // Settings writes land in the Settings tab while this tab stays mounted
  // but hidden: follow the shared version so a model/provider/key change
  // shows up here without a reload — in both directions (first key saved,
  // key removed). Returning to the AI tab also re-reads settings and
  // reconciles messages, covering changes made in another tab or device,
  // which no in-page version bump can see.
  useEffect(() => {
    if (aiSettingsVersion > 0) {
      void refreshSettingsRef.current();
    }
  }, [aiSettingsVersion]);

  useEffect(() => {
    const becameVisible = isVisible && !prevIsVisibleRef.current;
    prevIsVisibleRef.current = isVisible;
    if (!becameVisible) return;
    void refreshSettingsRef.current();
    void syncFromServerRef.current({});
  }, [isVisible]);

  // Initial hydrate: settings + local drafts/offline queue + canonical server chat
  useEffect(() => {
    let cancelled = false;
    syncEpochRef.current += 1;
    knownInFlightRunIdRef.current = null;
    lastHandledRunIdRef.current = null;
    serverActiveRunRef.current = null;

    void refreshSettingsRef.current();

    if (userId) {
      Promise.all([
        loadAiVault(userId).then((vault) => {
          if (cancelled) return;
          setInput(vault.draftText || "");
          if (vault.draftAttachments.length > 0) {
            setDraftAttachments(vault.draftAttachments);
            for (const att of vault.draftAttachments) {
              if (att.status !== "staged" || !att.serverId) {
                void stageSingleAttachment(att.localId, att);
              }
            }
          } else {
            setDraftAttachments([]);
          }
          if (vault.pendingOfflineMessage) {
            pendingOfflineRef.current = vault.pendingOfflineMessage;
            setPendingOffline(vault.pendingOfflineMessage);
          } else {
            pendingOfflineRef.current = null;
            setPendingOffline(null);
          }
        }),
        syncFromServerRef.current({ isInitial: true }),
      ])
        .catch(() => {})
        .finally(() => {
          if (!cancelled) {
            setLoadedVaultUserId(userId);
            setLoadedChatUserId(userId);
          }
        });
    } else {
      pendingOfflineRef.current = null;
      queueMicrotask(() => {
        if (cancelled) return;
        setServerActiveRun(null);
        setReconnecting(false);
        setLocalError(null);
        setFailedImageUrls({});
        setMessages([]);
        setInput("");
        setDraftAttachments([]);
        setPendingOffline(null);
      });
    }

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // Trigger offline queue flush as soon as vault is ready and online
  useEffect(() => {
    if (!userId || !vaultReady || !pendingOffline) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void dispatchOfflineMessage(pendingOffline);
  }, [dispatchOfflineMessage, pendingOffline, userId, vaultReady]);

  // Persist draft text & attachments in serialized IndexedDB vault
  useEffect(() => {
    if (!userId || !vaultReady) return;
    const t = setTimeout(() => {
      void saveAiVaultDraft(userId, input, draftAttachments);
    }, 180);
    return () => clearTimeout(t);
  }, [draftAttachments, input, userId, vaultReady]);

  // Poll while an active detached run is finishing on the server
  useEffect(() => {
    if (!serverActiveRun || isStreamBusy) return;
    const interval = setInterval(() => {
      void syncFromServerRef.current({});
    }, 1600);
    return () => clearInterval(interval);
  }, [serverActiveRun, isStreamBusy]);

  // Wake reconciliation: visibilitychange, pageshow, focus, online
  useEffect(() => {
    let wakeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleWakeSync = () => {
      if (wakeTimer) clearTimeout(wakeTimer);
      wakeTimer = setTimeout(() => {
        void refreshSettingsRef.current();
        void syncFromServerRef.current({ forceSnap: true });
      }, 250);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        scheduleWakeSync();
      } else if (userId && vaultReady) {
        void saveAiVaultDraft(userId, inputRef.current, draftAttachmentsRef.current);
      }
    };
    const onPageShow = () => scheduleWakeSync();
    const onFocus = () => scheduleWakeSync();
    const onOnline = () => scheduleWakeSync();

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
    if (isBusy || compressingCount > 0 || Boolean(pendingOfflineRef.current)) return;
    const trimmed = inputRef.current.trim();
    const currentAttachments = draftAttachmentsRef.current;
    if (!trimmed && currentAttachments.length === 0) return;

    setLocalError(null);
    clearError();
    syncEpochRef.current += 1;

    const runId = makeClientId();
    const userMsgId = makeClientId();

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      const offlineMsg: PendingOfflineMessage = {
        runId,
        userMessageId: userMsgId,
        currentDate: date,
        text: trimmed,
        attachments: currentAttachments,
        createdAt: Date.now(),
      };
      pendingOfflineRef.current = offlineMsg;
      setPendingOffline(offlineMsg);
      if (mountedUserRef.current) {
        await saveAiVaultPendingMessage(mountedUserRef.current, offlineMsg);
        await saveAiVaultDraft(mountedUserRef.current, "", []);
      }
      setInput("");
      setDraftAttachments([]);
      if (textareaRef.current) textareaRef.current.style.height = "auto";
      setLocalError("Offline — request queued and will send automatically when reconnected.");
      void scrollToBottom();
      return;
    }

    // Ensure every attachment has a staged server ID before sending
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

    if (stagedIds.length < currentAttachments.length) {
      setLocalError("One or more photos failed to stage. Tap Retry on the photo or try again.");
      return;
    }

    const parts: UIMessage["parts"] = [];
    if (trimmed) {
      parts.push({ type: "text", text: trimmed });
    }
    currentAttachments.forEach((att, idx) => {
      const sid = att.serverId ?? stagedIds[idx];
      if (sid) {
        parts.push({
          type: "file",
          mediaType: att.mediaType,
          url: `attachment://${sid}`,
          filename: att.filename,
        });
      }
    });

    const userMsg: UIMessage = {
      id: userMsgId,
      role: "user",
      parts,
    };

    if (mountedUserRef.current) {
      await saveAiVaultDraft(mountedUserRef.current, "", []);
    }

    setInput("");
    setDraftAttachments([]);
    if (textareaRef.current) textareaRef.current.style.height = "auto";

    knownInFlightRunIdRef.current = runId;
    const reqBody: PendingRequestBody = {
      runId,
      currentDate: date,
      mode: "send",
      message: userMsg,
    };
    pendingChatPayloads.set(instanceKey, reqBody);

    void sendMessage(userMsg, { body: reqBody });
    void scrollToBottom();
  }, [
    clearError,
    compressingCount,
    date,
    instanceKey,
    isBusy,
    scrollToBottom,
    sendMessage,
    stageSingleAttachment,
  ]);

  const handleRetry = useCallback(() => {
    if (isBusy) return;
    syncEpochRef.current += 1;
    const runId = makeClientId();
    setLocalError(null);
    clearError();
    knownInFlightRunIdRef.current = runId;
    const reqBody: PendingRequestBody = {
      runId,
      currentDate: date,
      mode: "regenerate",
    };
    pendingChatPayloads.set(instanceKey, reqBody);
    void regenerate({ body: reqBody });
  }, [clearError, date, instanceKey, isBusy, regenerate]);

  function handleStop() {
    syncEpochRef.current += 1;
    const runId = serverActiveRunRef.current?.id || knownInFlightRunIdRef.current;
    void stop();
    if (runId) {
      lastHandledRunIdRef.current = runId;
      void api.cancelAiRun(runId).catch(() => undefined);
    }
    knownInFlightRunIdRef.current = null;
    serverActiveRunRef.current = null;
    setServerActiveRun(null);
    setReconnecting(false);
  }

  async function clearChat() {
    syncEpochRef.current += 1;
    if (isBusy) handleStop();
    try {
      await api.clearAiChat();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Could not clear chat on server");
      return;
    }
    knownInFlightRunIdRef.current = null;
    lastHandledRunIdRef.current = null;
    serverActiveRunRef.current = null;
    pendingOfflineRef.current = null;
    setServerActiveRun(null);
    setPendingOffline(null);
    setReconnecting(false);
    setMessages([]);
    setDraftAttachments([]);
    setInput("");
    setFailedImageUrls({});
    setLocalError(null);
    clearError();
    if (userId) void clearAiVault(userId);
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
  const hasAnyContent = messages.length > 0 || Boolean(pendingOffline);
  const lastUserIndex = messages.reduce((acc, m, idx) => (m.role === "user" ? idx : acc), -1);

  return (
    <>
      {loadingSettings || (settings?.configured && loadingChat) ? (
        <div className="py-8 text-center text-xs text-ink-faint">
          {loadingSettings ? "Checking AI configuration…" : "Loading AI chat…"}
        </div>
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
              {hasAnyContent && (
                <button
                  type="button"
                  onClick={() => void clearChat()}
                  className="inline-flex items-center gap-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                >
                  <Trash2 size={12} aria-hidden="true" />
                  Clear
                </button>
              )}
            </div>
          </div>

          {!hasAnyContent ? (
            <div className="my-auto py-8">
              <div className="mb-1.5 flex items-center gap-2">
                <Sparkles size={16} className="text-accent" aria-hidden="true" />
                <h2 className="text-base font-medium text-ink">What did you eat or train?</h2>
              </div>
              <p className="text-sm leading-relaxed text-ink-dim">
                Log meals by text, snap labels or receipts, or draft today&apos;s workout. Chats and photos sync cleanly even if you leave the app.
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
                        <div key={m.id} className="space-y-1">
                          <div className="ml-auto max-w-[85%] rounded-lg border border-line bg-panel-2 px-3.5 py-2.5 text-sm leading-relaxed text-ink">
                            {fileParts.length > 0 && (
                              <div className="mb-2 flex flex-wrap gap-2">
                                {fileParts.map((img, idx) => {
                                  const displayUrl = resolveAttachmentDisplayUrl(img.url);
                                  if (failedImageUrls[displayUrl]) {
                                    return (
                                      <span
                                        key={`${m.id}-img-${idx}`}
                                        className="inline-flex h-20 w-20 items-center justify-center rounded border border-line-soft bg-panel px-1.5 text-center text-[10px] text-ink-faint"
                                      >
                                        Photo expired
                                      </span>
                                    );
                                  }
                                  return (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img
                                      key={`${m.id}-img-${idx}`}
                                      src={displayUrl}
                                      alt={`Attachment ${idx + 1}`}
                                      className="h-20 w-20 rounded object-cover"
                                      style={{ border: "1px solid var(--line)" }}
                                      onError={() =>
                                        setFailedImageUrls((prev) =>
                                          prev[displayUrl] ? prev : { ...prev, [displayUrl]: true },
                                        )
                                      }
                                    />
                                  );
                                })}
                              </div>
                            )}
                            {userText && <div className="whitespace-pre-wrap break-words">{userText}</div>}
                          </div>

                          {isLast && !isBusy && !pendingOffline && msgIndex === lastUserIndex && (
                            <div className="flex justify-end pr-0.5">
                              <button
                                type="button"
                                onClick={handleRetry}
                                className="inline-flex items-center gap-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                                title="Retry last message"
                              >
                                <RotateCcw size={11} aria-hidden="true" />
                                Retry
                              </button>
                            </div>
                          )}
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

                        {isLast && !isBusy && !pendingOffline && lastUserIndex >= 0 && (
                          <div className="flex items-center gap-2 pt-0.5">
                            <button
                              type="button"
                              onClick={handleRetry}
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

                  {pendingOffline && (
                    <div className="ml-auto max-w-[85%] rounded-lg border border-dashed border-line bg-panel-2 px-3.5 py-2.5 text-sm leading-relaxed text-ink opacity-85">
                      {pendingOffline.attachments.length > 0 && (
                        <div className="mb-2 flex flex-wrap gap-2">
                          {pendingOffline.attachments.map((att, idx) => (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              key={att.localId || idx}
                              src={att.previewUrl}
                              alt={att.filename}
                              className="h-20 w-20 rounded object-cover"
                              style={{ border: "1px solid var(--line)" }}
                            />
                          ))}
                        </div>
                      )}
                      {pendingOffline.text && (
                        <div className="whitespace-pre-wrap break-words">{pendingOffline.text}</div>
                      )}
                      <div className="mt-1.5 text-[10px] uppercase tracking-wider text-ink-faint">
                        Queued offline — will send when back online
                      </div>
                    </div>
                  )}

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
              {!isBusy && serverActiveRun && (
                <button
                  type="button"
                  onClick={() => void syncFromServer({ forceSnap: true })}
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
                  disabled={isBusy || draftAttachments.length >= 4 || Boolean(pendingOffline)}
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
                      Boolean(pendingOffline) ||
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
