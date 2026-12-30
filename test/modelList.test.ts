import { describe, expect, it } from "vitest";
import { newestFirst, parseModelList } from "../src/claude/modelList";
import { catalogsListing } from "./fakes/modelCatalogs";

const response = {
  data: [
    { type: "model", id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5", created_at: "2026-06-01T00:00:00Z" },
    { type: "model", id: "claude-new-6", display_name: "Claude New 6", created_at: "2026-10-01T00:00:00Z" },
    { type: "model", id: "claude-old-4", display_name: "Claude Old 4", created_at: "2025-02-01T00:00:00Z" },
  ],
  has_more: false,
  first_id: "claude-sonnet-5-5",
  last_id: "claude-old-4",
};

describe("parseModelList", () => {
  it("reads id, display name and creation time from a models response", () => {
    expect(parseModelList(response)).toEqual([
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", created: "2026-06-01T00:00:00Z" },
      { id: "claude-new-6", label: "Claude New 6", created: "2026-10-01T00:00:00Z" },
      { id: "claude-old-4", label: "Claude Old 4", created: "2025-02-01T00:00:00Z" },
    ]);
  });

  it("uses the id as label when display_name is missing", () => {
    expect(parseModelList({ data: [{ type: "model", id: "claude-x-1" }] })).toEqual([{ id: "claude-x-1", label: "claude-x-1" }]);
  });

  it("ignores non-model entries and entries without an id", () => {
    const parsed = parseModelList({ data: [null, 3, "x", { type: "other", id: "a" }, { type: "model" }, { type: "model", id: "  " }, { type: "model", id: "ok", display_name: "Ok" }] });
    expect(parsed.map((m) => m.id)).toEqual(["ok"]);
  });

  it.each([null, undefined, 5, "text", [], {}, { data: "no" }, { data: null }])("returns an empty list for malformed input %j", (input) => {
    expect(parseModelList(input)).toEqual([]);
  });
});

describe("newestFirst", () => {
  it("orders by release, with undated models last in their own order", () => {
    const ordered = newestFirst([{ id: "a", label: "A" }, ...parseModelList(response), { id: "b", label: "B" }]);
    expect(ordered.map((m) => m.id)).toEqual(["claude-new-6", "claude-sonnet-5-5", "claude-old-4", "a", "b"]);
  });
});

describe("picker list", () => {
  it("drops repeated and empty ids and distinguishes snapshots with the same display name", async () => {
    const { claude } = await catalogsListing({ claude: [
      { id: " claude-sonnet-5-5 ", label: "Claude Sonnet 5.5" },
      { id: "snap", label: "Claude Sonnet 5.5" },
      { id: "snap ", label: "Duplicate" },
      { id: "  ", label: "Empty" },
    ] });
    expect(claude.models()).toEqual([{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }, { id: "snap", label: "Claude Sonnet 5.5 · snap" }]);
  });
});
