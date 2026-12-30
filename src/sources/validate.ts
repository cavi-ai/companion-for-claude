import type { FieldValue, SourceTypeSchema } from "./types";
import { clampSummary } from "../text";
import { authorNames, authorText, UNKNOWN_AUTHOR } from "./author";

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  value: Record<string, FieldValue>;
}

/** Stringify only primitives; non-primitives (objects/arrays) yield undefined so they're dropped. */
function scalarString(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return undefined;
}

function coerce(type: string, raw: unknown): FieldValue | undefined {
  if (raw === null || raw === undefined || raw === "") return undefined;
  if (type === "string[]") {
    if (!Array.isArray(raw)) return undefined;
    const arr = raw.map((x) => (scalarString(x) ?? "").trim()).filter(Boolean);
    return arr.length > 0 ? arr : undefined;
  }
  if (type === "number") {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
    const str = scalarString(raw);
    if (str === undefined) return undefined;
    const n = Number(str.replace(/[, ]/g, ""));
    return Number.isFinite(n) ? n : undefined;
  }
  if (type === "string" && Array.isArray(raw)) {
    if (!raw.every((item) => item === null || item === undefined || typeof item === "string")) return undefined;
    const arr = raw.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
    return arr.length > 0 ? arr.join(", ") : undefined;
  }
  const s = scalarString(raw)?.trim();
  return s ? s : undefined;
}

/** Validate a model reply against the schema's MODEL-sourced fields only; blank strings count as missing, a summary is cut to length. */
export function validateAgainstSchema(obj: unknown, schema: SourceTypeSchema): ValidationResult {
  const errors: string[] = [];
  const value: Record<string, FieldValue> = {};
  const src = (obj ?? {}) as Record<string, unknown>;
  for (const field of schema.fields) {
    if (field.source !== "model") continue;
    const raw = src[field.key];
    const coerced = field.key === "author" && field.type === "string"
      ? authorText(raw) ?? authorText(src.authors) ?? UNKNOWN_AUTHOR
      : field.key === "channel" && field.type === "string" && schema.type === "video"
        ? authorText(raw) ?? authorText(src.author) ?? UNKNOWN_AUTHOR
        : coerce(field.type, field.key === "authors" ? authorNames(raw) : raw);
    if (coerced === undefined) {
      if (field.required) errors.push(`missing required field "${field.key}"`);
      continue;
    }
    value[field.key] = field.key === "summary" && typeof coerced === "string" ? clampSummary(coerced) : coerced;
  }
  return { ok: errors.length === 0, errors, value };
}
