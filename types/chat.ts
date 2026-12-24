export type Role = "user" | "assistant";
export type Message = {
  id: string;
  role: Role;
  content: string;
  createdAt: number;
  status?: "streaming" | "error";
};
export type Conversation = {
  id: string;
  title: string;
  messages: Message[];
  createdAt: number;
  updatedAt: number;
  pinned?: boolean;
  archived?: boolean;
  folderId?: string | null;
};
export type Folder = { id: string; name: string; createdAt: number };
