// The duplicate step every folder tidy runs first: find copies, review, trash the accepted ones.

import { parseYaml, type App, type TFile } from "obsidian";
import { CompanionNotice as Notice } from "../notice";
import { readFrontmatter, stripFrontmatter } from "../markdown/frontmatter";
import { errorMessage } from "../records";
import { DuplicateReviewModal } from "../view/DuplicateReviewModal";
import { sourceUrlFromProperties } from "./detect";
import { findDuplicateGroups, keeperRename, type DuplicateCandidate, type DuplicateGroup } from "./duplicates";

export type AskDuplicates = (groups: DuplicateGroup[]) => Promise<DuplicateGroup[] | null>;

const askWithModal = (app: App): AskDuplicates => (groups) =>
  new Promise((resolve) => new DuplicateReviewModal(app, groups, resolve).open());

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

interface ReviewedNote extends DuplicateCandidate {
  file: TFile;
  content: string;
  mtime: number;
  size: number;
}

function isCurrent(app: App, note: ReviewedNote): boolean {
  return app.vault.getAbstractFileByPath(note.path) === note.file
    && note.file.stat.mtime === note.mtime && note.file.stat.size === note.size;
}

async function duplicateCandidates(app: App, files: TFile[]): Promise<Map<string, ReviewedNote>> {
  const notes = new Map<string, ReviewedNote>();
  for (const file of files) {
    const { path, stat: { ctime, mtime, size } } = file;
    const content = await app.vault.cachedRead(file).catch(() => undefined);
    if (content === undefined) continue;
    const fm = readFrontmatter(content, parseYaml);
    const title = text(fm?.title);
    const url = sourceUrlFromProperties(fm ?? {});
    const note: ReviewedNote = {
      file, path, content, mtime, size, body: stripFrontmatter(content), createdAt: ctime,
      ...(title ? { title } : {}), ...(url ? { url } : {}),
    };
    if (isCurrent(app, note)) notes.set(path, note);
  }
  return notes;
}

/**
 * Find copies among `files`, trash the ones the review accepts, and return the
 * files still in the vault. A kept "X 3" takes the name "X" after trashing that reviewed copy.
 */
export async function reviewDuplicates(app: App, files: TFile[], ask: AskDuplicates = askWithModal(app)): Promise<TFile[]> {
  const liveAtStart = new Set(files.filter((file) => app.vault.getAbstractFileByPath(file.path) === file));
  const remainingFiles = () => files.filter((file) => !liveAtStart.has(file) || app.vault.getAbstractFileByPath(file.path) === file);
  const notes = await duplicateCandidates(app, files);
  const groups = findDuplicateGroups([...notes.values()]);
  if (groups.length === 0) return remainingFiles();
  const accepted = await ask(groups);
  if (!accepted || accepted.length === 0) return remainingFiles();

  const trashed = new Set<TFile>();
  const failures: string[] = [];
  let renamed = 0;
  for (const group of accepted) {
    const keeper = notes.get(group.keep);
    if (!keeper) continue;
    const trashedHere = new Set<string>();
    for (const path of group.duplicates) {
      const copy = notes.get(path);
      if (!isCurrent(app, keeper)) {
        failures.push(`${group.keep} changed during review.`);
        break;
      }
      if (!copy || !isCurrent(app, copy)) {
        failures.push(`${path} changed during review.`);
        continue;
      }
      const [keeperContent, copyContent] = await Promise.all([
        app.vault.read(keeper.file).catch(() => undefined),
        app.vault.read(copy.file).catch(() => undefined),
      ]);
      if (keeperContent !== keeper.content || !isCurrent(app, keeper)) {
        failures.push(`${group.keep} could not be verified.`);
        break;
      }
      if (copyContent !== copy.content || !isCurrent(app, copy)) {
        failures.push(`${path} could not be verified.`);
        continue;
      }
      try {
        await app.fileManager.trashFile(copy.file);
        trashed.add(copy.file);
        trashedHere.add(path);
      } catch (error) {
        failures.push(`${path}: ${errorMessage(error)}`);
      }
    }
    const target = keeperRename(group.keep, (path) => !trashedHere.has(path) || app.vault.getAbstractFileByPath(path) !== null);
    if (target && isCurrent(app, keeper)) {
      try {
        const content = await app.vault.read(keeper.file);
        if (content === keeper.content && isCurrent(app, keeper) && app.vault.getAbstractFileByPath(target) === null) {
          await app.fileManager.renameFile(keeper.file, target);
          renamed++;
        }
      } catch (error) {
        failures.push(`${group.keep}: ${errorMessage(error)}`);
      }
    }
  }

  const renamedNote = renamed > 0 ? ` Renamed ${renamed} kept note${renamed === 1 ? "" : "s"}.` : "";
  const failedNote = failures.length > 0 ? ` ${failures.length} failed — ${failures[0]}` : "";
  new Notice(`Moved ${trashed.size} duplicate note${trashed.size === 1 ? "" : "s"} to trash.${renamedNote}${failedNote}`);
  return remainingFiles().filter((file) => !trashed.has(file));
}
