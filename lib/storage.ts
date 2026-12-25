
import { openDB } from "idb";
import type { Conversation, Folder, Message } from "@/types/chat";

// Retained verbatim through the ShankarGPT rebrand: renaming the
// IndexedDB database would orphan every user's saved conversations.
const DB_NAME = "koppugpt-local";
const DB_VERSION = 1;

let dbPromise: ReturnType<typeof openDB> | undefined;

function getDB() {
  if (typeof indexedDB === "undefined") {
    throw new Error("Browser storage is unavailable.");
  }

  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains("conversations")) {
          const store = db.createObjectStore("conversations", {
            keyPath: "id",
          });
          store.createIndex("updatedAt", "updatedAt");
        }

        if (!db.objectStoreNames.contains("folders")) {
          db.createObjectStore("folders", { keyPath: "id" });
        }
      },
    });
  }

  return dbPromise;
}

// A conversation persisted while a stream was still running (e.g. a
// rename mid-generation, then the tab closed) can contain an assistant
// message stuck at status "streaming" forever. Normalize those on load
// so reload recovery never shows an eternal THINKING indicator.
function normalizeLoadedConversation(
  conversation: Conversation
): Conversation {
  if (
    !conversation.messages?.some(m => m.status === "streaming")
  ) {
    return conversation;
  }

  return {
    ...conversation,
    messages: conversation.messages.map(m =>
      m.status === "streaming"
        ? {
            ...m,
            content: m.content || "Generation stopped.",
            status: undefined,
          }
        : m
    ),
  };
}

export async function getConversations(): Promise<Conversation[]> {
  const db = await getDB();
  return (await db.getAll("conversations"))
    .map(normalizeLoadedConversation)
    // Pinned conversations first (then most recently updated), so the
    // pin action visibly sticks across reloads. The page applies the
    // same ordering to in-memory updates.
    .sort(
      (a, b) =>
        Number(b.pinned ?? false) - Number(a.pinned ?? false) ||
        b.updatedAt - a.updatedAt
    );
}

export async function saveConversation(conversation: Conversation) {
  const db = await getDB();
  await db.put("conversations", conversation);
}

export async function deleteConversation(id: string) {
  const db = await getDB();
  await db.delete("conversations", id);
}

export async function getFolders(): Promise<Folder[]> {
  const db = await getDB();
  return (await db.getAll("folders")).sort(
    (a, b) => a.createdAt - b.createdAt
  );
}

export async function saveFolder(folder: Folder) {
  const db = await getDB();
  await db.put("folders", folder);
}

export async function deleteFolder(id: string) {
  const db = await getDB();
  const tx = db.transaction(["folders", "conversations"], "readwrite");

  await tx.objectStore("folders").delete(id);

  const conversations = await tx.objectStore("conversations").getAll();

  await Promise.all(
    conversations
      .filter((c) => c.folderId === id)
      .map((c) =>
        tx.objectStore("conversations").put({ ...c, folderId: null })
      )
  );

  await tx.done;
}

// --- Import validation -------------------------------------------------
//
// Import files are user-supplied JSON: treat them as untrusted. The
// whole payload is validated and sanitized BEFORE anything is written,
// and the replacement happens in a single IndexedDB transaction, so an
// invalid file can never partially modify existing data.

const MAX_IMPORT_CONVERSATIONS = 2_000;
const MAX_IMPORT_FOLDERS = 500;
const MAX_IMPORT_MESSAGES_PER_CONVERSATION = 5_000;
const MAX_IMPORT_CONTENT_CHARS = 500_000;
const MAX_IMPORT_ID_CHARS = 128;
const MAX_IMPORT_TITLE_CHARS = 500;

function invalidImport(): never {
  throw new Error("invalid_import");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value)
  );
}

function validId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_IMPORT_ID_CHARS
  ) {
    invalidImport();
  }
  return value;
}

function validTimestamp(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0
  ) {
    invalidImport();
  }
  return value;
}

function optionalCleanString(
  value: unknown,
  maxChars: number
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxChars) {
    invalidImport();
  }
  return value;
}

function sanitizeMessage(value: unknown): Message {
  if (!isRecord(value)) invalidImport();

  if (value.role !== "user" && value.role !== "assistant") {
    invalidImport();
  }
  if (
    typeof value.content !== "string" ||
    value.content.length > MAX_IMPORT_CONTENT_CHARS
  ) {
    invalidImport();
  }
  if (
    value.status !== undefined &&
    value.status !== "streaming" &&
    value.status !== "error"
  ) {
    invalidImport();
  }

  // A message exported mid-stream must not come back as eternally
  // "streaming" after import (reload recovery, same rule as loading).
  const wasStreaming = value.status === "streaming";

  return {
    id: validId(value.id),
    role: value.role,
    content:
      wasStreaming && value.content === ""
        ? "Generation stopped."
        : value.content,
    createdAt: validTimestamp(value.createdAt),
    ...(wasStreaming
      ? {}
      : value.status === "error"
        ? { status: "error" as const }
        : {}),
    modelId: optionalCleanString(value.modelId, 200),
    modelName: optionalCleanString(value.modelName, 200),
    reportedModelId: optionalCleanString(value.reportedModelId, 200),
    requestedMode: optionalModeString(value.requestedMode),
    category: optionalCategoryString(value.category),
    autoRouted: optionalBoolean(value.autoRouted),
    fallbackUsed: optionalBoolean(value.fallbackUsed),
    fallbackFromModelId: optionalCleanString(
      value.fallbackFromModelId,
      200
    ),
  };
}

const MESSAGE_CATEGORIES = new Set([
  "reasoning",
  "coding",
  "general",
  "fast",
]);

function optionalModeString(value: unknown) {
  if (value === undefined) return undefined;
  if (value === "auto" || MESSAGE_CATEGORIES.has(value as string)) {
    return value as Message["requestedMode"];
  }
  invalidImport();
}

function optionalCategoryString(value: unknown) {
  if (value === undefined) return undefined;
  if (MESSAGE_CATEGORIES.has(value as string)) {
    return value as Message["category"];
  }
  invalidImport();
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") invalidImport();
  return value;
}

function sanitizeConversation(value: unknown): Conversation {
  if (!isRecord(value)) invalidImport();
  if (typeof value.title !== "string") invalidImport();
  if (!Array.isArray(value.messages)) invalidImport();
  if (value.messages.length > MAX_IMPORT_MESSAGES_PER_CONVERSATION) {
    invalidImport();
  }
  if (
    value.pinned !== undefined &&
    typeof value.pinned !== "boolean"
  ) {
    invalidImport();
  }
  if (
    value.archived !== undefined &&
    typeof value.archived !== "boolean"
  ) {
    invalidImport();
  }
  if (
    value.folderId !== undefined &&
    value.folderId !== null &&
    typeof value.folderId !== "string"
  ) {
    invalidImport();
  }

  const messages = value.messages.map(sanitizeMessage);
  if (new Set(messages.map(m => m.id)).size !== messages.length) {
    invalidImport();
  }

  return {
    id: validId(value.id),
    title: value.title.slice(0, MAX_IMPORT_TITLE_CHARS),
    messages,
    createdAt: validTimestamp(value.createdAt),
    updatedAt: validTimestamp(value.updatedAt),
    pinned: value.pinned,
    archived: value.archived,
    folderId: value.folderId ?? undefined,
  };
}

function sanitizeFolder(value: unknown): Folder {
  if (!isRecord(value)) invalidImport();
  if (typeof value.name !== "string" || value.name.length > 200) {
    invalidImport();
  }
  return {
    id: validId(value.id),
    name: value.name,
    createdAt: validTimestamp(value.createdAt),
  };
}

/**
 * Validate an untrusted import payload (already JSON-parsed) and return
 * a sanitized copy safe to store. Throws Error("invalid_import") on any
 * problem; performs no writes itself.
 */
export function validateImportData(data: unknown): {
  conversations: Conversation[];
  folders: Folder[];
} {
  if (!isRecord(data)) invalidImport();
  if (data.version !== 1) invalidImport();
  if (!Array.isArray(data.conversations)) invalidImport();
  if (!Array.isArray(data.folders)) invalidImport();
  if (data.conversations.length > MAX_IMPORT_CONVERSATIONS) {
    invalidImport();
  }
  if (data.folders.length > MAX_IMPORT_FOLDERS) invalidImport();

  const conversations = data.conversations.map(sanitizeConversation);
  const folders = data.folders.map(sanitizeFolder);

  if (
    new Set(conversations.map(c => c.id)).size !== conversations.length
  ) {
    invalidImport();
  }
  if (new Set(folders.map(f => f.id)).size !== folders.length) {
    invalidImport();
  }

  return { conversations, folders };
}

/**
 * Replace ALL local data with a validated import payload, atomically:
 * validation happens before any write, and the clear + inserts run in a
 * single readwrite transaction across both stores, so a failure cannot
 * leave a half-imported database behind.
 */
export async function replaceDatabase(data: unknown): Promise<void> {
  const { conversations, folders } = validateImportData(data);

  const db = await getDB();
  const tx = db.transaction(["conversations", "folders"], "readwrite");

  await tx.objectStore("conversations").clear();
  await tx.objectStore("folders").clear();

  for (const conversation of conversations) {
    await tx.objectStore("conversations").put(conversation);
  }
  for (const folder of folders) {
    await tx.objectStore("folders").put(folder);
  }

  await tx.done;
}

export async function clearDatabase() {
  const db = await getDB();
  const tx = db.transaction(["conversations", "folders"], "readwrite");

  await tx.objectStore("conversations").clear();
  await tx.objectStore("folders").clear();

  await tx.done;
}
