import type { z } from "zod";
import type { HarnessLine } from "../worker/ports.ts";

/**
 * Builds a harness's `parse`. The log holds stderr as well as JSON events, so a line that is not JSON, or not a known
 * event, is noise and gives null (no event). Only a line the schema accepts reaches `map`.
 */
export const parser = <T extends z.ZodType>(schema: T, map: (line: z.infer<T>) => HarnessLine | null) => (text: string): HarnessLine | null => {
  try {
    const line = schema.safeParse(JSON.parse(text));
    return line.success ? map(line.data) : null;
  } catch {
    return null; // JSON.parse threw
  }
};
