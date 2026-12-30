// Pure in-memory word index behind keyword vault search. No Obsidian, no IO:
// the caller supplies the reader and reports vault changes.

import { lowerSameLength } from "../text";

/** Shortest query term tokenize() emits; shorter words can never match. */
const MIN_WORD = 3;

interface NoteWords {
  /** Body length in characters. */
  length: number;
  /** Vocabulary ids of the distinct words, parallel to `counts`. */
  ids: Uint32Array;
  counts: Uint32Array;
}

export class KeywordIndex {
  private notes = new Map<string, NoteWords>();
  /** Word per id; "" marks a free id. */
  private vocabulary: string[] = [];
  private ids = new Map<string, number>();
  /** Notes using each id. */
  private uses: number[] = [];
  private free: number[] = [];
  /** Paths whose text changed since it was last read. */
  private stale = new Set<string>();
  private pendingReadPath: string | null = null;
  private filling: Promise<void> = Promise.resolve();

  /** Index every file that is missing or changed. Fills run one at a time, so an older read never replaces a newer one. */
  fill<T extends { path: string }>(files: readonly T[], read: (file: T) => Promise<string>, canRead: (file: T) => boolean): Promise<void> {
    const run = this.filling.then(async () => {
      for (const file of files) {
        const { path } = file;
        if (this.notes.has(path) && !this.stale.has(path)) continue;
        if (!canRead(file)) continue;
        this.pendingReadPath = path;
        try {
          const content = await read(file);
          if (this.pendingReadPath !== path || file.path !== path) continue;
          this.set(path, content);
          this.stale.delete(path);
        } catch (error) {
          if (this.pendingReadPath === path && file.path === path) throw error;
        } finally {
          this.pendingReadPath = null;
        }
      }
    });
    this.filling = run.catch(() => {});
    return run;
  }

  /** The note's text changed; the next fill reads it again. */
  markChanged(path: string): void {
    this.cancelRead(path);
    this.stale.add(path);
  }

  remove(path: string): void {
    this.cancelRead(path);
    this.stale.delete(path);
    this.drop(path);
  }

  private cancelRead(path: string): void {
    if (this.pendingReadPath === path) this.pendingReadPath = null;
  }

  private drop(path: string): void {
    const note = this.notes.get(path);
    if (!note) return;
    this.notes.delete(path);
    for (const id of note.ids) {
      if (--this.uses[id]! > 0) continue;
      this.ids.delete(this.vocabulary[id]!);
      this.vocabulary[id] = "";
      this.free.push(id);
    }
  }

  rename(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return;
    this.cancelRead(oldPath);
    const note = this.notes.get(oldPath);
    this.remove(newPath);
    if (note) {
      this.notes.set(newPath, note);
      this.notes.delete(oldPath);
    }
    if (this.stale.delete(oldPath)) this.stale.add(newPath);
  }

  /**
   * Body occurrences of each term per indexed note, equal to a substring count
   * over the text: a term holds only letters and digits, so it never spans words.
   */
  matcher(terms: readonly string[]): (path: string) => { counts: number[]; length: number } | null {
    const matching = new Uint8Array(this.vocabulary.length);
    const perWord = terms.map(() => new Uint32Array(this.vocabulary.length));
    this.vocabulary.forEach((word, id) => terms.forEach((term, t) => {
      if (!word.includes(term)) return;
      matching[id] = 1;
      perWord[t]![id] = word.split(term).length - 1;
    }));
    return (path) => {
      const note = this.notes.get(path);
      if (!note || this.stale.has(path)) return null;
      const { ids, counts } = note;
      const totals = terms.map(() => 0);
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i]!;
        if (matching[id]) perWord.forEach((occurrences, t) => { totals[t]! += occurrences[id]! * counts[i]!; });
      }
      return { counts: totals, length: note.length };
    };
  }

  private set(path: string, content: string): void {
    const words = new Map<string, number>();
    for (const word of lowerSameLength(content).match(/[\p{L}\p{N}]+/gu) ?? []) {
      if (word.length >= MIN_WORD) words.set(word, (words.get(word) ?? 0) + 1);
    }
    const ids = new Uint32Array(words.size);
    const counts = new Uint32Array(words.size);
    let i = 0;
    for (const [word, count] of words) {
      const id = this.idOf(word);
      this.uses[id]!++;
      ids[i] = id;
      counts[i++] = count;
    }
    this.drop(path);
    this.notes.set(path, { length: content.length, ids, counts });
  }

  private idOf(word: string): number {
    const known = this.ids.get(word);
    if (known !== undefined) return known;
    const id = this.free.pop() ?? this.vocabulary.length;
    // A matched word can be a view that keeps the whole note text alive; joining its characters copies it.
    const copy = word.split("").join("");
    this.vocabulary[id] = copy;
    this.ids.set(copy, id);
    this.uses[id] = 0;
    return id;
  }
}
