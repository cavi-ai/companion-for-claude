// Wires post-layout vault/metadataCache listeners and workspace note-tracking listeners.

import { MarkdownView, TFile, normalizePath } from "obsidian";
import type { BuildController } from "../build/controller";
import type ClaudeCompanionPlugin from "../main";
import { CompanionNotice as Notice } from "../notice";
import { ChatView } from "../view/ChatView";

export type VaultListenersHost = Pick<
  ClaudeCompanionPlugin,
  | "app"
  | "clipperSetup"
  | "conversations"
  | "enrichment"
  | "onboarding"
  | "publish"
  | "registerEvent"
  | "research"
  | "semantic"
  | "settings"
  | "views"
>;

export interface VaultListenersWiring {
  build(): Pick<BuildController, "renameDocuments">;
}

export type WorkspaceTrackingHost = Pick<
  ClaudeCompanionPlugin,
  "app" | "conversations" | "lastMarkdownFile" | "registerEvent" | "research" | "views"
>;

export interface WorkspaceTrackingWiring {
  activeConversationId(): string | null;
}

/**
 * Registers vault and metadataCache listeners after layout-ready so Obsidian's
 * initial vault scan does not fire create/modify for every note and stampede them.
 */
export function registerVaultListeners(host: VaultListenersHost, wiring: VaultListenersWiring): void {
  const { vault, metadataCache } = host.app;
  const shouldIndex = (f: unknown): f is TFile =>
    f instanceof TFile && (f.extension === "md" || (f.extension === "pdf" && host.settings.semanticIndexPdfs));

  // Keep the semantic index fresh as notes change (debounced; no-op when off).
  host.registerEvent(vault.on("modify", (f) => { if (shouldIndex(f)) host.semantic().queueReindex(f.path); }));
  host.registerEvent(vault.on("create", (f) => { if (shouldIndex(f)) host.semantic().queueReindex(f.path); }));
  host.registerEvent(vault.on("create", (f) => {
    if (f instanceof TFile && (f.extension === "md" || f.extension === "csv") && host.settings.sourceCaptureEnabled && host.settings.sourceEnrichOnCreate) {
      host.enrichment().queueEnrich(f);
    }
  }));
  host.registerEvent(vault.on("create", (f) => {
    if (f instanceof TFile && f.extension === "md") host.clipperSetup().queueVerification(f);
  }));
  host.registerEvent(vault.on("delete", (f) => {
    if (f instanceof TFile && (f.extension === "md" || f.extension === "pdf")) void host.semantic().indexer()?.removeNote(f.path);
  }));
  host.registerEvent(vault.on("rename", (f, oldPath) => {
    if (f instanceof TFile && (f.extension === "md" || f.extension === "pdf")) void host.semantic().renameNote(oldPath, f.path);
  }));
  host.registerEvent(vault.on("rename", (f, oldPath) => {
    void host.conversations().renameAttachments(oldPath, f.path).catch((error: unknown) =>
      new Notice(`Couldn't save renamed chat attachments: ${error instanceof Error ? error.message : String(error)}`),
    );
  }));
  host.registerEvent(vault.on("delete", (f) => {
    void host.conversations().invalidateCitations(f.path).catch((error: unknown) =>
      new Notice(`Couldn't save deleted source references: ${error instanceof Error ? error.message : String(error)}`),
    );
  }));
  host.registerEvent(vault.on("create", (f) => { if (f.path.endsWith(".md")) host.research().scheduleResearchRefresh(f.path); }));
  host.registerEvent(vault.on("delete", (f) => { if (f.path.endsWith(".md")) host.research().scheduleResearchRefresh(f.path); }));
  host.registerEvent(vault.on("rename", (f, oldPath) => {
    if (f.path.endsWith(".md") || oldPath.endsWith(".md")) host.research().scheduleResearchRefresh(f.path, oldPath);
  }));
  host.registerEvent(vault.on("rename", (f, oldPath) => {
    if (f instanceof TFile && f.extension === "md") void host.publish().renameNote(oldPath, f.path);
  }));
  host.registerEvent(vault.on("rename", (f, oldPath) => { void wiring.build().renameDocuments(oldPath, f.path); }));

  // Inbox ribbon badge: pending count, refreshed on vault + frontmatter
  // changes (debounced — enrichment stamps source_enriched via frontmatter).
  host.views().syncInboxBadge();
  host.registerEvent(vault.on("create", () => host.views().scheduleInboxBadgeSync()));
  host.registerEvent(vault.on("delete", () => host.views().scheduleInboxBadgeSync()));
  host.registerEvent(vault.on("rename", () => host.views().scheduleInboxBadgeSync()));
  host.registerEvent(metadataCache.on("changed", () => host.views().scheduleInboxBadgeSync()));

  // Reload the ontology when schema notes under the ontology folder change
  // (debounced; no-op while the feature is off).
  const inOntology = (path: string): boolean => path.startsWith(`${normalizePath(host.settings.ontologyFolder)}/`);
  host.registerEvent(vault.on("modify", (f) => {
    if (f instanceof TFile && f.extension === "md" && host.settings.ontologyEnabled && inOntology(f.path)) host.onboarding().scheduleOntologyReload();
  }));
  host.registerEvent(vault.on("create", (f) => {
    if (f instanceof TFile && f.extension === "md" && host.settings.ontologyEnabled && inOntology(f.path)) host.onboarding().scheduleOntologyReload();
  }));
  host.registerEvent(vault.on("delete", (f) => {
    if (f instanceof TFile && f.extension === "md" && host.settings.ontologyEnabled && inOntology(f.path)) host.onboarding().scheduleOntologyReload();
  }));
  host.registerEvent(vault.on("rename", (f, oldPath) => {
    if (f instanceof TFile && f.extension === "md" && host.settings.ontologyEnabled && (inOntology(f.path) || inOntology(oldPath))) {
      host.onboarding().scheduleOntologyReload();
    }
  }));
}

/** Keeps the plan Build action, the last-seen note, and the active chat leaf in step with the workspace. */
export function registerWorkspaceTracking(host: WorkspaceTrackingHost, wiring: WorkspaceTrackingWiring): void {
  const { workspace, metadataCache } = host.app;
  // Show a "Build" action in the header of any `type: plan` note.
  host.registerEvent(workspace.on("file-open", (file) => {
    if (file?.extension === "md") host.lastMarkdownFile = file;
    host.research().syncPlanBuildActions();
  }));
  host.registerEvent(workspace.on("active-leaf-change", () => host.research().syncPlanBuildActions()));
  host.registerEvent(workspace.on("active-leaf-change", () => {
    const file = workspace.getActiveViewOfType(MarkdownView)?.file;
    if (file) host.lastMarkdownFile = file;
  }));
  // Active = last focused chat leaf: track it for activateView()'s reuse
  // preference, and point the store's active conversation at it so a save
  // from a background tab never steals the slot the user is looking at.
  host.registerEvent(workspace.on("active-leaf-change", (leaf) => {
    if (!(leaf?.view instanceof ChatView)) return;
    host.views().lastFocusedChatLeaf = leaf;
    const id = leaf.view.getState().conversationId;
    if (typeof id === "string" && id !== wiring.activeConversationId()) void host.conversations().setActive(id);
  }));
  host.registerEvent(metadataCache.on("changed", () => host.research().syncPlanBuildActions()));
  host.registerEvent(metadataCache.on("changed", (file) => {
    host.research().scheduleResearchRefresh(file.path);
  }));
}
