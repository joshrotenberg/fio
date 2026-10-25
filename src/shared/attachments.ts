import { z } from "zod";

export const MAX_ATTACHMENTS = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const ATTACHMENT_ACCEPT =
  "image/png,image/jpeg,image/gif,image/webp,text/*,.txt,.md,.csv,.json,.jsonl,.yaml,.yml,.toml,.xml,.log,.ts,.tsx,.js,.jsx,.py,.rs,.go,.sh,.css,.html";

/** Stored in messages; file contents are loaded only at the provider boundary. */
export const AttachmentId = z.uuid();
const metadata = z.object({
  id: AttachmentId,
  name: z.string().min(1).max(255),
  bytes: z.number().int().positive().max(MAX_IMAGE_BYTES),
});
export const Attachment = z.discriminatedUnion("type", [
  metadata.extend({ type: z.literal("image"), media_type: z.enum(IMAGE_TYPES) }),
  metadata.extend({
    type: z.literal("document"),
    media_type: z.literal("text/plain"),
    bytes: z.number().int().positive().max(MAX_DOCUMENT_BYTES),
  }),
]);
export type Attachment = z.infer<typeof Attachment>;

export const attachmentUrl = (id: string) => `/api/uploads/${encodeURIComponent(id)}`;
