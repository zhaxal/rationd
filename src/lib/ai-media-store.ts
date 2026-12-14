import type { UIMessage } from "ai";

export type AttachmentStageStatus = "uploading" | "staged" | "error";

export interface LocalDraftAttachment {
  localId: string;
  filename: string;
  mediaType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  byteSize: number;
  blob: Blob;
  previewUrl: string;
  status: AttachmentStageStatus;
  serverId?: string;
  error?: string;
}

export interface PersistedAiRun {
  runId: string;
  userMessageId: string;
  currentDate: string;
  status: "queued" | "sending" | "running";
  startedAt: number;
  payloadMessages: UIMessage[];
}

export interface AiUserVault {
  userId: string;
  messages: UIMessage[];
  draftText: string;
  draftAttachments: LocalDraftAttachment[];
  activeRun: PersistedAiRun | null;
  updatedAt: number;
}

const DB_NAME = "rationd-ai-vault";
const STORE_NAME = "vault";
const DB_VERSION = 1;
const LEGACY_STORAGE_PREFIX = "rationd.ai.chat.";

const memoryVault = new Map<string, AiUserVault>();

function emptyVault(userId: string): AiUserVault {
  return {
    userId,
    messages: [],
    draftText: "",
    draftAttachments: [],
    activeRun: null,
    updatedAt: Date.now(),
  };
}

function compactMessagesForStorage(messages: UIMessage[]): UIMessage[] {
  return messages.slice(-30).map((m) => ({
    ...m,
    parts: m.parts.map((p) => {
      if (
        p.type === "file" &&
        typeof p.url === "string" &&
        p.url.startsWith("data:") &&
        p.url.length > 35_000
      ) {
        // Drop huge raw data URLs from persistent history while preserving tiny thumbnails (<35KB)
        return { ...p, url: "" };
      }
      return p;
    }).filter((p) => !(p.type === "file" && !p.url)),
  }));
}

function openVaultDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "userId" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readIdbVault(userId: string): Promise<AiUserVault | null> {
  const db = await openVaultDb();
  if (!db) return memoryVault.get(userId) ?? null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(userId);
      req.onsuccess = () => {
        const res = req.result as AiUserVault | undefined;
        resolve(res ?? memoryVault.get(userId) ?? null);
      };
      req.onerror = () => resolve(memoryVault.get(userId) ?? null);
    } catch {
      resolve(memoryVault.get(userId) ?? null);
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  });
}

async function writeIdbVault(vault: AiUserVault): Promise<void> {
  memoryVault.set(vault.userId, vault);
  const db = await openVaultDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(vault);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  });
}

function migrateLegacySessionMessages(userId: string): UIMessage[] {
  if (!userId || typeof sessionStorage === "undefined") return [];
  try {
    const raw = sessionStorage.getItem(`${LEGACY_STORAGE_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: UIMessage[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const m = item as Record<string, unknown>;
      if (m.role !== "user" && m.role !== "assistant") continue;
      if (typeof m.id !== "string") continue;
      if (Array.isArray(m.parts)) out.push(item as UIMessage);
    }
    return out;
  } catch {
    return [];
  }
}

export async function loadAiVault(userId: string): Promise<AiUserVault> {
  if (!userId) return emptyVault("");
  const stored = await readIdbVault(userId);
  if (stored) {
    memoryVault.set(userId, stored);
    return stored;
  }
  const migrated = migrateLegacySessionMessages(userId);
  const initial: AiUserVault = {
    ...emptyVault(userId),
    messages: compactMessagesForStorage(migrated),
  };
  if (migrated.length > 0) {
    await writeIdbVault(initial);
  }
  return initial;
}

export async function updateAiVault(
  userId: string,
  updater: (prev: AiUserVault) => AiUserVault,
): Promise<AiUserVault> {
  if (!userId) return emptyVault("");
  const current = (await readIdbVault(userId)) ?? emptyVault(userId);
  const next = updater({
    ...current,
    messages: compactMessagesForStorage(current.messages),
  });
  next.userId = userId;
  next.updatedAt = Date.now();
  next.messages = compactMessagesForStorage(next.messages);
  await writeIdbVault(next);
  return next;
}

export async function saveAiVaultMessages(userId: string, messages: UIMessage[]): Promise<void> {
  if (!userId) return;
  await updateAiVault(userId, (prev) => ({
    ...prev,
    messages: compactMessagesForStorage(messages),
  }));
}

export async function saveAiVaultDraft(
  userId: string,
  draftText: string,
  draftAttachments: LocalDraftAttachment[],
): Promise<void> {
  if (!userId) return;
  await updateAiVault(userId, (prev) => ({
    ...prev,
    draftText,
    draftAttachments,
  }));
}

export async function saveAiVaultActiveRun(
  userId: string,
  activeRun: PersistedAiRun | null,
): Promise<void> {
  if (!userId) return;
  await updateAiVault(userId, (prev) => ({
    ...prev,
    activeRun,
  }));
}

export async function clearAiVault(userId?: string): Promise<void> {
  if (typeof sessionStorage !== "undefined") {
    try {
      if (userId) {
        sessionStorage.removeItem(`${LEGACY_STORAGE_PREFIX}${userId}`);
      } else {
        const keys: string[] = [];
        for (let i = 0; i < sessionStorage.length; i++) {
          const k = sessionStorage.key(i);
          if (k && k.startsWith(LEGACY_STORAGE_PREFIX)) keys.push(k);
        }
        for (const k of keys) sessionStorage.removeItem(k);
      }
    } catch {
      // ignore
    }
  }

  if (userId) {
    memoryVault.delete(userId);
  } else {
    memoryVault.clear();
  }

  const db = await openVaultDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      if (userId) store.delete(userId);
      else store.clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  });
}

export async function hasPersistedActiveAiRun(userId: string): Promise<boolean> {
  if (!userId) return false;
  const vault = await readIdbVault(userId);
  return Boolean(vault?.activeRun);
}
