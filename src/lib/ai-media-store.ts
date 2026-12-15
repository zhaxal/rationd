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

export interface PendingOfflineMessage {
  runId: string;
  userMessageId: string;
  currentDate: string;
  text: string;
  attachments: LocalDraftAttachment[];
  createdAt: number;
}

export interface AiUserVault {
  userId: string;
  draftText: string;
  draftAttachments: LocalDraftAttachment[];
  pendingOfflineMessage: PendingOfflineMessage | null;
  updatedAt: number;
}

const DB_NAME = "rationd-ai-vault";
const STORE_NAME = "vault";
const DB_VERSION = 1;
const LEGACY_STORAGE_PREFIX = "rationd.ai.chat.";

const memoryVault = new Map<string, AiUserVault>();
const vaultQueues = new Map<string, Promise<unknown>>();

function emptyVault(userId: string): AiUserVault {
  return {
    userId,
    draftText: "",
    draftAttachments: [],
    pendingOfflineMessage: null,
    updatedAt: Date.now(),
  };
}

function normalizeVault(userId: string, raw: unknown): AiUserVault {
  if (!raw || typeof raw !== "object") {
    return emptyVault(userId);
  }
  const obj = raw as Partial<AiUserVault>;
  return {
    userId,
    draftText: typeof obj.draftText === "string" ? obj.draftText : "",
    draftAttachments: Array.isArray(obj.draftAttachments) ? obj.draftAttachments : [],
    pendingOfflineMessage:
      obj.pendingOfflineMessage && typeof obj.pendingOfflineMessage === "object"
        ? obj.pendingOfflineMessage
        : null,
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : Date.now(),
  };
}

function serializeVaultOp<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const key = userId || "__default__";
  const prev = vaultQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  vaultQueues.set(key, settled);
  void settled.then(() => {
    if (vaultQueues.get(key) === settled) {
      vaultQueues.delete(key);
    }
  });
  return next;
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
        const res = req.result;
        resolve(res ? normalizeVault(userId, res) : memoryVault.get(userId) ?? null);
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

export async function loadAiVault(userId: string): Promise<AiUserVault> {
  if (!userId) return emptyVault("");
  return serializeVaultOp(userId, async () => {
    const stored = await readIdbVault(userId);
    if (stored) {
      memoryVault.set(userId, stored);
      return stored;
    }
    return emptyVault(userId);
  });
}

export async function updateAiVault(
  userId: string,
  updater: (prev: AiUserVault) => AiUserVault,
): Promise<AiUserVault> {
  if (!userId) return emptyVault("");
  return serializeVaultOp(userId, async () => {
    const current = (await readIdbVault(userId)) ?? emptyVault(userId);
    const next = normalizeVault(userId, updater(current));
    next.updatedAt = Date.now();
    await writeIdbVault(next);
    return next;
  });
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

export async function saveAiVaultPendingMessage(
  userId: string,
  pendingOfflineMessage: PendingOfflineMessage | null,
): Promise<void> {
  if (!userId) return;
  await updateAiVault(userId, (prev) => ({
    ...prev,
    pendingOfflineMessage,
  }));
}

export async function clearAiVault(userId?: string): Promise<void> {
  const clearWork = async () => {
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
  };

  if (userId) {
    return serializeVaultOp(userId, clearWork);
  }
  return clearWork();
}

export async function hasPendingOfflineAiMessage(userId: string): Promise<boolean> {
  if (!userId) return false;
  const vault = await readIdbVault(userId);
  return Boolean(vault?.pendingOfflineMessage);
}
