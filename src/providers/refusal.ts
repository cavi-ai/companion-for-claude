// A declined request, whichever provider reported it: the text shown for it, the error it becomes
// where a caller needs a result, and the saved form. Pure.

import type { RefusalDetails } from "../types";
import { ProviderError } from "./types";

/** How every refusal message starts; errorHints keeps these messages as they are. */
export const DECLINED = "The model declined this request";

/** What was declined and why, as far as the provider said. */
export function refusalSummary(refusal: RefusalDetails): string {
  const category = refusal.category ? ` (category: ${refusal.category.replace(/_/g, " ")})` : "";
  const explanation = refusal.explanation?.trim();
  return `${DECLINED}${category}.${explanation ? ` ${explanation}` : ""}`;
}

/** The notice under a declined turn. A reply with text has a Regenerate action; an empty one does not. */
export function refusalNotice(refusal: RefusalDetails, hasText: boolean): string {
  return `${refusalSummary(refusal)} ${hasText ? "Select Regenerate to try again, or rephrase the question." : "Rephrase the question and send it again, or pick another model."}`;
}

/** A declined request where the caller needs a reply; any text sent before the refusal is dropped. */
export class RefusalError extends ProviderError {
  constructor(readonly refusal: RefusalDetails) {
    super(refusalSummary(refusal));
    this.name = "RefusalError";
  }
}

/** The refusal saved on a message, or undefined when the stored value is not one. */
export function savedRefusal(raw: unknown): RefusalDetails | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { category, explanation } = raw as Record<string, unknown>;
  return { category: typeof category === "string" ? category : null, explanation: typeof explanation === "string" ? explanation : null };
}
