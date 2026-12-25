export type Role = "user" | "assistant";
export type Message = {
  id: string;
  role: Role;
  content: string;
  createdAt: number;
  status?: "streaming" | "error";
  // Actual NVIDIA model that produced this response, as reported by the
  // server for this specific response (resolved-model headers / upstream
  // stream metadata) - never derived from the currently selected mode.
  // Optional for compatibility: absent on messages stored before model
  // transparency existed, and when the server reported no model (e.g.
  // API not configured).
  modelId?: string;
  modelName?: string;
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
