import { z } from "zod";

export const ChatContextSchema = z.object({
  selection: z.string().nullable().optional(),
  page: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  url: z.string(),
  title: z.string(),
});

export const ChatUserSchema = z
  .object({
    id: z.string(),
    email: z.string(),
  })
  .catchall(z.unknown());

export const ChatRequestSchema = z.object({
  message: z.string().min(1),
  context: ChatContextSchema,
  user: ChatUserSchema,
  timestamp: z.string(),
  stream: z.boolean().optional(),
});

export type ChatRequestInput = z.infer<typeof ChatRequestSchema>;
