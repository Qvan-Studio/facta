import { z } from "zod";

const turnSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  has_answer: z.boolean().optional(),
});

/** Only the fields the eval reads; the raw file is external input, so it is validated. */
export const rawInstanceSchema = z.object({
  question_id: z.string().min(1),
  question_type: z.string().min(1),
  question: z.string(),
  answer: z.union([z.string(), z.number()]),
  question_date: z.string(),
  haystack_session_ids: z.array(z.string()),
  haystack_dates: z.array(z.string()),
  haystack_sessions: z.array(z.array(turnSchema)),
  answer_session_ids: z.array(z.string()),
});

export const rawDatasetSchema = z.array(rawInstanceSchema);

export type RawInstance = z.infer<typeof rawInstanceSchema>;
