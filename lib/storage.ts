
import { openDB } from "idb";
import type { Conversation, Folder } from "@/types/chat";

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

export async function getConversations(): Promise<Conversation[]> {
  const db = await getDB();
  return (await db.getAll("conversations")).sort(
    (a, b) => b.updatedAt - a.updatedAt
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

export async function clearDatabase() {
  const db = await getDB();
  await Promise.all([
    db.clear("conversations"),
    db.clear("folders"),
  ]);
}
