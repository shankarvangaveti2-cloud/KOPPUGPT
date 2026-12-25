"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp, Check, ChevronDown, ChevronLeft, Copy,
  FolderPlus, Menu, MessageSquarePlus, MoreHorizontal,
  Plus, Search, Settings2, Square, Trash2, X, Zap
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Conversation, Message, Folder } from "@/types/chat";
import {
  deleteConversation, deleteFolder, getConversations,
  getFolders, saveConversation, saveFolder
} from "@/lib/storage";

const MODEL_OPTIONS = [
  { value: "reasoning", label: "Shankar Reasoning", description: "Deep thinking and complex problem-solving" },
  { value: "coding", label: "Shankar Coding", description: "Programming, debugging and algorithms" },
  { value: "general", label: "Shankar General", description: "Everyday conversations, learning and writing" },
  { value: "fast", label: "Shankar Fast", description: "Quick answers and low-latency tasks" },
] as const;

type ModelCategory = (typeof MODEL_OPTIONS)[number]["value"];

const isModelCategory = (value: string | null): value is ModelCategory =>
  MODEL_OPTIONS.some(option => option.value === value);

const uid = () => crypto.randomUUID();
const now = () => Date.now();

export default function Home() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [model, setModel] = useState<ModelCategory>("general");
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
  const [apiConfigured, setApiConfigured] = useState<boolean | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  // Message whose full model ID is currently revealed, if any.
  const [expandedModel, setExpandedModel] = useState<string | null>(null);
  const [folderName, setFolderName] = useState("");
  const [showFolderInput, setShowFolderInput] = useState(false);
  const [mobileMenu, setMobileMenu] = useState(false);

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
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const active = conversations.find(c => c.id === activeId) || null;

  const visible = useMemo(
    () =>
      conversations.filter(
        c =>
          !c.archived &&
          (
            c.title.toLowerCase().includes(query.toLowerCase()) ||
            c.messages.some(m =>
              m.content.toLowerCase().includes(query.toLowerCase())
            )
          )
      ),
    [conversations, query]
  );

  // Load conversations and folders.
  const refresh = useCallback(async () => {
    const [cs, fs] = await Promise.all([
      getConversations(),
      getFolders()
    ]);

    setConversations(cs);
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

    const savedTheme = localStorage.getItem("koppugpt-theme");
    if (savedTheme === "light") setTheme("light");

    const savedModel = localStorage.getItem("koppugpt-model");
    if (isModelCategory(savedModel)) setModel(savedModel);
  }, [refresh]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("koppugpt-theme", theme);
  }, [theme]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "end"
    });
  }, [active?.messages, busy]);

  // Save a conversation locally.
  const persist = async (next: Conversation) => {
    await saveConversation(next);

    setConversations(prev =>
      [next, ...prev.filter(c => c.id !== next.id)]
        .sort((a, b) => b.updatedAt - a.updatedAt)
    );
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
  // when it is deleted or all data is replaced. Bumping the sequence
  // turns the request's completion callbacks into no-ops, so it cannot
  // resurrect or overwrite the conversation afterwards.
  const invalidateRequest = (id: string) => {
    requestSeqRef.current.set(id, (requestSeqRef.current.get(id) ?? 0) + 1);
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

  // Send a message and process the streaming response.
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

    const conversationId = base.id;

    if (streamingRef.current.has(conversationId)) return;

    const seq = (requestSeqRef.current.get(conversationId) ?? 0) + 1;
    requestSeqRef.current.set(conversationId, seq);

    const controller = new AbortController();
    controllersRef.current.set(conversationId, controller);
    setStreaming(conversationId, true);

    setActiveId(conversationId);
    setInput("");

    // Update the interface immediately without waiting for IndexedDB.
    setConversations(prev =>
      [base, ...prev.filter(c => c.id !== base.id)]
    );

    // Partial answer accumulated by this request only. Declared outside
    // the try block so the stopped/error paths below can use it.
    let answer = "";

    // Model attribution for THIS response, filled in from the server's
    // resolved-model response headers (and the upstream stream's own
    // reported model, when present) as the request progresses. It is
    // never derived from the currently selected mode in the UI, so it
    // stays attached to the correct response even if the user switches
    // mode or conversation while generating.
    let responseModelId: string | undefined;
    let responseModelName: string | undefined;
    // Set when the upstream reports a different model than the resolved
    // one: the resolved display name must then stay cleared even if the
    // final snapshot is built before that clearing has rendered.
    let responseModelNameCleared = false;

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
                        modelName: responseModelName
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

      return {
        ...(latest ?? base),
        messages: base.messages.map(m =>
          m.id === assistantMessage.id
            ? {
                ...m,
                content: assistantContent,
                status,
                modelId: responseModelId ?? latestAssistant?.modelId,
                modelName: responseModelNameCleared
                  ? undefined
                  : responseModelName ?? latestAssistant?.modelName
              }
            : m
        ),
        updatedAt: now()
      };
    };

    try {
      const history = base.messages
        .filter(m => m.id !== assistantMessage.id)
        .map(m => ({
          role: m.role,
          content: m.content
        }));

      const response = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messages: history,
          model
        }),
        signal: controller.signal
      });

      // The server resolves the selected category to an actual NVIDIA
      // model ID from its own allowlist and reports it here; the client
      // never supplies a model ID. Read this before the ok check so
      // failed responses are attributed to the attempted model as well.
      const headerModelId =
        response.headers.get("x-koppugpt-model-id")?.trim() || undefined;
      const headerModelName =
        response.headers.get("x-koppugpt-model-name")?.trim() || undefined;

      if (headerModelId || headerModelName) {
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

      const processLine = (line: string) => {
        if (!line.startsWith("data:")) return;

        const payload = line.slice(5).trim();

        if (!payload || payload === "[DONE]") return;

        try {
          const event = JSON.parse(payload);

          // Upstream chunks also report the model that actually served
          // them. If it differs from the server-resolved model above,
          // trust the reported ID and drop the resolved display name so
          // a name can never be paired with the wrong model ID.
          const reportedModel =
            typeof event.model === "string" ? event.model.trim() : "";
          if (reportedModel && reportedModel !== responseModelId) {
            responseModelId = reportedModel;
            responseModelName = undefined;
            responseModelNameCleared = true;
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

            // Update only this conversation's assistant message, based on
            // the latest state rather than the snapshot captured when
            // this request started. If the user has meanwhile switched
            // conversation, this still lands in its own conversation.
            const updatedAt = now();
            setConversations(prev =>
              prev
                .map(c =>
                  c.id === conversationId
                    ? {
                        ...c,
                        messages: c.messages.map(m =>
                          m.id === assistantMessage.id
                            ? { ...m, content: answer }
                            : m
                        ),
                        updatedAt
                      }
                    : c
                )
                .sort((a, b) => b.updatedAt - a.updatedAt)
            );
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

      // Persist only if this is still the current request for this
      // conversation; a stale request finishing late must not overwrite
      // a newer conversation state or IndexedDB entry.
      if (isCurrentRequest(conversationId, seq, controller)) {
        await persist(
          snapshot(answer || "The model returned an empty response.")
        );
      }

    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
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
          await persist(snapshot(message, "error"));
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
        setStreaming(conversationId, false);
      }
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm("Permanently delete this conversation?")) return;

    // Cancel any in-flight generation for this conversation and
    // invalidate its callbacks; otherwise the finishing stream would
    // persist it back to IndexedDB after deletion.
    invalidateRequest(id);

    await deleteConversation(id);

    setConversations(p => p.filter(c => c.id !== id));

    if (activeId === id) {
      setActiveId(null);
    }
  };

  const rename = async (c: Conversation) => {
    const title = window.prompt("Conversation title", c.title);

    if (title?.trim()) {
      await persist({
        ...c,
        title: title.trim().slice(0, 80),
        updatedAt: now()
      });
    }
  };

  const togglePin = async (c: Conversation) => {
    await persist({
      ...c,
      pinned: !c.pinned,
      updatedAt: now()
    });
  };

  const copy = async (id: string, content: string) => {
    await navigator.clipboard.writeText(content);
    setCopied(id);
    setTimeout(() => setCopied(null), 1400);
  };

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
    a.download = "koppugpt-export.json";
    a.click();

    URL.revokeObjectURL(url);
  };

  const importData = async (file?: File) => {
    if (!file) return;

    try {
      const data = JSON.parse(await file.text());

      if (
        data.version !== 1 ||
        !Array.isArray(data.conversations) ||
        !Array.isArray(data.folders)
      ) {
        throw new Error();
      }

      for (const c of data.conversations) {
        await saveConversation(c);
      }

      for (const f of data.folders) {
        await saveFolder(f);
      }

      // Imported data replaces local state; in-flight requests belong to
      // the pre-import state and must not overwrite the imported data
      // when they eventually finish.
      invalidateAllRequests();

      await refresh();
      setNotice("Import completed.");

    } catch {
      setNotice("That file is not a valid KOPPUGPT version 1 export.");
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
            <span>K</span>
          </div>

          {sidebarOpen && (
            <div className="brand-copy">
              <strong>KOPPU<span>GPT</span></strong>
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
                    await refresh();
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
                >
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
                    aria-label="Conversation actions"
                    onClick={() => {
                      const action = window.prompt(
                        "Type: rename, pin, delete"
                      );

                      if (action === "rename") rename(c);
                      if (action === "pin") togglePin(c);
                      if (action === "delete") remove(c.id);
                    }}
                  >
                    <MoreHorizontal size={16} />
                  </button>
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
          </div>

          <div className="top-right">
            <div className="model-pill">
              <span className="model-dot" />

              <select
                value={model}
                onChange={e => {
                  const nextModel = e.target.value;
                  if (!isModelCategory(nextModel)) return;
                  setModel(nextModel);
                  localStorage.setItem("koppugpt-model", nextModel);
                }}
                aria-label="Choose KOPPUGPT model"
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
              <span className="theme-symbol">
                {theme === "dark" ? "☼" : "◐"}
              </span>
            </button>
          </div>
        </header>

        <div
          className={`chat-scroll ${
            active ? "has-chat" : "welcome"
          }`}
        >
          {!active ? (
            <div className="welcome-wrap">

              <div className="eyebrow">
                <span className="eyebrow-line" />
                A CLEARER WAY TO THINK
                <span className="eyebrow-line" />
              </div>

              <div className="welcome-symbol">
                <div className="symbol-core">K</div>
                <span className="orbit orbit-one" />
                <span className="orbit orbit-two" />
              </div>

              <h1>
                What can we <em>explore</em>
                <br />
                today?
              </h1>

              <p className="welcome-sub">
                Your ideas, questions and challenges start here.
              </p>

              <div className="suggestion-grid">
                {[
                  ["Build", "Help me build something from scratch.", "⌘"],
                  ["Understand", "Explain a difficult concept simply.", "◇"],
                  ["Debug", "Help me find and fix a bug in my code.", "{}"],
                  ["Explore", "Research a topic and map the key ideas.", "↗"]
                ].map(([title, prompt, icon]) => (
                  <button
                    className="suggestion"
                    key={title}
                    onClick={() => send(prompt)}
                  >
                    <span className="suggestion-icon">{icon}</span>
                    <span>
                      <strong>{title}</strong>
                      <small>{prompt}</small>
                    </span>
                    <ArrowUp size={15} />
                  </button>
                ))}
              </div>

              <div className="welcome-foot">
                <span>
                  <Zap size={13} /> Powered by NVIDIA
                </span>
                <span>
                  Private by design · Local conversation history
                </span>
              </div>
            </div>
          ) : (
            <div className="message-list">
              {active.messages.map(m => (
                <article
                  className={`message ${m.role}`}
                  key={m.id}
                >
                  <div className="message-avatar">
                    {m.role === "user" ? "Y" : "K"}
                  </div>

                  <div className="message-body">
                    <div className="message-meta">
                      {m.role === "user" ? "YOU" : "KOPPUGPT"}

                      {m.status === "streaming" && (
                        <span className="streaming-label">
                          <i /> THINKING
                        </span>
                      )}
                    </div>

                    <div className="markdown">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>
                        {m.content || ""}
                      </ReactMarkdown>

                      {m.status === "streaming" && !m.content && (
                        <span className="typing-indicator">
                          <i />
                          <i />
                          <i />
                        </span>
                      )}
                    </div>

                    {m.role === "assistant" && (m.content || m.modelId) && (
                      <div className="message-actions">
                        {m.content && (
                          <button onClick={() => copy(m.id, m.content)}>
                            {copied === m.id
                              ? <Check size={13} />
                              : <Copy size={13} />}
                            {copied === m.id ? "Copied" : "Copy"}
                          </button>
                        )}

                        {m.modelId && (
                          <span className="model-info">
                            <button
                              type="button"
                              className="model-info-toggle"
                              aria-expanded={expandedModel === m.id}
                              aria-label={
                                expandedModel === m.id
                                  ? "Hide full model ID"
                                  : "Reveal full model ID"
                              }
                              title={m.modelId}
                              onClick={() =>
                                setExpandedModel(prev =>
                                  prev === m.id ? null : m.id
                                )
                              }
                            >
                              {m.modelName ?? m.modelId}
                            </button>

                            {expandedModel === m.id && (
                              <code className="model-id">{m.modelId}</code>
                            )}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </article>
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
              onChange={e => {
                setInput(e.target.value);
                e.target.style.height = "auto";
                e.target.style.height =
                  Math.min(e.target.scrollHeight, 180) + "px";
              }}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              placeholder="Ask KOPPUGPT anything…"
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
            KOPPUGPT can make mistakes. Verify important information.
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
          <section className="settings-modal">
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
                  <small>Restore a KOPPUGPT JSON backup.</small>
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
                onClick={async () => {
                  if (
                    window.confirm(
                      "Delete all local conversations and folders? This cannot be undone."
                    )
                  ) {
                    invalidateAllRequests();

                    for (const c of conversations) {
                      await deleteConversation(c.id);
                    }

                    for (const f of folders) {
                      await deleteFolder(f.id);
                    }

                    await refresh();
                    setActiveId(null);
                    setSettingsOpen(false);
                  }
                }}
              >
                <Trash2 size={14} />
                Clear all local data
              </button>
            </div>

            <div className="settings-footer">
              KOPPUGPT · Version 1.0.0 · Think beyond answers.
            </div>
          </section>
        </div>
      )}
    </main>
  );
}
