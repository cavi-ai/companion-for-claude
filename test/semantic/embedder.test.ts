import { describe, it, expect } from "vitest";
import { OllamaEmbedder, embedderId } from "../../src/semantic/embedder";
import { BUILTIN_EMBEDDING_MODEL, builtinIndexKey, builtinModelById } from "../../src/semantic/transformers/model";

describe("embedderId", () => {
  it("ollama keeps the raw model name — existing indexes stay valid", () => {
    expect(embedderId("ollama", "nomic-embed-text")).toBe("nomic-embed-text");
  });
  it("builtin uses the pinned prefixed id by default", () => {
    expect(embedderId("builtin", "nomic-embed-text")).toBe(builtinIndexKey(BUILTIN_EMBEDDING_MODEL));
  });
  it("builtin honors the selected catalog model", () => {
    expect(embedderId("builtin", "nomic-embed-text", "builtin:snowflake-arctic-embed-m")).toBe(builtinIndexKey(builtinModelById("builtin:snowflake-arctic-embed-m")));
    // Unknown selection falls back to the default, never a phantom index key.
    expect(embedderId("builtin", "nomic-embed-text", "builtin:nope")).toBe(builtinIndexKey(BUILTIN_EMBEDDING_MODEL));
  });
  it("custom is prefixed so it can never collide with an ollama model name", () => {
    expect(embedderId("custom", "nomic-embed-text", undefined, "nomic-embed-text")).toBe("custom:nomic-embed-text");
    expect(embedderId("custom", "x", undefined, "  ")).toBe("custom:default");
  });
});

describe("OllamaEmbedder", () => {
  it("delegates to the injected embed fn with its model", async () => {
    const calls: Array<{ model: string; input: string[] }> = [];
    const e = new OllamaEmbedder("nomic-embed-text", (model, input) => {
      calls.push({ model, input });
      return Promise.resolve([[0.1]]);
    });
    expect(e.id).toBe("nomic-embed-text");
    await expect(e.embed(["hi"])).resolves.toEqual([[0.1]]);
    expect(calls).toEqual([{ model: "nomic-embed-text", input: ["hi"] }]);
  });
});

// The worker-bundle assertion lives in `tools/verify-worker-bundle.mjs`, run by
// CI after `pnpm run build`. It used to sit here behind skipIf(!existsSync(...)),
// but tests run before build, so it never executed in automation.
