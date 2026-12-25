"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronLeft, Command, Copy, FileText, FolderPlus, Menu, MessageSquarePlus, MoreHorizontal, Pin, Plus, Search, Settings2, Sparkles, Square, Trash2, X, Zap } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Conversation, Message, Folder } from "@/types/chat";
import { deleteConversation, deleteFolder, getConversations, getFolders, saveConversation, saveFolder } from "@/lib/storage";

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
  const [model, setModel] = useState("nvidia/nemotron-3.5-super-vl-120b-a12b");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [apiConfigured, setApiConfigured] = useState<boolean | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [folderName, setFolderName] = useState("");
  const [showFolderInput, setShowFolderInput] = useState(false);
  const [mobileMenu, setMobileMenu] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const active = conversations.find(c => c.id === activeId) || null;
  const visible = useMemo(() => conversations.filter(c => !c.archived && (c.title.toLowerCase().includes(query.toLowerCase()) || c.messages.some(m => m.content.toLowerCase().includes(query.toLowerCase())))), [conversations, query]);

  
  const refresh = useCallback(async () => {
    try {
      const [cs, fs] = await Promise.all([
        getConversations(),
        getFolders(),
      ]);

      setConversations(cs);
      setFolders(fs);
    } catch (error) {
      console.error("Failed to load conversations:", error);
      throw error;
    }
  }, []);
