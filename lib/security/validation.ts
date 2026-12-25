import { z } from "zod";

// Hard caps for chat requests. The client additionally budgets history
// (see app/page.tsx) so normal traffic stays far below these limits;
// they exist to bound abuse and upstream cost on the public endpoint.
export const MAX_MESSAGES_PER_REQUEST = 40;
export const MAX_MESSAGE_CHARS = 30_000;
export const MAX_TOTAL_INPUT_CHARS = 120_000;
export const MAX_REQUEST_BODY_BYTES = 256_000;

export const chatRequestSchema = z
  .object({
    messages: z
      .array(
        z.object({
          role: z.enum(["user", "assistant"]),
          content: z.string().max(MAX_MESSAGE_CHARS),
        })
      )
      .min(1)
      .max(MAX_MESSAGES_PER_REQUEST),
  })
  .strict()
  .superRefine((data, ctx) => {
    const total = data.messages.reduce(
      (sum, message) => sum + message.content.length,
      0
    );
    if (total > MAX_TOTAL_INPUT_CHARS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["messages"],
        message: `Total input exceeds ${MAX_TOTAL_INPUT_CHARS} characters.`,
      });
    }
  });
