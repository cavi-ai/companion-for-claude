import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INDEX_VERSION,
  REREAD_MTIME,
  SemanticStore,
  decodeVector,
  emptyIndex,
  encodeVector,
  type ChunkRecord,
  type PersistedIndex,
} from "../../src/semantic/store";

function makeChunks(seed: number, count: number, dim = 4): ChunkRecord[] {
  return Array.from({ length: count }, (_, ord) => ({
    ord,
    text: `note-${seed}-chunk-${ord}`,
    vector: Array.from({ length: dim }, (_, i) => Math.sin(seed * 10 + ord * 3 + i) * 0.5),
  }));
}

function uncachedSerialize(
  model: string,
  dim: number,
  notes: Array<[string, { hash: string; mtime: number; chunks: ChunkRecord[] }]>,
): string {
  const persisted: PersistedIndex = {
    version: INDEX_VERSION,
    model,
    dim,
    notes: Object.fromEntries(
      notes.map(([path, entry]) => [
        path,
        {
          hash: entry.hash,
          mtime: entry.mtime,
          chunks: entry.chunks.map((c) => ({ ord: c.ord, text: c.text, vector: encodeVector(c.vector) })),
        },
      ]),
    ),
  };
  return JSON.stringify(persisted);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SemanticStore encoded vector cache", () => {
  it("keeps JSON output byte-identical across load, upsertNote, renameNote, and removeNote", () => {
    const aChunks = makeChunks(1, 2);
    const bChunks = makeChunks(2, 1);
    const cChunks = makeChunks(3, 3);
    const aUpdatedChunks = makeChunks(4, 2);

    const initialRaw = JSON.parse(
      uncachedSerialize("test-model", 4, [
        ["a.md", { hash: "ha", mtime: 100, chunks: aChunks }],
        ["b.md", { hash: "hb", mtime: 200, chunks: bChunks }],
        ["c.md", { hash: "hc", mtime: 300, chunks: cChunks }],
      ]),
    ) as PersistedIndex;

    const store = SemanticStore.load(initialRaw, "test-model");
    expect(JSON.stringify(store.toJSON())).toBe(
      uncachedSerialize("test-model", 4, [
        ["a.md", { hash: "ha", mtime: 100, chunks: aChunks }],
        ["b.md", { hash: "hb", mtime: 200, chunks: bChunks }],
        ["c.md", { hash: "hc", mtime: 300, chunks: cChunks }],
      ]),
    );

    store.upsertNote("a.md", "ha2", 150, aUpdatedChunks);
    expect(JSON.stringify(store.toJSON())).toBe(
      uncachedSerialize("test-model", 4, [
        ["a.md", { hash: "ha2", mtime: 150, chunks: aUpdatedChunks }],
        ["b.md", { hash: "hb", mtime: 200, chunks: bChunks }],
        ["c.md", { hash: "hc", mtime: 300, chunks: cChunks }],
      ]),
    );

    store.renameNote("b.md", "b-renamed.md");
    expect(JSON.stringify(store.toJSON())).toBe(
      uncachedSerialize("test-model", 4, [
        ["a.md", { hash: "ha2", mtime: 150, chunks: aUpdatedChunks }],
        ["c.md", { hash: "hc", mtime: 300, chunks: cChunks }],
        ["b-renamed.md", { hash: "hb", mtime: 200, chunks: bChunks }],
      ]),
    );

    store.removeNote("c.md");
    expect(JSON.stringify(store.toJSON())).toBe(
      uncachedSerialize("test-model", 4, [
        ["a.md", { hash: "ha2", mtime: 150, chunks: aUpdatedChunks }],
        ["b-renamed.md", { hash: "hb", mtime: 200, chunks: bChunks }],
      ]),
    );
  });

  it("skips re-encoding unchanged loaded v2 notes on initial save and markCurrent", () => {
    const raw = JSON.parse(
      uncachedSerialize("test-model", 4, [
        ["a.md", { hash: "ha", mtime: 100, chunks: makeChunks(1, 2) }],
        ["b.md", { hash: "hb", mtime: 200, chunks: makeChunks(2, 3) }],
      ]),
    ) as PersistedIndex;

    const store = SemanticStore.load(raw, "test-model");
    const btoaSpy = vi.spyOn(globalThis, "btoa");

    const first = store.toJSON();
    expect(btoaSpy).toHaveBeenCalledTimes(0);
    expect(first).toEqual(raw);

    store.markCurrent("a.md", 101);
    const second = store.toJSON();
    expect(btoaSpy).toHaveBeenCalledTimes(0);
    expect(second.notes["a.md"]?.mtime).toBe(101);
    expect(second.notes["a.md"]?.chunks).toEqual(raw.notes["a.md"]?.chunks);
  });

  it("re-encodes only the updated note's chunks and zero chunks on renameNote", () => {
    const aChunks = makeChunks(1, 2);
    const bChunks = makeChunks(2, 3);
    const cChunks = makeChunks(3, 1);
    const raw = JSON.parse(
      uncachedSerialize("test-model", 4, [
        ["a.md", { hash: "ha", mtime: 100, chunks: aChunks }],
        ["b.md", { hash: "hb", mtime: 200, chunks: bChunks }],
        ["c.md", { hash: "hc", mtime: 300, chunks: cChunks }],
      ]),
    ) as PersistedIndex;

    const store = SemanticStore.load(raw, "test-model");
    const btoaSpy = vi.spyOn(globalThis, "btoa");

    const updatedChunks = makeChunks(9, 2);
    store.upsertNote("a.md", "ha2", 150, updatedChunks);
    const afterUpsert = store.toJSON();
    expect(btoaSpy).toHaveBeenCalledTimes(2);
    expect(afterUpsert.notes["a.md"]?.chunks.map((c) => c.vector)).toEqual(
      updatedChunks.map((c) => encodeVector(c.vector)),
    );

    btoaSpy.mockClear();
    store.toJSON();
    expect(btoaSpy).toHaveBeenCalledTimes(0);

    // Rename into a fresh path and into an occupied path both reuse cached vectors.
    store.renameNote("b.md", "b2.md");
    const afterRename = store.toJSON();
    expect(btoaSpy).toHaveBeenCalledTimes(0);
    expect(afterRename.notes["b2.md"]?.chunks).toEqual(raw.notes["b.md"]?.chunks);

    store.renameNote("c.md", "b2.md");
    const afterOverwriteRename = store.toJSON();
    expect(btoaSpy).toHaveBeenCalledTimes(0);
    expect(afterOverwriteRename.notes["b2.md"]?.chunks).toEqual(raw.notes["c.md"]?.chunks);
    expect(afterOverwriteRename.notes["c.md"]).toBeUndefined();
  });

  it("does not reuse stale cached vectors after removeNote or overwriting renameNote from uncached note", () => {
    const store = new SemanticStore(emptyIndex("test-model"));
    const oldChunks = makeChunks(1, 2);
    const replacementChunks = makeChunks(5, 2);
    const uncachedChunks = makeChunks(7, 1);

    store.upsertNote("a.md", "h1", 1, oldChunks);
    store.toJSON();

    const btoaSpy = vi.spyOn(globalThis, "btoa");
    store.removeNote("a.md");
    store.upsertNote("a.md", "h2", 2, replacementChunks);
    const afterReAdd = store.toJSON();
    expect(btoaSpy).toHaveBeenCalledTimes(2);
    expect(afterReAdd.notes["a.md"]?.chunks.map((c) => c.vector)).toEqual(
      replacementChunks.map((c) => encodeVector(c.vector)),
    );

    // Uncached source renamed onto a cached target must encode the source's chunks, not keep target's cache.
    store.upsertNote("uncached.md", "hu", 3, uncachedChunks);
    store.renameNote("uncached.md", "a.md");
    btoaSpy.mockClear();
    const afterRename = store.toJSON();
    expect(btoaSpy).toHaveBeenCalledTimes(1);
    expect(afterRename.notes["a.md"]?.chunks.map((c) => c.vector)).toEqual(
      uncachedChunks.map((c) => encodeVector(c.vector)),
    );
  });

  it("isolates internal cache from caller mutations to toJSON() output", () => {
    const raw = JSON.parse(
      uncachedSerialize("test-model", 4, [
        ["a.md", { hash: "ha", mtime: 100, chunks: makeChunks(1, 1) }],
      ]),
    ) as PersistedIndex;

    const store = SemanticStore.load(raw, "test-model");
    const first = store.toJSON();
    const originalVector = first.notes["a.md"]!.chunks[0]!.vector;
    first.notes["a.md"]!.chunks[0]!.vector = "CORRUPTED";
    first.notes["a.md"]!.chunks.push({ ord: 99, text: "extra", vector: "EXTRA" });

    const second = store.toJSON();
    expect(second.notes["a.md"]!.chunks).toHaveLength(1);
    expect(second.notes["a.md"]!.chunks[0]!.vector).toBe(originalVector);
  });

  it("upgrades a legacy v1 index to valid v2 base64 vectors and caches them", () => {
    const v1Vector = [0.25, -0.5, 1, -0.125];
    const legacy = {
      version: 1,
      model: "test-model",
      dim: 4,
      notes: {
        "legacy.md": {
          hash: "hl",
          mtime: 42,
          chunks: [{ ord: 0, text: "legacy text", vector: v1Vector }],
        },
      },
    };

    const store = SemanticStore.load(legacy, "test-model");
    const btoaSpy = vi.spyOn(globalThis, "btoa");

    const upgraded = store.toJSON();
    expect(btoaSpy).toHaveBeenCalledTimes(1);
    expect(upgraded.version).toBe(INDEX_VERSION);
    expect(upgraded.notes["legacy.md"]?.mtime).toBe(REREAD_MTIME);
    const encoded = upgraded.notes["legacy.md"]?.chunks[0]?.vector;
    expect(encoded).toBe(encodeVector(v1Vector));
    expect(decodeVector(encoded, 4)).toEqual(Array.from(Float32Array.from(v1Vector)));

    btoaSpy.mockClear();
    expect(store.toJSON()).toEqual(upgraded);
    expect(btoaSpy).toHaveBeenCalledTimes(0);
  });
});
