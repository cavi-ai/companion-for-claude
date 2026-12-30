// Duplicate notes in one scan: repeat clips and Obsidian's " 2" / " 3" copies.
// Pure; the vault reads, review and trash are wired in duplicateReview.ts.

export interface DuplicateCandidate {
  path: string;
  body: string;
  createdAt: number;
  title?: string;
  url?: string;
}

export type DuplicateReason = "same source" | "same title" | "same content";

export interface DuplicateGroup {
  keep: string;
  duplicates: string[];
  reason: DuplicateReason | "mixed";
}

const COPY_SUFFIX = / ([1-9]\d?)$/;
const SIMILAR_CONTENT = 0.8;
const MIN_HASHED_BODY = 80;

const basenameOf = (path: string): string => (path.split("/").pop() ?? path).replace(/\.md$/i, "");
const folderOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const collapse = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/** A basename without the " 2" … " 99" suffix Obsidian adds to a name collision. */
export function stripCopySuffix(basename: string): string {
  return basename.replace(COPY_SUFFIX, "");
}

/** The clean name a kept "X 3" takes once its copies are gone, when that path is free. */
export function keeperRename(keep: string, exists: (path: string) => boolean): string | undefined {
  const basename = basenameOf(keep);
  const stem = stripCopySuffix(basename);
  if (stem === basename) return undefined;
  const folder = folderOf(keep);
  const target = `${folder ? `${folder}/` : ""}${stem}.md`;
  return exists(target) ? undefined : target;
}

function normalizeUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url.href;
  } catch {
    return undefined;
  }
}

function shingles(body: string): Set<string> {
  const words = body.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length < 3) return new Set(words.length > 0 ? [words.join(" ")] : []);
  const out = new Set<string>();
  for (let i = 0; i + 3 <= words.length; i++) out.add(words.slice(i, i + 3).join(" "));
  return out;
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const s of a) if (b.has(s)) shared++;
  return shared / (a.size + b.size - shared);
}

/** The copy worth keeping: the fullest body, then the name without a copy suffix, then the oldest. */
function better(a: DuplicateCandidate, b: DuplicateCandidate): DuplicateCandidate {
  const lengthA = collapse(a.body).length;
  const lengthB = collapse(b.body).length;
  if (Math.abs(lengthA - lengthB) > 0.02 * Math.max(lengthA, lengthB)) return lengthA > lengthB ? a : b;
  const suffixA = COPY_SUFFIX.test(basenameOf(a.path));
  const suffixB = COPY_SUFFIX.test(basenameOf(b.path));
  if (suffixA !== suffixB) return suffixA ? b : a;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? a : b;
  return a.path <= b.path ? a : b;
}

function buckets<Key extends string | number>(keys: Array<Key | undefined>): number[][] {
  const groups = new Map<Key, number[]>();
  keys.forEach((key, index) => {
    if (key === undefined) return;
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  });
  return [...groups.values()];
}

/**
 * Group notes that are copies of one another: the same source URL, the same
 * content, or one name plus a copy suffix in the same folder with the same
 * title or nearly the same content.
 */
export function findDuplicateGroups(candidates: DuplicateCandidate[]): DuplicateGroup[] {
  const urls = candidates.map(({ url }) => url ? normalizeUrl(url) : undefined);
  const bodies = candidates.map(({ body }) => collapse(body).length >= MIN_HASHED_BODY ? body : undefined);
  const titles = candidates.map(({ title }) => title ? collapse(title) : undefined);
  const names = candidates.map(({ path }) => basenameOf(path));
  const stems = candidates.map(({ path }, i) => `${folderOf(path)}/${collapse(stripCopySuffix(names[i]!))}`);
  const shingled = new Map<number, Set<string>>();
  const shinglesOf = (i: number): Set<string> => {
    let s = shingled.get(i);
    if (!s) shingled.set(i, (s = shingles(candidates[i]!.body)));
    return s;
  };
  const reasonBetween = (a: number, b: number): DuplicateReason | undefined => {
    if (urls[a] && urls[a] === urls[b]) return "same source";
    const numberedCopy = stems[a] === stems[b] && (COPY_SUFFIX.test(names[a]!) || COPY_SUFFIX.test(names[b]!));
    if (numberedCopy && titles[a] && titles[a] === titles[b]) return "same title";
    if (bodies[a] && bodies[a] === bodies[b]) return "same content";
    if (numberedCopy && similarity(shinglesOf(a), shinglesOf(b)) >= SIMILAR_CONTENT) return "same content";
    return undefined;
  };

  const parent = candidates.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };

  for (const members of [...buckets(urls), ...buckets(bodies)]) {
    for (let i = 1; i < members.length; i++) union(members[0]!, members[i]!);
  }
  for (const members of buckets(stems)) {
    for (let x = 0; x < members.length; x++) {
      for (let y = x + 1; y < members.length; y++) {
        const a = members[x]!;
        const b = members[y]!;
        if (reasonBetween(a, b)) union(a, b);
      }
    }
  }

  const out: DuplicateGroup[] = [];
  for (let members of buckets(candidates.map((_, i) => find(i)))) {
    while (members.length > 1) {
      const keep = members.reduce((a, b) => better(candidates[a]!, candidates[b]!) === candidates[a] ? a : b);
      const remaining: number[] = [];
      const duplicates: string[] = [];
      let reason: DuplicateGroup["reason"] | undefined;
      for (const member of members) {
        if (member === keep) continue;
        const match = reasonBetween(keep, member);
        if (match) {
          duplicates.push(candidates[member]!.path);
          reason = reason && reason !== match ? "mixed" : match;
        } else {
          remaining.push(member);
        }
      }
      if (reason) out.push({ keep: candidates[keep]!.path, duplicates: duplicates.sort(), reason });
      members = remaining;
    }
  }
  return out.sort((a, b) => a.keep.localeCompare(b.keep));
}
