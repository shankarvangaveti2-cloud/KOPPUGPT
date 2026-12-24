import { z } from "zod";
export const chatRequestSchema = z.object({
  messages: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    content: z.string().max(30_000),
  })).min(1).max(40),
}).strict();
