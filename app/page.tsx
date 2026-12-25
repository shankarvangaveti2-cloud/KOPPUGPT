"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown, ArrowUp, Check, ChevronDown, ChevronLeft, Copy,
  FolderPlus, Menu, MessageSquarePlus, MoreHorizontal, Pin,
  Plus, Search, Settings2, Square, Trash2, X, Zap
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Conversation, Message, Folder } from "@/types/chat";

const MODEL_OPTIONS = [
  { value: "reasoning", label: "Shankar Reasoning", description: "Deep thinking and complex problem-solving" },
  { value: "coding", label: "Shankar Coding", description: "Programming, debugging and algorithms" },
  { value: "general", label: "Shankar General", description: "Everyday conversations, learning and writing" },
  { value: "fast", label: "Shankar Fast", description: "Quick answers and low-latency tasks" },
] as const;

type ModelCategory = (typeof MODEL_OPTIONS)[number]["value"];

const isModelCategory = (value: string | null): value is ModelCategory =>
  MODEL_OPTIONS.some(option => option.value === value);
import {
  deleteConversation, deleteFolder, getConversations,
  getFolders, saveConversation, saveFolder
} from "@/lib/storage";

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
