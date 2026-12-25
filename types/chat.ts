export type Role = "user" | "assistant";
export type Message = {
  id: string;
  role: Role;
  content: string;
  createdAt: number;
  status?: "streaming" | "error";
  // Model attribution for this specific response, never derived from the
  // currently selected mode. Two distinct facts are kept apart:
  // - modelId/modelName: the model RESOLVED BY THE SHANKARGPT BACKEND for
  //   the requested category (allowlist value from response headers).
  //   This alone does NOT prove NVIDIA served that model.
  // - reportedModelId: the model ACTUALLY REPORTED BY NVIDIA in the
  //   upstream stream metadata, when present.
  // UI must not present modelId as NVIDIA-confirmed unless
  // reportedModelId is present and matches (or reportedModelId itself
  // is shown). Optional for compatibility: absent on messages stored
  // before model transparency existed, and when the server reported no
  // model (e.g. API not configured).
  modelId?: string;
  modelName?: string;
  reportedModelId?: string;
  // Routing attribution (Auto mode era): what the user requested, the
  // category the backend actually used, whether Auto routing chose it,
  // and whether the single controlled Auto fallback fired (with the
  // model that failed first). All optional for backward compatibility
  // with messages stored before these existed.
  requestedMode?: "auto" | "reasoning" | "coding" | "general" | "fast";
  category?: "reasoning" | "coding" | "general" | "fast";
  autoRouted?: boolean;
  fallbackUsed?: boolean;
  fallbackFromModelId?: string;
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
