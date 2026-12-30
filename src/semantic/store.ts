// Pure in-memory vector store + (de)serialization. No Obsidian, no IO — the
// indexer service feeds it embeddings and persists toJSON()/fromJSON().

import { cosineSimilarity } from "./similarity";
import { isRecord } from "../records";

/** The persisted format; an index saved with any other version loads empty and the next build fills it. */
export const INDEX_VERSION = 2;

export interface ChunkRecord {
  ord: number;
  text: string;
  vector: Float32Array;
}

/** A chunk as the embedding engine reports it; the store keeps its own float32 copy of the vector. */
export type EmbeddedChunk = Omit<ChunkRecord, "vector"> & { vector: ArrayLike<number> };

export interface NoteEntry {
  /** contentHash() of the note body at index time — change detection. */
  hash: string;
  mtime: number;
  chunks: ChunkRecord[];
}

export interface IndexData {
  version: number;
  /** Embedding model used to build the index; a change invalidates it. */
  model: string;
  /** Vector dimension (0 until first note indexed). */
  dim: number;
  notes: Record<string, NoteEntry>;
}

type PersistedChunk = { ord: number; text: string; vector: string };

/** The on-disk shape: IndexData with each vector encoded by encodeVector. */
export interface PersistedIndex {
  version: number;
  model: string;
  dim: number;
  notes: Record<string, { hash: string; mtime: number; chunks: PersistedChunk[] }>;
}

/** A vector as base64 little-endian float32. */
export function encodeVector(vector: ArrayLike<number>): string {
  const view = new DataView(new ArrayBuffer(vector.length * 4));
  for (let i = 0; i < vector.length; i++) view.setFloat32(i * 4, vector[i]!, true);
  return btoa(String.fromCharCode(...new Uint8Array(view.buffer)));
}

/** The vector encodeVector wrote, or null when it is not `dim` finite float32 values. */
export function decodeVector(encoded: unknown, dim: number): Float32Array | null {
  if (typeof encoded !== "string" || dim <= 0) return null;
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    return null;
  }
  if (binary.length !== dim * 4) return null;
  const view = new DataView(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) view.setUint8(i, binary.charCodeAt(i));
  const vector = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    const value = view.getFloat32(i * 4, true);
    if (!Number.isFinite(value)) return null;
    vector[i] = value;
  }
  return vector;
}

export interface SearchHit {
  path: string;
  ord: number;
  text: string;
  score: number;
}

export function emptyIndex(model: string): IndexData {
  return { version: INDEX_VERSION, model, dim: 0, notes: {} };
}

/**
 * The notes with every vector read back, or null when any entry lacks the fields
 * the store reads (hash, mtime, chunks[] of ord/text/`dim`-long finite vector).
 */
function readNotes(
  notes: Record<string, unknown>,
  dim: number,
): { notes: Record<string, NoteEntry>; encoded: Map<string, PersistedChunk[]> } | null {
  const out: Record<string, NoteEntry> = {};
  const encoded = new Map<string, PersistedChunk[]>();
  for (const [path, entry] of Object.entries(notes)) {
    if (!isRecord(entry) || typeof entry.hash !== "string" || !Number.isFinite(entry.mtime) || !Array.isArray(entry.chunks)) return null;
    const chunks: ChunkRecord[] = [];
    const encodedChunks: PersistedChunk[] = [];
    for (const chunk of entry.chunks as unknown[]) {
      if (!isRecord(chunk) || !Number.isInteger(chunk.ord) || (chunk.ord as number) < 0 || typeof chunk.text !== "string") return null;
      const vector = decodeVector(chunk.vector, dim);
      if (!vector) return null;
      chunks.push({ ord: chunk.ord as number, text: chunk.text, vector });
      encodedChunks.push({ ord: chunk.ord as number, text: chunk.text, vector: chunk.vector as string });
    }
    out[path] = { hash: entry.hash, mtime: entry.mtime as number, chunks };
    encoded.set(path, encodedChunks);
  }
  return { notes: out, encoded };
}

const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;
type SizedChunk = Pick<ChunkRecord, "ord" | "text"> & { vector?: ArrayLike<number> };

/** JSON keys, escaped text, metadata, separators, and base64 float32 vectors. */
function noteBytes(path: string, hash: string, mtime: number, chunks: readonly SizedChunk[], dim?: number): number {
  return jsonBytes(path) + 1 + jsonBytes({ hash, mtime, chunks: [] })
    + Math.max(0, chunks.length - 1)
    + chunks.reduce((sum, chunk) => sum + jsonBytes({ ord: chunk.ord, text: chunk.text, vector: "" })
      + 4 * Math.ceil((dim ?? chunk.vector?.length ?? 0) * 4 / 3), 0);
}

/**
 * A thin, pure wrapper over IndexData with the operations the indexer needs.
 * Stores best-effort: callers persist via toJSON() after mutating.
 */
export class SemanticStore {
  private serializedNotesBytes: number | null = null;
  private encodedChunks = new Map<string, PersistedChunk[]>();
  constructor(private data: IndexData) {}

  /** Rebuild from persisted JSON, or start empty if absent/stale/model-changed/corrupt. */
  static load(raw: unknown, model: string): SemanticStore {
    const d = raw as { version?: unknown; model?: unknown; dim?: unknown; notes?: unknown } | null | undefined;
    // `typeof null === "object"`, so a persisted `notes: null` would otherwise
    // pass and crash on the first read. Validate shape, not just typeof.
    if (
      !d ||
      d.version !== INDEX_VERSION ||
      d.model !== model ||
      !isRecord(d.notes) ||
      !Number.isInteger(d.dim) || (d.dim as number) < 0
    ) {
      return new SemanticStore(emptyIndex(model));
    }
    const dim = d.dim as number;
    const loaded = readNotes(d.notes, dim);
    if (!loaded) return new SemanticStore(emptyIndex(model));
    const store = new SemanticStore({ version: INDEX_VERSION, model, dim, notes: loaded.notes });
    store.encodedChunks = loaded.encoded;
    return store;
  }

  get model(): string {
    return this.data.model;
  }

  get dim(): number {
    return this.data.dim;
  }

  /** The persisted form; JSON.stringify calls this. */
  toJSON(): PersistedIndex {
    const notes: PersistedIndex["notes"] = {};
    for (const [path, entry] of Object.entries(this.data.notes)) {
      let chunks = this.encodedChunks.get(path);
      if (!chunks) {
        chunks = entry.chunks.map((c) => ({ ord: c.ord, text: c.text, vector: encodeVector(c.vector) }));
        this.encodedChunks.set(path, chunks);
      }
      notes[path] = { hash: entry.hash, mtime: entry.mtime, chunks: chunks.map((c) => ({ ...c })) };
    }
    return { version: INDEX_VERSION, model: this.data.model, dim: this.data.dim, notes };
  }

  /** Full saved size after replacing one note, without allocating encoded vectors.
   * Cache the unchanged notes so a build does not remeasure the whole vault per note. */
  projectedSerializedBytes(path: string, hash: string, mtime: number, chunks: readonly Pick<ChunkRecord, "ord" | "text">[], dim: number): number {
    this.serializedNotesBytes ??= Object.entries(this.data.notes).reduce((sum, [key, entry]) =>
      sum + noteBytes(key, entry.hash, entry.mtime, entry.chunks), 0);
    const old = this.data.notes[path];
    const count = Object.keys(this.data.notes).length + (old ? 0 : 1);
    return jsonBytes({ version: INDEX_VERSION, model: this.model, dim, notes: {} })
      + this.serializedNotesBytes - (old ? noteBytes(path, old.hash, old.mtime, old.chunks) : 0)
      + noteBytes(path, hash, mtime, chunks, dim) + Math.max(0, count - 1);
  }

  /** True if this path is absent, its content hash differs, or (when given) its chunk texts differ from what's indexed. */
  needsReindex(path: string, hash: string, chunkTexts?: readonly string[]): boolean {
    const e = this.data.notes[path];
    if (!e || e.hash !== hash) return true;
    return chunkTexts !== undefined && (chunkTexts.length !== e.chunks.length || chunkTexts.some((text, i) => text !== e.chunks[i]?.text));
  }

  /** Records that the indexed note was re-read at `mtime` and needed no re-embedding. */
  markCurrent(path: string, mtime: number): void {
    const e = this.data.notes[path];
    if (e) {
      if (this.serializedNotesBytes !== null) this.serializedNotesBytes += jsonBytes(mtime) - jsonBytes(e.mtime);
      e.mtime = mtime;
    }
  }

  /** True if the path is indexed at exactly this mtime. */
  isCurrent(path: string, mtime: number): boolean {
    return this.data.notes[path]?.mtime === mtime;
  }

  hasNote(path: string): boolean {
    return path in this.data.notes;
  }

  chunkCount(path: string): number { return this.data.notes[path]?.chunks.length ?? 0; }

  upsertNote(path: string, hash: string, mtime: number, chunks: readonly EmbeddedChunk[]): void {
    const old = this.data.notes[path];
    if (this.serializedNotesBytes !== null) this.serializedNotesBytes += noteBytes(path, hash, mtime, chunks)
      - (old ? noteBytes(path, old.hash, old.mtime, old.chunks) : 0);
    this.data.notes[path] = { hash, mtime, chunks: chunks.map((c) => ({ ord: c.ord, text: c.text, vector: Float32Array.from(c.vector) })) };
    this.encodedChunks.delete(path);
    const first = chunks[0];
    if (first?.vector.length) this.data.dim = first.vector.length;
  }

  removeNote(path: string): void {
    const old = this.data.notes[path];
    if (old && this.serializedNotesBytes !== null) this.serializedNotesBytes -= noteBytes(path, old.hash, old.mtime, old.chunks);
    delete this.data.notes[path];
    this.encodedChunks.delete(path);
  }

  renameNote(oldPath: string, newPath: string): void {
    const e = this.data.notes[oldPath];
    if (!e || oldPath === newPath) return;
    const cached = this.encodedChunks.get(oldPath);
    this.removeNote(oldPath);
    this.removeNote(newPath);
    this.upsertNote(newPath, e.hash, e.mtime, e.chunks);
    if (cached) this.encodedChunks.set(newPath, cached);
  }

  /** Drop indexed notes whose paths are no longer present in the vault. */
  pruneTo(livePaths: Set<string>): number {
    let removed = 0;
    for (const p of Object.keys(this.data.notes)) {
      if (!livePaths.has(p)) {
        this.removeNote(p);
        removed++;
      }
    }
    return removed;
  }

  stats(): { notes: number; chunks: number } {
    let chunks = 0;
    for (const e of Object.values(this.data.notes)) chunks += e.chunks.length;
    return { notes: Object.keys(this.data.notes).length, chunks };
  }

  /**
   * Cosine search over all chunks. Returns the best chunk per note (so results
   * are note-deduped for citation), highest score first, up to k notes.
   *
   * Single pass: score each chunk and keep the best per note as we go, instead
   * of materializing every chunk + a parallel metadata map and sorting the whole
   * chunk set. Allocation is per-note (the result), not per-chunk.
   */
  search(queryVec: number[], k: number, accept?: (path: string) => boolean): SearchHit[] {
    const bestPerNote = new Map<string, SearchHit>();
    for (const [path, entry] of Object.entries(this.data.notes)) {
      if (accept && !accept(path)) continue;
      let best: SearchHit | undefined;
      for (const c of entry.chunks) {
        const score = cosineSimilarity(queryVec, c.vector);
        if (!best || score > best.score) {
          best = { path, ord: c.ord, text: c.text, score };
        }
      }
      if (best) bestPerNote.set(path, best);
    }
    if (bestPerNote.size === 0) return [];
    return Array.from(bestPerNote.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(0, k));
  }

  /** Centroid (mean) of a note's chunk vectors, or null if it isn't indexed. */
  noteVector(path: string): number[] | null {
    const e = this.data.notes[path];
    if (!e || e.chunks.length === 0) return null;
    const first = e.chunks[0];
    if (!first) return null;
    const dim = first.vector.length;
    const sum = new Array<number>(dim).fill(0);
    for (const c of e.chunks) {
      for (let i = 0; i < dim; i++) sum[i] = (sum[i] ?? 0) + (c.vector[i] ?? 0);
    }
    for (let i = 0; i < dim; i++) sum[i] = (sum[i] ?? 0) / e.chunks.length;
    return sum;
  }

  /**
   * Notes most similar to the given note (by chunk-centroid), excluding the note
   * itself. Returns [] if the note isn't indexed.
   */
  related(path: string, k: number, accept?: (path: string) => boolean): SearchHit[] {
    const v = this.noteVector(path);
    if (!v) return [];
    return this.search(v, k + 1, accept)
      .filter((h) => h.path !== path)
      .slice(0, Math.max(0, k));
  }
}
