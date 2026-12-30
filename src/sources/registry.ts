import type { FieldType, SourceType, SourceTypeSchema, SchemaField } from "./types";

function requiredText(key: string, description: string): SchemaField {
  return { key, type: "string", required: true, source: "model", description };
}

function optional(key: string, description: string, type: FieldType = "string"): SchemaField {
  return { key, type, required: false, source: "model", description };
}

function derived(key: string, description: string, type: FieldType = "string"): SchemaField {
  return { key, type, required: false, source: "derived", description };
}

const SUMMARY = requiredText("summary", "concise summary, maximum 200 characters");
const PUBLISHED = optional("published", "publish date as YYYY-MM-DD", "date");
const CLIP_AUTHOR = derived("author", "clip creator");

const ARTICLE: SourceTypeSchema = {
  type: "article",
  version: 1,
  fields: [
    requiredText("title", "the article's title"),
    optional("author", "author name(s)"),
    optional("authors", "author names in publication order", "string[]"),
    requiredText("site", "publication or site name"),
    optional("publication", "journal, proceedings, or publisher name"),
    PUBLISHED,
    optional("doi", "digital object identifier, when present"),
    optional("arxiv_id", "arXiv identifier, when present"),
    optional("zotero_key", "Zotero item key, when present"),
    derived("asset", "captured local asset path"),
    optional("reading_time", "approx reading time, e.g. '8 min'"),
    optional("topics", "3-6 short topic tags", "string[]"),
    optional("key_claims", "up to 3 key claims, one short sentence each", "string[]"),
    SUMMARY,
  ],
};

const VIDEO: SourceTypeSchema = {
  type: "video",
  version: 1,
  fields: [
    requiredText("title", "the video's title"),
    requiredText("channel", "channel or creator name"),
    CLIP_AUTHOR,
    optional("duration", "length as mm:ss or hh:mm:ss", "duration"),
    PUBLISHED,
    SUMMARY,
    derived("chapters", "chapter count from the transcript", "number"),
    derived("key_moments", "key timestamped moments from the transcript", "string[]"),
    derived("transcript_summary", "summary of the video transcript"),
  ],
};

const DATASET: SourceTypeSchema = {
  type: "dataset",
  version: 1,
  fields: [
    requiredText("title", "a short descriptive title for the dataset"),
    optional("source", "publishing organization or site"),
    CLIP_AUTHOR,
    derived("columns", "column headers (parsed from the file)", "string[]"),
    derived("rows", "row count (parsed from the file)", "number"),
    optional("period", "time period the data covers, if evident"),
    optional("units", "the unit of the values, if evident"),
    optional("license", "license or usage terms, if evident"),
    SUMMARY,
  ],
};

const BUILTINS: Record<SourceType, SourceTypeSchema> = { article: ARTICLE, video: VIDEO, dataset: DATASET };

export type SchemaOverrides = Partial<Record<SourceType, { version?: number; fields?: SchemaField[] }>>;

function clone(s: SourceTypeSchema): SourceTypeSchema {
  return { type: s.type, version: s.version, fields: s.fields.map((f) => ({ ...f })) };
}

/** Built-in schema for `type`, deep-merged with any user override (by field key). */
export function getSchema(type: SourceType, overrides?: SchemaOverrides): SourceTypeSchema {
  const base = clone(BUILTINS[type]);
  const ov = overrides?.[type];
  if (!ov) return base;
  if (typeof ov.version === "number") base.version = ov.version;
  for (const field of ov.fields ?? []) {
    const i = base.fields.findIndex((f) => f.key === field.key);
    if (i >= 0) base.fields[i] = { ...field };
    else base.fields.push({ ...field });
  }
  return base;
}
