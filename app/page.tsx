"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import {
  ArrowUp, BookOpen, Check, ChevronDown, ChevronLeft, Compass, Copy,
  FolderPlus, Hammer, Menu, MessageSquarePlus, Moon, MoreHorizontal,
  Pencil, Pin, PinOff, Plus, RotateCw, Search, Settings2, Sparkles, Square, Sun,
  Trash2, X, Zap
} from "lucide-react";
import PlasmaCore from "@/components/PlasmaCore";
import type { PlasmaCoreState } from "@/components/PlasmaCore";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Conversation, Message, Folder } from "@/types/chat";
import {
  deleteConversation, deleteFolder, getConversations,
  getFolders, saveConversation, saveFolder,
  replaceDatabase, clearDatabase
} from "@/lib/storage";

// "auto" is the default for new users: the server routes each request
// to a category deterministically (lib/ai/models.ts (Auto routing section)). A saved manual
// preference always wins over this default.
const MODEL_OPTIONS = [
  { value: "auto", label: "Shankar Auto", description: "ShankarGPT picks the best mode for each request" },
  { value: "reasoning", label: "Shankar Reasoning", description: "Deep thinking and complex problem-solving" },
  { value: "coding", label: "Shankar Coding", description: "Programming, debugging and algorithms" },
  { value: "general", label: "Shankar General", description: "Everyday conversations, learning and writing" },
  { value: "fast", label: "Shankar Fast", description: "Quick answers and low-latency tasks" },
] as const;

type ChatMode = (typeof MODEL_OPTIONS)[number]["value"];

const isChatMode = (value: string | null): value is ChatMode =>
  MODEL_OPTIONS.some(option => option.value === value);

const uid = () => crypto.randomUUID();
const now = () => Date.now();

// Single ordering rule (mirrors lib/storage.ts): pinned first, then
// most recently updated.
const compareConversations = (a: Conversation, b: Conversation) =>
  Number(b.pinned ?? false) - Number(a.pinned ?? false) ||
  b.updatedAt - a.updatedAt;

// --- Conversation history budgeting -----------------------------------
// Sending the entire history on every turn makes time-to-first-token
// grow with conversation length (and long conversations would exceed
// the API's message cap outright). Instead, send a token-budgeted
// window: the most recent context that fits, plus the opening exchange
// when there is room - recent context stays verbatim, early context is
// preserved when it fits. The latest user message is always included.
const HISTORY_TOKEN_BUDGET = 16_000;
// Rough chars-per-token heuristic; deliberately conservative.
const estimateMessageTokens = (m: Message) =>
  Math.ceil(m.content.length / 4) + 4;

function buildApiHistory(
  messages: Message[]
): { role: Message["role"]; content: string }[] {
  const usable = messages.filter(m => m.content.trim().length > 0);

  const recent: Message[] = [];
  let used = 0;
  for (let i = usable.length - 1; i >= 0; i--) {
    const tokens = estimateMessageTokens(usable[i]);
    if (recent.length > 0 && used + tokens > HISTORY_TOKEN_BUDGET) break;
    recent.unshift(usable[i]);
    used += tokens;
  }

  // Some endpoints (e.g. Nemotron Lightning) require strictly
  // alternating roles after the system message. A budget window cut
  // mid-turn can start with an assistant message - drop leading
  // assistant turns (they contextually depend on their dropped user
  // turn anyway). The latest user message is last, never affected.
  while (recent.length > 1 && recent[0].role !== "user") {
    recent.shift();
  }

  // Preserve the opening exchange (task/context-setting turns) when it
  // still fits alongside the recent window.
  const first = usable[0];
  const second = usable[1];
  if (first && !recent.includes(first)) {
    const firstTokens = estimateMessageTokens(first);
    if (used + firstTokens <= HISTORY_TOKEN_BUDGET) {
      recent.unshift(first);
      used += firstTokens;
      if (second && !recent.includes(second)) {
        const secondTokens = estimateMessageTokens(second);
        if (used + secondTokens <= HISTORY_TOKEN_BUDGET) {
          recent.splice(1, 0, second);
        }
      }
    }
  }

  return recent.map(m => ({ role: m.role, content: m.content }));
}

// Clipboard write with legacy fallback. Returns false only when the
// browser blocked every path (the caller surfaces a notice).
async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    let succeeded = false;
    try {
      succeeded = document.execCommand("copy");
    } catch {
      succeeded = false;
    }
    textarea.remove();
    return succeeded;
  }
}

// Flatten a React node's text (used to copy a rendered code block).
function extractNodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join("");
  if (typeof node === "object" && "props" in node) {
    const child = (node as { props?: { children?: ReactNode } }).props?.children;
    return extractNodeText(child);
  }
  return "";
}

// Fenced code block wrapper with a working Copy-code button.
function CodeBlock({ children }: { children?: ReactNode }) {
  const [copiedCode, setCopiedCode] = useState(false);
  const copyCode = async () => {
    const text = extractNodeText(children).replace(/\n$/, "");
    if (await copyTextToClipboard(text)) {
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1400);
    }
  };
  return (
    <div className="code-block">
      <div className="code-block-bar">
        <span>code</span>
        <button type="button" className="code-copy" onClick={copyCode}>
          {copiedCode ? <Check size={12} /> : <Copy size={12} />}
          {copiedCode ? "Copied" : "Copy code"}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

// One rendered message. Memoized: during streaming only the target
// assistant message gets a new object identity per flush, so all
// history rows skip re-rendering (and their Markdown re-parsing)
// while a response streams in.
const MessageArticle = memo(function MessageArticle({
  m,
  isCopied,
  isModelExpanded,
  onCopy,
  onToggleModel,
  onEditUser,
  onRegenerate,
}: {
  m: Message;
  isCopied: boolean;
  isModelExpanded: boolean;
  onCopy: (id: string, content: string) => void;
  onToggleModel: (id: string) => void;
  onEditUser: (id: string, content: string) => void;
  onRegenerate: (id: string) => void;
}) {
  return (
        <article
          className={`message ${m.role}`}
          key={m.id}
        >
          <div className="message-avatar">
            {m.role === "user" ? "Y" : "S"}
          </div>

          <div className="message-body">
            <div className="message-meta">
              {m.role === "user" ? "YOU" : "ShankarGPT"}

              {m.status === "streaming" && (
                <span className="streaming-label">
                  <i /> THINKING
                </span>
              )}
            </div>

            <div className="markdown">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
                }}
              >
                {m.content || ""}
              </ReactMarkdown>

              {m.status === "streaming" && !m.content && (
                <>
                  <span className="typing-indicator">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="waiting-note">
                    Waiting for the first content…
                  </span>
                </>
              )}
            </div>

            {m.role === "user" && (
              <div className="message-actions">
                <button onClick={() => onEditUser(m.id, m.content)}>
                  <Pencil size={13} /> Edit
                </button>
              </div>
            )}

            {m.role === "assistant" &&
              (m.content || m.modelId || m.reportedModelId) && (
              <div className="message-actions">
                {m.content && (
                  <button onClick={() => onCopy(m.id, m.content)}>
                    {isCopied
                      ? <Check size={13} />
                      : <Copy size={13} />}
                    {isCopied ? "Copied" : "Copy"}
                  </button>
                )}

                {m.status !== "streaming" && (
                  <button onClick={() => onRegenerate(m.id)}>
                    <RotateCw size={13} />
                    {m.status === "error" ? "Retry" : "Regenerate"}
                  </button>
                )}

                {m.fallbackUsed && (
                  <span className="model-info-kind">
                    Auto fallback used
                  </span>
                )}

                {(m.modelId || m.reportedModelId) && (
                  <span className="model-info">
                    <button
                      type="button"
                      className="model-info-toggle"
                      aria-expanded={isModelExpanded}
                      aria-label={
                        isModelExpanded
                          ? "Hide model details"
                          : "Reveal model details"
                      }
                      title={m.reportedModelId ?? m.modelId}
                      onClick={() => onToggleModel(m.id)}
                    >
                      {m.reportedModelId &&
                      m.modelId &&
                      m.reportedModelId !== m.modelId
                        ? m.reportedModelId
                        : (m.modelName ??
                          m.reportedModelId ??
                          m.modelId)}
                    </button>

                    {isModelExpanded && (
                      <>
                      {(m.reportedModelId &&
                      m.modelId &&
                      m.reportedModelId !== m.modelId ? (
                        <>
                          <span className="model-info-kind">
                            Reported by NVIDIA
                          </span>
                          <code className="model-id">
                            {m.reportedModelId}
                          </code>
                          <span className="model-info-kind">
                            Resolved by ShankarGPT
                          </span>
                          <code className="model-id">{m.modelId}</code>
                        </>
                      ) : (
                        <>
                          <span className="model-info-kind">
                            {m.reportedModelId
                              ? "Reported by NVIDIA · Resolved by ShankarGPT"
                              : "Resolved by ShankarGPT"}
                          </span>
                          <code className="model-id">
                            {m.reportedModelId ?? m.modelId}
                          </code>
                        </>
                      ))}
                      {(m.requestedMode || m.category || m.fallbackUsed) && (
                        <>
                          <span className="model-info-kind">
                            {m.autoRouted ? "Auto routed" : "Requested mode"}
                          </span>
                          <code className="model-id">
                            {m.autoRouted
                              ? `Auto \u2192 ${m.category ?? m.requestedMode ?? ""}`
                              : (m.requestedMode ?? m.category ?? "")}
                          </code>
                          {m.fallbackUsed && (
                            <>
                              <span className="model-info-kind">
                                Auto fallback (primary failed before streaming)
                              </span>
                              <code className="model-id">
                                {m.fallbackFromModelId ?? "earlier model"}
                              </code>
                            </>
                          )}
                        </>
                      )}
                      </>
                    )}
                  </span>
                )}
              </div>
            )}
          </div>
        </article>
  );
});

export default function Home() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [model, setModel] = useState<ChatMode>("auto");
  // In-flight generation is tracked per conversation, not globally: a
  // stream running in one conversation must not block sending in another.
  const [streamingIds, setStreamingIds] =
    useState<ReadonlySet<string>>(new Set());
  // The composer is only "busy" (shows Stop instead of Send) while the
  // conversation currently on screen is generating. In a new or idle
  // conversation it is immediately usable, even if another conversation
  // is still streaming in the background.
  const busy = activeId !== null && streamingIds.has(activeId);
  const [notice, setNotice] = useState("");
  // Composer focus drives the Plasma Core "listening" state.
  const [inputFocused, setInputFocused] = useState(false);
  const [apiConfigured, setApiConfigured] = useState<boolean | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  // Message whose full model ID is currently revealed, if any.
  const [expandedModel, setExpandedModel] = useState<string | null>(null);
  const [folderName, setFolderName] = useState("");
  const [showFolderInput, setShowFolderInput] = useState(false);
  const [mobileMenu, setMobileMenu] = useState(false);
  // Conversation actions menu / inline rename / delete confirmation.
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDelete, setConfirmDelete] =
    useState<Conversation | "all" | null>(null);
  const [toast, setToast] = useState("");

  // One AbortController per in-flight conversation (keyed by conversation
  // id), so stopping or finishing one request can never cancel or clear
  // the bookkeeping of another conversation's request.
  const controllersRef = useRef(new Map<string, AbortController>());
  // Monotonic per-conversation request sequence. Bumped for every new
  // request (and when a conversation is deleted or data is replaced) so
  // callbacks from a superseded request can tell they are stale and must
  // not write their snapshot over newer state or IndexedDB.
  const requestSeqRef = useRef(new Map<string, number>());
  // Synchronous mirror of streamingIds. send() guards on this ref rather
  // than on React state, so rapid repeat sends cannot slip past a stale
  // closure before the next render.
  const streamingRef = useRef(new Set<string>());
  // Latest rendered conversations, used when persisting a finished stream
  // so fields changed in the UI meanwhile (rename, pin) are not clobbered
  // by the snapshot captured when the request started.
  const conversationsRef = useRef<Conversation[]>([]);
  // Synchronous mirror of activeId so stable edit/regenerate callbacks
  // can find the live conversation without depending on render state.
  const activeIdRef = useRef<string | null>(null);
  const modelRef = useRef<ChatMode>("auto");
  const bottomRef = useRef<HTMLDivElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  // Auto-scroll only while the user is (near) the bottom; scrolling up
  // to read history during generation must not be fought by the chat.
  const stickToBottomRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Serializes IndexedDB writes per conversation so concurrent
  // persist() calls (e.g. a rename landing while a stream settles)
  // cannot complete out of order and overwrite newer state.
  const persistQueueRef = useRef(new Map<string, Promise<unknown>>());
  const menuTriggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const confirmDeleteRef = useRef<Conversation | "all" | null>(null);
  const openMenuIdRef = useRef<string | null>(null);
  const renameCancelRef = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const active = conversations.find(c => c.id === activeId) || null;

  // Plasma Core state, derived only from real events (never faked):
  // error notice/last failed response -> error; in-flight request with
  // no visible content yet -> thinking; content streaming -> generating;
  // composer focused -> listening; otherwise idle.
  const lastAssistant = active
    ? [...active.messages].reverse().find(m => m.role === "assistant")
    : undefined;
  const coreState: PlasmaCoreState =
    notice || lastAssistant?.status === "error"
      ? "error"
      : busy
        ? lastAssistant?.content
          ? "generating"
          : "thinking"
        : inputFocused
          ? "listening"
          : "idle";

  const greeting = useMemo(() => {
    const h = new Date().getHours();
    if (h < 5) return "Burning the midnight oil";
    if (h < 12) return "Good morning";
    if (h < 17) return "Good afternoon";
    return "Good evening";
  }, []);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    // Fast path (also the common case during streaming): with no query,
    // skip scanning message bodies entirely.
    if (!q) return conversations.filter(c => !c.archived);

    return conversations.filter(
      c =>
        !c.archived &&
        (c.title.toLowerCase().includes(q) ||
          c.messages.some(m => m.content.toLowerCase().includes(q)))
    );
  }, [conversations, query]);

  // Load conversations and folders.
  const refresh = useCallback(async () => {
    const [cs, fs] = await Promise.all([
      getConversations(),
      getFolders()
    ]);

    setConversations([...cs].sort(compareConversations));
    setFolders(fs);
  }, []);

  useEffect(() => {
    refresh().catch(() => {
      setNotice(
        "Local storage could not be opened. Try a modern browser with site storage enabled."
      );
    });

    fetch("/api/health")
      .then(r => r.json())
      .then(d => setApiConfigured(d.configured))
      .catch(() => setApiConfigured(false));

    // Storage keys intentionally keep their pre-rebrand names
    // ("koppugpt-*") so existing users keep settings/conversations.
    const savedTheme = localStorage.getItem("koppugpt-theme");
    if (savedTheme === "light") setTheme("light");

    const savedModel = localStorage.getItem("koppugpt-model");
    if (isChatMode(savedModel)) setModel(savedModel);
  }, [refresh]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  useEffect(() => {
    confirmDeleteRef.current = confirmDelete;
  }, [confirmDelete]);

  useEffect(() => {
    openMenuIdRef.current = openMenuId;
  }, [openMenuId]);

  // Close the conversation actions menu on any outside click.
  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t?.closest(`[data-conv-menu="${openMenuId}"]`)) {
        setOpenMenuId(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openMenuId]);

  const showToast = (message: string) => {
    setToast(message);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(""), 2800);
  };

  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  useEffect(() => {
    modelRef.current = model;
  }, [model]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("koppugpt-theme", theme);
  }, [theme]);

  // A new conversation view starts stuck to the bottom.
  useEffect(() => {
    stickToBottomRef.current = true;
  }, [activeId]);

  // Keep up with streaming output without fighting the user: scroll
  // only when stuck to the bottom, and use instant positioning while
  // generating (repeatedly restarting a smooth animation on every
  // streamed flush is janky and expensive); smooth-scroll once when
  // generation settles.
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: busy ? "auto" : "smooth"
    });
  }, [active?.messages, busy]);

  // Advertised shortcuts: Cmd/Ctrl+K = new conversation (shown on the
  // New conversation button), "/" = focus conversation search (shown in
  // the search box). Both were previously decorative. Never hijack
  // typing in inputs, and let Escape close transient surfaces.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setActiveId(null);
        setInput("");
        setNotice("");
        setMobileMenu(false);
        textareaRef.current?.focus();
        return;
      }

      if (e.key === "Escape") {
        // Priority: delete confirmation first, then the actions menu
        // (returning focus to its trigger), then other surfaces.
        if (confirmDeleteRef.current) {
          setConfirmDelete(null);
          return;
        }
        if (openMenuIdRef.current) {
          const id = openMenuIdRef.current;
          setOpenMenuId(null);
          menuTriggerRefs.current.get(id)?.focus();
          return;
        }
        setSettingsOpen(false);
        setMobileMenu(false);
        return;
      }

      if (e.key === "/" && !typing) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Save a conversation locally. Writes for the same conversation are
  // serialized through a per-conversation promise chain so a slower,
  // older write can never land after (and overwrite) a newer one.
  const persist = async (next: Conversation) => {
    const previous =
      persistQueueRef.current.get(next.id) ?? Promise.resolve();

    const run = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          await saveConversation(next);
        } catch {
          // Storage full/blocked: keep the conversation in memory and
          // tell the user, instead of failing the send() that called
          // persist() (which would strand a "streaming" placeholder).
          setNotice(
            "Local storage could not save this conversation. " +
              "It remains in memory only — export it before reloading."
          );
        }

        setConversations(prev =>
          [next, ...prev.filter(c => c.id !== next.id)]
            .sort(compareConversations)
        );
      });

    persistQueueRef.current.set(next.id, run);

    try {
      await run;
    } finally {
      if (persistQueueRef.current.get(next.id) === run) {
        persistQueueRef.current.delete(next.id);
      }
    }
  };

  // Reflect a conversation's streaming state in both the synchronous ref
  // (send guard) and React state (rendering).
  const setStreaming = (id: string, on: boolean) => {
    if (on) streamingRef.current.add(id);
    else streamingRef.current.delete(id);
    setStreamingIds(new Set(streamingRef.current));
  };

  // True only while `controller` is still the latest request for its
  // conversation. Stale requests must not update state or IndexedDB.
  const isCurrentRequest = (
    id: string,
    seq: number,
    controller: AbortController
  ) =>
    requestSeqRef.current.get(id) === seq &&
    controllersRef.current.get(id) === controller;

  // Cancel and invalidate any in-flight request for a conversation, e.g.
  // when it is deleted or all data is replaced. Removing the sequence
  // entry makes isCurrentRequest false for the in-flight request, turning
  // its completion callbacks into no-ops, so it cannot resurrect or
  // overwrite the conversation afterwards. (Deleting rather than
  // incrementing also keeps the map bounded to in-flight conversations.)
  const invalidateRequest = (id: string) => {
    requestSeqRef.current.delete(id);
    controllersRef.current.get(id)?.abort();
    controllersRef.current.delete(id);
    if (streamingRef.current.delete(id)) {
      setStreamingIds(new Set(streamingRef.current));
    }
  };

  const invalidateAllRequests = () => {
    for (const id of [...controllersRef.current.keys()]) {
      invalidateRequest(id);
    }
  };

  const newChat = () => {
    // Deliberately do not abort anything or reset any streaming state
    // here: a response still generating for the previous conversation
    // keeps streaming into that conversation in the background, and this
    // new conversation is usable immediately because `busy` is derived
    // from the active conversation only.
    setActiveId(null);
    setInput("");
    setNotice("");
    setMobileMenu(false);
    textareaRef.current?.focus();
  };

  const startFolder = async () => {
    if (!folderName.trim()) return;

    const folder = {
      id: uid(),
      name: folderName.trim().slice(0, 40),
      createdAt: now()
    };

    await saveFolder(folder);
    setFolders(p => [...p, folder]);
    setFolderName("");
    setShowFolderInput(false);
  };

  // Stop generation for the conversation on screen only; streams running
  // in other conversations keep going. The streaming flag is cleared by
  // send()'s finally block once the AbortError has propagated and the
  // stopped snapshot has been persisted, so a follow-up message cannot
  // race the stopped request's final write.
  const stop = () => {
    if (!activeId) return;
    controllersRef.current.get(activeId)?.abort();
  };

  // Run one generation for a prepared conversation snapshot whose last
  // message is the streaming assistant placeholder. Shared by send(),
  // regenerate(), and editAndResend() below so every path gets identical
  // streaming, attribution, persistence, and stale-request handling.
  const startGeneration = async (
    base: Conversation,
    assistantMessage: Message
  ) => {
    const conversationId = base.id;

    if (streamingRef.current.has(conversationId)) return;

    const seq = (requestSeqRef.current.get(conversationId) ?? 0) + 1;
    requestSeqRef.current.set(conversationId, seq);

    const controller = new AbortController();
    controllersRef.current.set(conversationId, controller);
    setStreaming(conversationId, true);

    setActiveId(conversationId);
    setInput("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";

    // Update the interface immediately without waiting for IndexedDB.
    setConversations(prev =>
      [base, ...prev.filter(c => c.id !== base.id)]
    );

    // Partial answer accumulated by this request only. Declared outside
    // the try block so the stopped/error paths below can use it.
    let answer = "";

    // Client-side timing (console only, no content is logged): when
    // the first visible content was rendered and total generation
    // time. The server emits the authoritative per-request timing log.
    const sendStartedAt = performance.now();
    let firstVisibleMs: number | undefined;

    // Model attribution for THIS response. Two facts are kept apart:
    // - responseModelId/Name: model RESOLVED BY THE SHANKARGPT BACKEND
    //   for the requested category (response headers). Alone, this does
    //   NOT prove NVIDIA served that model.
    // - responseReportedModelId: model ACTUALLY REPORTED BY NVIDIA in
    //   the upstream stream metadata, when present.
    // Neither is derived from the currently selected mode in the UI, so
    // attribution stays attached to the correct response even if the
    // user switches mode or conversation while generating.
    let responseModelId: string | undefined;
    let responseModelName: string | undefined;
    let responseReportedModelId: string | undefined;
    // Routing attribution from response headers: requested mode, final
    // category, Auto routing, and any disclosed fallback.
    let responseRequestedMode: Message["requestedMode"];
    let responseCategory: Message["category"];
    let responseAutoRouted: boolean | undefined;
    let responseFallbackUsed: boolean | undefined;
    let responseFallbackFromModelId: string | undefined;

    // Display name is only valid alongside the resolved ID it names:
    // if NVIDIA reported serving a different model, the resolved name
    // must not be shown paired with the reported ID.
    const resolvedModelName = () =>
      responseReportedModelId &&
      responseModelId &&
      responseReportedModelId !== responseModelId
        ? undefined
        : responseModelName;

    // Reflect the model attribution collected so far onto this
    // request's assistant message in state (no-op if superseded).
    const applyModelInfo = () => {
      if (!isCurrentRequest(conversationId, seq, controller)) return;

      setConversations(prev =>
        prev.map(c =>
          c.id === conversationId
            ? {
                ...c,
                messages: c.messages.map(m =>
                  m.id === assistantMessage.id
                    ? {
                        ...m,
                        modelId: responseModelId,
                        modelName: resolvedModelName(),
                        reportedModelId: responseReportedModelId,
                        requestedMode: responseRequestedMode,
                        category: responseCategory,
                        autoRouted: responseAutoRouted,
                        fallbackUsed: responseFallbackUsed,
                        fallbackFromModelId: responseFallbackFromModelId
                      }
                    : m
                )
              }
            : c
        )
      );
    };

    // Snapshot to persist when this request settles. Conversation fields
    // come from the latest rendered state (preserving e.g. a rename made
    // while streaming); the message list is this request's, ending with
    // its assistant message set to `content` and carrying this
    // response's model attribution.
    const snapshot = (
      assistantContent: string,
      status?: Message["status"]
    ): Conversation => {
      const latest = conversationsRef.current.find(
        c => c.id === conversationId
      );
      const latestAssistant = latest?.messages.find(
        m => m.id === assistantMessage.id
      );

      const reportedDiffers =
        responseReportedModelId &&
        responseModelId &&
        responseReportedModelId !== responseModelId;

      return {
        ...(latest ?? base),
        messages: base.messages.map(m =>
          m.id === assistantMessage.id
            ? {
                ...m,
                content: assistantContent,
                status,
                modelId: responseModelId ?? latestAssistant?.modelId,
                modelName: reportedDiffers
                  ? undefined
                  : responseModelName ?? latestAssistant?.modelName,
                reportedModelId:
                  responseReportedModelId ??
                  latestAssistant?.reportedModelId,
                requestedMode:
                  responseRequestedMode ?? latestAssistant?.requestedMode,
                category: responseCategory ?? latestAssistant?.category,
                autoRouted:
                  responseAutoRouted ?? latestAssistant?.autoRouted,
                fallbackUsed:
                  responseFallbackUsed ?? latestAssistant?.fallbackUsed,
                fallbackFromModelId:
                  responseFallbackFromModelId ??
                  latestAssistant?.fallbackFromModelId
              }
            : m
        ),
        updatedAt: now()
      };
    };

    try {
      // Token-budgeted history (recent context + opening exchange when
      // it fits) instead of the full transcript: keeps requests within
      // server limits and time-to-first-token bounded on long chats.
      const history = buildApiHistory(
        base.messages.filter(m => m.id !== assistantMessage.id)
      );

      const response = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messages: history,
          model: modelRef.current
        }),
        signal: controller.signal
      });

      // The server resolves the selected category to an actual NVIDIA
      // model ID from its own allowlist and reports it here; the client
      // never supplies a model ID. Read this before the ok check so
      // failed responses are attributed to the attempted model as well.
      const headerModelId =
        response.headers.get("x-shankargpt-model-id")?.trim() || undefined;
      const headerModelName =
        response.headers.get("x-shankargpt-model-name")?.trim() || undefined;
      const headerRequestedMode =
        response.headers.get("x-shankargpt-requested-mode")?.trim() || undefined;
      const headerCategory =
        response.headers.get("x-shankargpt-category")?.trim() || undefined;
      const headerAutoRouted =
        response.headers.get("x-shankargpt-auto-routed")?.trim();
      const headerFallbackUsed =
        response.headers.get("x-shankargpt-fallback-used")?.trim();
      const headerFallbackFrom =
        response.headers.get("x-shankargpt-fallback-from-model-id")?.trim() ||
        undefined;
      if (
        headerRequestedMode === "auto" ||
        headerRequestedMode === "reasoning" ||
        headerRequestedMode === "coding" ||
        headerRequestedMode === "general" ||
        headerRequestedMode === "fast"
      ) {
        responseRequestedMode = headerRequestedMode;
      }
      if (
        headerCategory === "reasoning" ||
        headerCategory === "coding" ||
        headerCategory === "general" ||
        headerCategory === "fast"
      ) {
        responseCategory = headerCategory;
      }
      if (headerAutoRouted === "true" || headerAutoRouted === "false") {
        responseAutoRouted = headerAutoRouted === "true";
      }
      if (headerFallbackUsed === "true") {
        responseFallbackUsed = true;
        responseFallbackFromModelId = headerFallbackFrom;
      }

      if (
        headerModelId ||
        headerModelName ||
        responseRequestedMode ||
        responseCategory ||
        responseFallbackUsed
      ) {
        responseModelId = headerModelId ?? responseModelId;
        responseModelName = headerModelName ?? responseModelName;
        applyModelInfo();
      }

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        if (typeof data.modelId === "string" && data.modelId.trim()) {
          responseModelId = data.modelId.trim();
          if (typeof data.modelName === "string" && data.modelName.trim()) {
            responseModelName = data.modelName.trim();
          }
        }
        throw new Error(
          data.error || `Request failed (${response.status})`
        );
      }

      if (!response.body) {
        throw new Error("The response stream was unavailable.");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();

      let buffer = "";

      // Streaming renders are throttled: applying every token delta to
      // React state re-renders the whole app (and re-parses all
      // Markdown) per chunk. Flushing at most every 80-200ms keeps output
      // feeling live while cutting that work by an order of magnitude;
      // the accumulated answer is always flushed on completion.
      let lastFlushAt = 0;
      const flushAnswer = () => {
        if (!isCurrentRequest(conversationId, seq, controller)) return;

        lastFlushAt = Date.now();
        if (answer && firstVisibleMs === undefined) {
          firstVisibleMs = Math.round(performance.now() - sendStartedAt);
        }

        const updatedAt = now();
        setConversations(prev => {
          const index = prev.findIndex(c => c.id === conversationId);
          if (index === -1) return prev;

          const updated = {
            ...prev[index],
            messages: prev[index].messages.map(m =>
              m.id === assistantMessage.id
                ? { ...m, content: answer }
                : m
            ),
            updatedAt
          };

          // Re-insert at the position the shared ordering rule dictates
          // (pinned first, then newest) without re-sorting the whole list
          // on every streamed flush. Ordering is identical to the previous
          // .sort(compareConversations), but historical rows keep their
          // object identity and only the streaming row re-renders.
          const rest = prev.filter((_, i) => i !== index);
          let insertAt = rest.length;
          for (let i = 0; i < rest.length; i++) {
            if (compareConversations(updated, rest[i]) < 0) {
              insertAt = i;
              break;
            }
          }
          return [
            ...rest.slice(0, insertAt),
            updated,
            ...rest.slice(insertAt)
          ];
        });
      };

      const processLine = (line: string) => {
        if (!line.startsWith("data:")) return;

        const payload = line.slice(5).trim();

        if (!payload || payload === "[DONE]") return;

        try {
          const event = JSON.parse(payload);

          // Upstream chunks report the model that actually served them
          // (distinct from the backend-resolved model above). Record it
          // separately; the UI never relabels one as the other.
          const reportedModel =
            typeof event.model === "string" ? event.model.trim() : "";
          if (reportedModel && reportedModel !== responseReportedModelId) {
            responseReportedModelId = reportedModel;
            applyModelInfo();
          }

          const delta = event.choices?.[0]?.delta?.content;

          if (typeof delta === "string" && delta.length > 0) {
            // A superseded request (stopped, deleted, or replaced by a
            // newer send in this conversation) must never write into
            // state again, even if a chunk slips through before the
            // abort takes effect.
            if (!isCurrentRequest(conversationId, seq, controller)) return;

            answer += delta;
            // Longer answers cost more per Markdown re-parse, so back
            // the flush rate off as the answer grows (still visually
            // live, and the final flush is unconditional).
            const flushIntervalMs = answer.length > 8_000 ? 200 : 80;
            if (Date.now() - lastFlushAt >= flushIntervalMs) {
              flushAnswer();
            }
          }
        } catch {
          // Ignore invalid or non-JSON SSE frames.
        }
      };

      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";

        for (const line of lines) {
          processLine(line);
        }
      }

      // Process any remaining data in the final chunk.
      buffer += decoder.decode();

      if (buffer.trim()) {
        processLine(buffer);
      }

      flushAnswer();

      // Persist only if this is still the current request for this
      // conversation; a stale request finishing late must not overwrite
      // a newer conversation state or IndexedDB entry.
      if (isCurrentRequest(conversationId, seq, controller)) {
        await persist(
          snapshot(answer || "The model returned an empty response.")
        );
      }

    } catch (error) {
      // Stopped by the user if our own signal fired - check the signal
      // as well as the error name (stream-read aborts are not named
      // consistently across browsers).
      if (
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        // Persist the partial answer unless this request has meanwhile
        // been superseded (newer send, deletion, import, clear-all), in
        // which case writing anything would clobber the newer state.
        if (isCurrentRequest(conversationId, seq, controller)) {
          await persist(snapshot(answer || "Generation stopped."));
        }

      } else {
        const message =
          error instanceof Error
            ? error.message
            : "Something went wrong.";

        if (isCurrentRequest(conversationId, seq, controller)) {
          // Preserve any partial answer produced before the failure
          // (e.g. an upstream disconnect mid-stream) instead of
          // replacing it wholesale with the error text.
          await persist(
            snapshot(
              answer
                ? `${answer}\n\n---\nGeneration interrupted: ${message}`
                : message,
              "error"
            )
          );
        }
      }

    } finally {
      // Only clear the bookkeeping if this request is still the
      // registered one for its conversation. A stale request finishing
      // late must not mark a newer request as finished or detach its
      // controller. Clearing is also scoped to this conversation, so a
      // background request finishing cannot affect the conversation
      // currently on screen.
      if (controllersRef.current.get(conversationId) === controller) {
        controllersRef.current.delete(conversationId);
        if (requestSeqRef.current.get(conversationId) === seq) {
          requestSeqRef.current.delete(conversationId);
        }
        setStreaming(conversationId, false);

        // Client-side timing summary (durations/counts only, never
        // message content). Authoritative timing is logged server-side.
        console.debug(
          "[shankargpt timing]",
          JSON.stringify({
            selectedMode: modelRef.current,
            resolvedModelId: responseModelId,
            reportedModelId: responseReportedModelId,
            requestedMode: responseRequestedMode,
            category: responseCategory,
            autoRouted: responseAutoRouted,
            fallbackUsed: responseFallbackUsed,
            firstVisibleMs,
            totalMs: Math.round(performance.now() - sendStartedAt),
            outputChars: answer.length
          })
        );
      }
    }
  };

  // Send a new user message (composer, Enter key, suggestion cards).
  const send = async (text = input) => {
    const content = text.trim();

    if (!content) return;

    // Block only re-sending in the same conversation while it is still
    // generating. A new conversation (activeId === null) or a different
    // idle conversation is never blocked by another conversation's
    // in-flight request. Guard on the ref so this holds even before
    // React has re-rendered the previous send.
    if (activeId && streamingRef.current.has(activeId)) return;

    setNotice("");

    const userMessage: Message = {
      id: uid(),
      role: "user",
      content,
      createdAt: now()
    };

    const assistantMessage: Message = {
      id: uid(),
      role: "assistant",
      content: "",
      createdAt: now(),
      status: "streaming"
    };

    const base: Conversation = active
      ? {
          ...active,
          messages: [
            ...active.messages,
            userMessage,
            assistantMessage
          ],
          updatedAt: now()
        }
      : {
          id: uid(),
          title:
            content.slice(0, 48) +
            (content.length > 48 ? "…" : ""),
          messages: [userMessage, assistantMessage],
          createdAt: now(),
          updatedAt: now()
        };

    await startGeneration(base, assistantMessage);
  };

  // Regenerate (or retry after an error): drop the old assistant
  // message and re-ask its user turn with the currently selected mode.
  // Stable callback reading refs so memoized message rows keep their
  // referential props during streaming.
  const regenerate = useCallback(
    async (assistantId: string) => {
      const conversationId = activeIdRef.current;
      if (!conversationId || streamingRef.current.has(conversationId)) return;
      const conv = conversationsRef.current.find(c => c.id === conversationId);
      if (!conv) return;
      const idx = conv.messages.findIndex(m => m.id === assistantId);
      if (idx < 1 || conv.messages[idx].role !== "assistant") return;
      if (conv.messages[idx - 1].role !== "user") return;

      setNotice("");
      const assistantMessage: Message = {
        id: uid(),
        role: "assistant",
        content: "",
        createdAt: now(),
        status: "streaming"
      };
      await startGeneration(
        {
          ...conv,
          messages: [...conv.messages.slice(0, idx), assistantMessage],
          updatedAt: now()
        },
        assistantMessage
      );
    },
    // startGeneration is recreated per render but only reads refs,
    // setters, and modelRef.current, so capturing the first instance
    // is safe and keeps memoized rows stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  // Edit a user message and resend: everything from that message onward
  // (including its old answer) is replaced by the edited exchange.
  const editAndResend = useCallback(
    async (userId: string, currentContent: string) => {
      const conversationId = activeIdRef.current;
      if (!conversationId || streamingRef.current.has(conversationId)) return;
      const conv = conversationsRef.current.find(c => c.id === conversationId);
      if (!conv) return;
      const idx = conv.messages.findIndex(m => m.id === userId);
      if (idx < 0 || conv.messages[idx].role !== "user") return;

      const edited = window.prompt("Edit message", currentContent);
      if (edited === null) return;
      const content = edited.trim();
      if (!content || content === currentContent.trim()) return;

      setNotice("");
      const userMessage: Message = {
        id: uid(),
        role: "user",
        content,
        createdAt: now()
      };
      const assistantMessage: Message = {
        id: uid(),
        role: "assistant",
        content: "",
        createdAt: now(),
        status: "streaming"
      };
      await startGeneration(
        {
          ...conv,
          messages: [
            ...conv.messages.slice(0, idx),
            userMessage,
            assistantMessage
          ],
          updatedAt: now()
        },
        assistantMessage
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const remove = async (id: string): Promise<boolean> => {
    // Cancel any in-flight generation for this conversation and
    // invalidate its callbacks; otherwise the finishing stream would
    // persist it back to IndexedDB after deletion. Unrelated
    // conversations' streams are untouched.
    invalidateRequest(id);

    try {
      await deleteConversation(id);
    } catch {
      setNotice(
        "That conversation could not be deleted from local storage."
      );
      return false;
    }

    setConversations(p => p.filter(c => c.id !== id));

    if (activeId === id) {
      setActiveId(null);
    }
    return true;
  };

  const cancelDelete = () => {
    const target = confirmDeleteRef.current;
    setConfirmDelete(null);
    if (target && target !== "all") {
      requestAnimationFrame(() =>
        menuTriggerRefs.current.get(target.id)?.focus()
      );
    }
  };

  const confirmDeletion = async () => {
    if (!confirmDeleteRef.current) return;

    if (confirmDeleteRef.current === "all") {
      invalidateAllRequests();
      try {
        // Single transaction across both stores (see storage.ts).
        await clearDatabase();
      } catch {
        setNotice("Local data could not be cleared.");
        return;
      }
      await refresh();
      setActiveId(null);
      setSettingsOpen(false);
      setConfirmDelete(null);
      showToast("All local data deleted");
      return;
    }

    const id = confirmDeleteRef.current.id;
    if (await remove(id)) {
      setConfirmDelete(null);
      setOpenMenuId(prev => (prev === id ? null : prev));
      showToast("Conversation deleted");
    }
  };

  // Keep Tab focus inside the confirmation dialog.
  const trapConfirmFocus = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key !== "Tab") return;
    const focusable = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>("button")
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  // Arrow-key navigation inside the conversation actions menu.
  const menuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>("[data-menu-item]")
    );
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    e.preventDefault();
    const next =
      e.key === "ArrowDown"
        ? items[(idx + 1) % items.length]
        : items[(idx - 1 + items.length) % items.length];
    next?.focus();
  };

  // Rename/pin merge onto the LATEST rendered conversation rather than
  // the (possibly stale) row snapshot, so they cannot clobber messages
  // streamed in since the menu was opened.
  const latestConversation = (c: Conversation) =>
    conversationsRef.current.find(x => x.id === c.id) ?? c;

  const commitRename = async (c: Conversation) => {
    const title = renameDraft.trim().slice(0, 80);
    setRenamingId(null);
    if (title && title !== c.title) {
      await persist({
        ...latestConversation(c),
        title,
        updatedAt: now()
      });
    }
  };

  const togglePin = async (c: Conversation) => {
    const latest = latestConversation(c);
    await persist({
      ...latest,
      pinned: !latest.pinned,
      updatedAt: now()
    });
  };

  // Stable callbacks so memoized message rows do not re-render when
  // unrelated state (input, streaming flushes) changes.
  const copy = useCallback(async (id: string, content: string) => {
    if (!(await copyTextToClipboard(content))) {
      setNotice("Copy failed. Your browser blocked clipboard access.");
      return;
    }

    setCopied(id);
    setTimeout(() => setCopied(null), 1400);
  }, []);

  const toggleModelInfo = useCallback((id: string) => {
    setExpandedModel(prev => (prev === id ? null : id));
  }, []);

  const exportData = () => {
    const blob = new Blob(
      [
        JSON.stringify(
          {
            version: 1,
            exportedAt: new Date().toISOString(),
            conversations,
            folders
          },
          null,
          2
        )
      ],
      { type: "application/json" }
    );

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");

    a.href = url;
    a.download = "shankargpt-export.json";
    a.click();

    URL.revokeObjectURL(url);
  };

  const importData = async (file?: File) => {
    if (!file) return;

    // Invalidate in-flight requests FIRST, before any async work: a
    // stream finishing while the file is being read/parsed must not be
    // able to persist over (or be overwritten by) the imported data.
    // Their completion callbacks become no-ops from this point.
    invalidateAllRequests();

    try {
      const data = JSON.parse(await file.text());

      // Validates the ENTIRE payload and atomically REPLACES all local
      // data in one IndexedDB transaction (lib/storage.ts). An invalid
      // file throws before any write, so existing data is untouched -
      // no partial imports, no silent merging of stale conversations.
      await replaceDatabase(data);

      await refresh();
      setNotice("Import completed. Previous local data was replaced.");

    } catch {
      setNotice("That file is not a valid ShankarGPT version 1 export. Nothing was imported.");
    }
  };

  return (
    <main className="app-shell">

      <aside
        className={`sidebar ${
          sidebarOpen ? "expanded" : "collapsed"
        } ${mobileMenu ? "mobile-visible" : ""}`}
      >
        <div className="brand-row">
          <div className="brand-mark">
            <span>S</span>
          </div>

          {sidebarOpen && (
            <div className="brand-copy">
              <strong>Shankar<span>GPT</span></strong>
              <small>THINK BEYOND ANSWERS</small>
            </div>
          )}

          <button
            className="icon-button sidebar-toggle"
            aria-label="Collapse sidebar"
            onClick={() => setSidebarOpen(!sidebarOpen)}
          >
            <ChevronLeft size={17} />
          </button>
        </div>

        <button className="new-chat" onClick={newChat}>
          <Plus size={17} />
          {sidebarOpen && <span>New conversation</span>}
          <kbd>⌘ K</kbd>
        </button>

        {sidebarOpen && (
          <div className="sidebar-search">
            <Search size={15} />
            <input
              ref={searchRef}
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search conversations"
            />
            <span>/</span>
          </div>
        )}

        {sidebarOpen && (
          <div className="sidebar-scroll">
            <div className="section-label">WORKSPACE</div>

            <button
              className="nav-item"
              onClick={() => setShowFolderInput(v => !v)}
            >
              <FolderPlus size={16} />
              Folders
              <Plus size={14} className="nav-trailing" />
            </button>

            {showFolderInput && (
              <form
                className="folder-form"
                onSubmit={e => {
                  e.preventDefault();
                  startFolder();
                }}
              >
                <input
                  autoFocus
                  value={folderName}
                  onChange={e => setFolderName(e.target.value)}
                  placeholder="Folder name"
                />
                <button type="submit">
                  <Check size={14} />
                </button>
              </form>
            )}

            {folders.map(f => (
              <div className="folder-line" key={f.id}>
                <span>▱</span>
                {f.name}
                <button
                  onClick={async () => {
                    await deleteFolder(f.id);
                    // Update locally instead of refresh(): reloading
                    // from IndexedDB would drop in-memory conversations
                    // that are still streaming (not yet persisted).
                    setFolders(p => p.filter(x => x.id !== f.id));
                    setConversations(p =>
                      p.map(c =>
                        c.folderId === f.id
                          ? { ...c, folderId: null }
                          : c
                      )
                    );
                  }}
                  aria-label="Delete folder"
                >
                  <X size={13} />
                </button>
              </div>
            ))}

            <div className="section-label recent-label">RECENT</div>

            {visible.length === 0 ? (
              <p className="empty-side">
                {query
                  ? "No matching conversations"
                  : "Your conversations will appear here."}
              </p>
            ) : (
              visible.map(c => (
                <div
                  className={`conversation-link ${
                    activeId === c.id ? "selected" : ""
                  }`}
                  key={c.id}
                  data-conv-menu={c.id}
                >
                  {renamingId === c.id ? (
                    <form
                      className="rename-form"
                      onSubmit={e => {
                        e.preventDefault();
                        void commitRename(c);
                      }}
                    >
                      <input
                        value={renameDraft}
                        autoFocus
                        onChange={e => setRenameDraft(e.target.value)}
                        onFocus={e => e.target.select()}
                        onBlur={() => {
                          if (!renameCancelRef.current) {
                            void commitRename(c);
                          }
                          renameCancelRef.current = false;
                        }}
                        onKeyDown={e => {
                          if (e.key === "Escape") {
                            renameCancelRef.current = true;
                            setRenamingId(null);
                          }
                        }}
                        aria-label="Conversation title"
                      />
                    </form>
                  ) : (
                    <>
                      <button
                        className="conversation-open"
                        onClick={() => {
                          setActiveId(c.id);
                          setMobileMenu(false);
                        }}
                      >
                        <MessageSquarePlus size={15} />
                        <span>{c.title}</span>
                      </button>

                      <button
                        className="more-button"
                        ref={el => {
                          if (el) menuTriggerRefs.current.set(c.id, el);
                          else menuTriggerRefs.current.delete(c.id);
                        }}
                        aria-haspopup="menu"
                        aria-expanded={openMenuId === c.id}
                        aria-label={`Conversation actions for ${c.title}`}
                        onClick={() =>
                          setOpenMenuId(prev => (prev === c.id ? null : c.id))
                        }
                      >
                        <MoreHorizontal size={16} />
                      </button>

                      {openMenuId === c.id && (
                        <div
                          className="conv-menu"
                          role="menu"
                          aria-label={`Actions for ${c.title}`}
                          onKeyDown={menuKeyDown}
                        >
                          <button
                            type="button"
                            role="menuitem"
                            className="conv-menu-item"
                            data-menu-item
                            autoFocus
                            onClick={() => {
                              setOpenMenuId(null);
                              setRenameDraft(c.title);
                              setRenamingId(c.id);
                            }}
                          >
                            <Pencil size={14} /> Rename
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="conv-menu-item"
                            data-menu-item
                            onClick={() => {
                              setOpenMenuId(null);
                              void togglePin(c);
                            }}
                          >
                            {c.pinned ? (
                              <PinOff size={14} />
                            ) : (
                              <Pin size={14} />
                            )}
                            {c.pinned ? "Unpin" : "Pin"}
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="conv-menu-item danger"
                            data-menu-item
                            onClick={() => {
                              setOpenMenuId(null);
                              setConfirmDelete(c);
                            }}
                          >
                            <Trash2 size={14} /> Delete
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              ))
            )}
          </div>
        )}

        <div className="sidebar-bottom">
          <button
            className="nav-item"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings2 size={17} />
            {sidebarOpen && "Settings"}
          </button>

          <div className="local-note">
            {sidebarOpen && (
              <>
                <span className="local-dot" />
                Stored on this device
              </>
            )}
          </div>
        </div>
      </aside>

      <section className="main-panel">

        <header className="topbar">
          <div className="top-left">
            <button
              className="icon-button mobile-menu-button"
              onClick={() => setMobileMenu(v => !v)}
            >
              <Menu size={19} />
            </button>

            <span className="crumb">Workspace</span>
            <span className="crumb-slash">/</span>
            <span className="crumb-current">
              {active ? active.title : "New conversation"}
            </span>

            {active && (
              <span className="topbar-core" aria-hidden="true">
                <PlasmaCore state={coreState} variant="mini" theme={theme} />
              </span>
            )}
          </div>

          <div className="top-right">
            <div className="model-pill">
              <span className="model-dot" />

              <select
                value={model}
                onChange={e => {
                  const nextModel = e.target.value;
                  if (!isChatMode(nextModel)) return;
                  setModel(nextModel);
                  modelRef.current = nextModel;
                  localStorage.setItem("koppugpt-model", nextModel);
                }}
                aria-label="Choose ShankarGPT model"
              >
                {MODEL_OPTIONS.map(option => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>

              <ChevronDown size={13} />
            </div>

            <button
              className="icon-button"
              onClick={() =>
                setTheme(t => t === "dark" ? "light" : "dark")
              }
              aria-label="Toggle theme"
            >
              {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
            </button>
          </div>
        </header>

        <div
          ref={chatScrollRef}
          className={`chat-scroll ${
            active ? "has-chat" : "welcome"
          }`}
          onScroll={e => {
            const el = e.currentTarget;
            stickToBottomRef.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 150;
          }}
        >
          {!active ? (
            <div className="welcome-wrap welcome-v2">
              <div className="welcome-kicker hero-in">
                <span className="welcome-live-dot" aria-hidden="true" />
                <span suppressHydrationWarning>
                  {greeting} <span aria-hidden="true">·</span> YOUR SPACE TO THINK
                </span>
              </div>

              <div
                className="welcome-orbit hero-in"
                style={{ animationDelay: "80ms" }}
                aria-hidden="true"
              >
                <PlasmaCore state={coreState} variant="hero" theme={theme} />
              </div>

              <div
                className="welcome-heading hero-in"
                style={{ animationDelay: "160ms" }}
              >
                <h1>
                  What will you
                  <br />
                  figure out <em>today?</em>
                </h1>
                <p className="welcome-sub">
                  Learn something difficult. Build something useful. Turn a
                  half-formed thought into your next big idea.
                </p>
              </div>

              <section
                className="starter-section hero-in"
                style={{ animationDelay: "260ms" }}
                aria-label="Suggested ways to get started"
              >
                <div className="starter-section-head">
                  <span>EXPLORE YOUR POSSIBILITIES</span>
                  <span>Choose a starting point</span>
                </div>

                <div className="starter-grid">
                  {[
                    {
                      label: "01 / LEARN",
                      title: "Understand anything",
                      description: "Make complex topics feel simple.",
                      prompt:
                        "Teach me a difficult concept in simple language, using examples and a short quiz to test my understanding.",
                      Icon: BookOpen,
                    },
                    {
                      label: "02 / BUILD",
                      title: "Bring an idea to life",
                      description: "Turn an idea into a real project.",
                      prompt:
                        "Help me build a practical project from scratch. Start with an achievable plan, required tools, and step-by-step instructions.",
                      Icon: Hammer,
                    },
                    {
                      label: "03 / THINK",
                      title: "Solve a challenge",
                      description: "Break down problems and explore solutions.",
                      prompt:
                        "Help me solve a challenging problem. Break it into smaller parts, compare possible approaches, and explain the solution.",
                      Icon: Compass,
                    },
                    {
                      label: "04 / CREATE",
                      title: "Create something original",
                      description: "Explore ideas, writing and possibilities.",
                      prompt:
                        "Help me create something original. Suggest three distinctive ideas and help me develop the strongest one.",
                      Icon: Sparkles,
                    },
                  ].map(({ label, title, description, prompt, Icon }) => (
                    <button
                      type="button"
                      className="starter-card"
                      key={label}
                      aria-label={`Start: ${title}`}
                      onClick={() => send(prompt)}
                    >
                      <span className="starter-card-icon" aria-hidden="true">
                        <Icon size={19} strokeWidth={1.7} />
                      </span>

                      <span className="starter-card-copy">
                        <small>{label}</small>
                        <strong>{title}</strong>
                        <span>{description}</span>
                      </span>

                      <span className="starter-card-arrow" aria-hidden="true">
                        <ArrowUp size={16} />
                      </span>
                    </button>
                  ))}
                </div>
              </section>

              <div
                className="welcome-trust hero-in"
                style={{ animationDelay: "360ms" }}
              >
                <span>
                  <Zap size={13} /> NVIDIA-powered responses
                </span>
                <i aria-hidden="true" />
                <span>
                  <span className="trust-device-dot" aria-hidden="true" />
                  Conversation history saved on this device
                </span>
              </div>
            </div>
          ) : (
            <div className="message-list">
              {active.messages.map(m => (
<MessageArticle
                  key={m.id}
                  m={m}
                  isCopied={copied === m.id}
                  isModelExpanded={expandedModel === m.id}
                  onCopy={copy}
                  onToggleModel={toggleModelInfo}
                  onEditUser={editAndResend}
                  onRegenerate={regenerate}
                />
              ))}

              <div ref={bottomRef} />
            </div>
          )}
        </div>

        <div className="composer-zone">
          {notice && (
            <div className="notice">
              <span>{notice}</span>
              <button onClick={() => setNotice("")}>
                <X size={14} />
              </button>
            </div>
          )}

          <div className="composer">
            <textarea
              ref={textareaRef}
              value={input}
              onFocus={() => setInputFocused(true)}
              onBlur={() => setInputFocused(false)}
              onChange={e => {
                setInput(e.target.value);
                e.target.style.height = "auto";
                e.target.style.height =
                  Math.min(e.target.scrollHeight, 180) + "px";
              }}
              onKeyDown={e => {
                // Never send mid-IME-composition (Enter there confirms
                // a candidate, it must not submit the message).
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              placeholder="Ask ShankarGPT anything…"
              rows={1}
            />

            <div className="composer-bottom">
              <div className="composer-hint">
                <span>↵</span> to send
                <span>⇧ ↵</span> for new line
              </div>

              <div className="composer-controls">
                <span className="composer-model">
                  {MODEL_OPTIONS.find(option => option.value === model)?.label}
                </span>

                {busy ? (
                  <button
                    className="send-button stop-button"
                    onClick={stop}
                    aria-label="Stop generation"
                  >
                    <Square size={14} fill="currentColor" />
                  </button>
                ) : (
                  <button
                    className="send-button"
                    disabled={!input.trim()}
                    onClick={() => send()}
                    aria-label="Send message"
                  >
                    <ArrowUp size={18} />
                  </button>
                )}
              </div>
            </div>
          </div>

          <p className="disclaimer">
            ShankarGPT can make mistakes. Verify important information.
          </p>
        </div>
      </section>

      {settingsOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={e => {
            if (e.target === e.currentTarget) {
              setSettingsOpen(false);
            }
          }}
        >
          <section
            className="settings-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Settings"
          >
            <div className="settings-head">
              <div>
                <span className="section-label">PREFERENCES</span>
                <h2>Settings</h2>
              </div>

              <button
                className="icon-button"
                onClick={() => setSettingsOpen(false)}
              >
                <X size={18} />
              </button>
            </div>

            <div className="settings-section">
              <h3>Appearance</h3>

              <div className="setting-row">
                <div>
                  <strong>Theme</strong>
                  <small>Choose your workspace appearance.</small>
                </div>

                <button
                  className="setting-action"
                  onClick={() =>
                    setTheme(t => t === "dark" ? "light" : "dark")
                  }
                >
                  {theme === "dark" ? "Dark" : "Light"}
                </button>
              </div>
            </div>

            <div className="settings-section">
              <h3>AI provider</h3>

              <div className="setting-row">
                <div>
                  <strong>
                    {MODEL_OPTIONS.find(option => option.value === model)?.label}
                  </strong>
                  <small>
                    {apiConfigured === null
                      ? "Checking configuration…"
                      : apiConfigured
                        ? "API key detected on server"
                        : "API key not configured"}
                  </small>
                </div>

                <span
                  className={`status-pill ${
                    apiConfigured ? "ready" : "not-ready"
                  }`}
                >
                  {apiConfigured ? "Connected" : "Setup needed"}
                </span>
              </div>

              <p className="settings-help">
                Add NVIDIA_API_KEY to your local .env.local file.
                The key stays on the server and is never stored in your browser.
              </p>
            </div>

            <div className="settings-section">
              <h3>Your data</h3>

              <div className="setting-row">
                <div>
                  <strong>Export conversations</strong>
                  <small>Download a versioned JSON backup.</small>
                </div>

                <button
                  className="setting-action"
                  onClick={exportData}
                >
                  Export
                </button>
              </div>

              <div className="setting-row">
                <div>
                  <strong>Import conversations</strong>
                  <small>Restore a ShankarGPT JSON backup.</small>
                </div>

                <label className="setting-action file-label">
                  Import
                  <input
                    type="file"
                    accept="application/json"
                    onChange={e => importData(e.target.files?.[0])}
                  />
                </label>
              </div>

              <p className="settings-help">
                Conversations are stored in this browser using IndexedDB.
                Clearing browser data can permanently remove them.
                Local browser storage is not encryption.
              </p>
            </div>

            <div className="settings-section danger-section">
              <h3>Danger zone</h3>

              <button
                className="danger-button"
                onClick={() => setConfirmDelete("all")}
              >
                <Trash2 size={14} />
                Clear all local data
              </button>
            </div>

            <div className="settings-footer">
              ShankarGPT · Version 1.0.0 · Think beyond answers.
            </div>
          </section>
        </div>
      )}

      {confirmDelete && (
        <div
          className="modal-backdrop confirm-backdrop"
          onMouseDown={e => {
            if (e.target === e.currentTarget) cancelDelete();
          }}
        >
          <section
            className="confirm-modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-delete-title"
            aria-describedby="confirm-delete-desc"
            onKeyDown={trapConfirmFocus}
          >
            <div className="confirm-icon" aria-hidden="true">
              <Trash2 size={19} />
            </div>
            <h2 id="confirm-delete-title">
              {confirmDelete === "all"
                ? "Delete all local data?"
                : "Delete conversation?"}
            </h2>
            <p id="confirm-delete-desc">
              {confirmDelete === "all"
                ? "All local conversations and folders will be permanently deleted. This action cannot be undone."
                : "This conversation and all its messages will be permanently deleted. This action cannot be undone."}
            </p>
            <div className="confirm-actions">
              <button
                type="button"
                className="setting-action confirm-cancel"
                autoFocus
                onClick={cancelDelete}
              >
                Cancel
              </button>
              <button
                type="button"
                className="confirm-delete"
                onClick={() => void confirmDeletion()}
              >
                <Trash2 size={14} />
                {confirmDelete === "all"
                  ? "Delete all data"
                  : "Delete conversation"}
              </button>
            </div>
          </section>
        </div>
      )}

      {toast && (
        <div className="toast" role="status">
          <Check size={14} /> {toast}
        </div>
      )}
    </main>
  );
}
