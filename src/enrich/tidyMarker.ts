import { readFrontmatter } from "../markdown/frontmatter";
import type { EnrichOptions } from "../view/EnrichModal";

export const TIDY_STEPS = ["rename", "frontmatter", "links", "lint"] as const;
export type TidyStep = (typeof TIDY_STEPS)[number];
export const TIDY_STEPS_KEY = "tidied";
export const TIDIED_AT_KEY = "tidied_at";

export interface TidyPlan {
  /** Steps a previous Tidy finished on this note. */
  finished: TidyStep[];
  /** The requested options with the finished steps turned off. */
  pending: EnrichOptions;
  /** Every requested step was already finished on this body. */
  done: boolean;
}

export function planTidy(content: string, options: EnrichOptions, parse: (yaml: string) => unknown): TidyPlan {
  const frontmatter = readFrontmatter(content, parse);
  const recorded = frontmatter?.[TIDY_STEPS_KEY];
  const finished = Array.isArray(recorded) ? TIDY_STEPS.filter((step) => recorded.includes(step)) : [];
  const pending = { ...options };
  if (!options.reprocess) for (const step of finished) pending[step] = false;
  return { finished, pending, done: finished.length > 0 && !TIDY_STEPS.some((step) => pending[step]) };
}
