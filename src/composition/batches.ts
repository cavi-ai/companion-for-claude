// Wires batch runs: whole-inbox enrichment and folder tagging submitted through the utility provider.

import { TFile, type App } from "obsidian";
import type { EnrichOptions } from "../view/EnrichModal";
import type ClaudeCompanionPlugin from "../main";
import { BatchRuns, type BatchJob, type BatchOptions } from "../providers/batchRuns";
import type { EnrichRunOutcome } from "../sources/controller";
import { isSourceEnriched } from "../sources/watcher";
import { saveEditedNote } from "../view/saveEditedNote";

export type BatchRunsHost = Pick<
  ClaudeCompanionPlugin,
  "activity" | "app" | "enrichment" | "noteFlows" | "persist" | "router" | "semantic" | "settings"
>;

const UTILITY_SETTINGS = { id: "utility-settings", label: "Open utility settings", kind: "settings" } as const;
const notes = (count: number): string => `${count} note${count === 1 ? "" : "s"}`;

// Obsidian may reload the plugin module while a Create request is still in flight.
const SUBMISSIONS = Symbol.for("claude-companion.batch-submissions");

function pendingSubmissions(app: App): Set<Promise<void>> {
  const owner = app as App & { [SUBMISSIONS]?: Set<Promise<void>> };
  return (owner[SUBMISSIONS] ??= new Set());
}

export function buildBatchRuns(host: BatchRunsHost): BatchRuns {
  const noteFile = (path: string): TFile => {
    const file = host.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error("This note was moved or deleted.");
    return file;
  };
  const read = async (path: string): Promise<string> => {
    const file = noteFile(path);
    await saveEditedNote(host.app, file);
    return host.app.vault.cachedRead(file);
  };
  const begin = (): (() => void) => host.semantic().suspendReindex();

  const enrich: BatchJob = {
    kind: "source-enrichment",
    title: (count) => `Enriching ${notes(count)} in a batch`,
    recovery: [{ id: "review-inbox-failures", label: "Review failed notes", kind: "retry" }, UTILITY_SETTINGS],
    begin,
    read: async (path) => {
      const tooLarge = host.enrichment().mobileSourceSizeFailure(noteFile(path));
      if (tooLarge) throw new Error(enrichOutcome(tooLarge).message);
      return read(path);
    },
    prepare: async (path, content, _options, selection) => {
      const step = await host.enrichment().firstEnrichRequest(noteFile(path), content, selection);
      return "request" in step ? step : { outcome: enrichOutcome(step) };
    },
    finished: (content) => isSourceEnriched(content),
    needsReview: () => false,
    apply: async (path, reply, _options, selection, content, inputHash) =>
      enrichOutcome(await host.enrichment().enrichWithReply(noteFile(path), reply, selection, content, inputHash)),
  };

  const tag: BatchJob = {
    kind: "vault-task",
    title: (count) => `Tidying ${notes(count)} in a batch`,
    recovery: [UTILITY_SETTINGS],
    begin,
    read,
    prepare: async (_path, content, options) => {
      const request = host.noteFlows().tagRequestFor(content, tidyOptions(options));
      return request ? { request } : { outcome: { ok: true, message: "Already tidied" } };
    },
    finished: (content, options) => host.noteFlows().tagRequestFor(content, tidyOptions(options)) === null,
    needsReview: (options) => !options.autoApply,
    apply: (path, text, options, { provider }, content) =>
      host.noteFlows().tidyWithTagReply(noteFile(path), tidyOptions(options), { text, via: provider.label }, content),
  };

  return new BatchRuns({
    jobs: { enrich, tag },
    enabled: () => host.settings.utilityBatchRuns,
    selection: () => host.router().utilitySelection(),
    providerFor: (scope) => host.router().batchProvider(scope),
    activity: () => host.activity,
    persist: () => host.persist(),
  }, pendingSubmissions(host.app));
}

function enrichOutcome(outcome: EnrichRunOutcome): { ok: boolean; message: string } {
  if (outcome.status === "enriched") return { ok: true, message: "Enriched" };
  return { ok: false, message: outcome.status === "failed" ? outcome.error.message : outcome.reason };
}

function tidyOptions(options: BatchOptions): EnrichOptions {
  return {
    rename: options.rename === true,
    frontmatter: options.frontmatter === true,
    links: options.links === true,
    lint: options.lint === true,
    reprocess: options.reprocess === true,
    autoApply: options.autoApply === true,
  };
}
