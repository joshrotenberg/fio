import { z } from "zod";

export const OutputFile = z.object({
  path: z.string(),
  bytes: z.number().int().nonnegative(),
  updated_at: z.number().int(),
  download_url: z.string(),
});
export type OutputFile = z.infer<typeof OutputFile>;

export const Outputs = z.object({
  outputs: z.array(OutputFile),
  error: z.string().nullable(),
});
export type Outputs = z.infer<typeof Outputs>;
