// The command palette surface as data. Every entry reaches the plugin through
// `CommandActions`, so the ids, names, and availability rules are testable
// without an Obsidian app and main.ts keeps only the wiring.

import { MarkdownView, type Command, type Editor, type MarkdownFileInfo, type TFile } from "obsidian";

/** What the command set needs from the plugin. */
export interface CommandActions {
  /** The markdown file a file-scoped command would act on, if any. */
  activeMarkdownFile(): TFile | null;
  /** The last markdown file seen, used where a command survives losing focus. */
  lastMarkdownFile(): TFile | null;
  hasActiveConversation(): boolean;
  sourceCaptureEnabled(): boolean;
  ontologyEnabled(): boolean;
  /** Session capture reads Claude Code's CLI transcripts off disk — desktop only. */
  desktop: boolean;

  openChat(): void;
  newChat(): void;
  newChatTab(): void;
  generatePlanFromNote(): void | Promise<void>;
  generateArtifactFromContext(): void | Promise<void>;
  editWithClaude(editor: Editor, view: MarkdownView): void;
  enrichNote(file: TFile): void;
  enableVaultSearch(): void;
  rebuildSemanticIndex(): void;
  openRelatedNotes(): void;
  openResearchDesk(): void | Promise<void>;
  triageClippings(): void;
  startResearchFromActiveNote(): void;
  showSemanticIndexStatus(): void;
  browseConversations(): void;
  deleteActiveConversation(): void | Promise<void>;
  handoffToBuild(): void | Promise<void>;
  openBuildRunner(): void;
  markNoteAsPlan(file: TFile): void;
  organizeClippings(): void;
  dispatchCloudSession(): void;
  pullCloudReplies(): void;
  reviewLinkSuggestions(): void;
  openWorkflowPicker(): void | Promise<void>;
  suggestFrontmatterForActiveNote(): void | Promise<void>;
  createPromptTemplate(): void;
  createStandingOrder(): void;
  runStandingOrder(): void;
  openSessionPicker(): void | Promise<void>;
  openMemoryView(): void;
  consolidateMemory(): void;
  enrichNoteAsSource(file: TFile, reprocess?: boolean): void;
  /** Whether the note is a source that gets a living view (an article, or a dataset with a CSV). */
  hasLivingView(file: TFile): boolean;
  openLivingView(file: TFile): void;
  openSourceInbox(): void;
  openSystem(): void;
  exportClipperTemplates(): void;
  seedOntology(): void;
  optimizeBrain(): void;
  optimizeLinks(): void;
  optimizeTypes(): void;
  openSetupWizard(): void;
  publishNote(file: TFile): void;
  copyPublishedLink(file: TFile): void;
  unpublishNote(file: TFile): void;
  isPublished(file: TFile): boolean;
}

/** A command that only applies to the note in front of the user. */
function onActiveFile(id: string, name: string, actions: CommandActions, run: (file: TFile) => void): Command {
  return {
    id,
    name,
    checkCallback: (checking) => {
      const file = actions.activeMarkdownFile();
      if (checking) return !!file;
      if (file) run(file);
      return true;
    },
  };
}

/** A command that only applies to an active note that is already published. */
function publishedFile(id: string, name: string, actions: CommandActions, run: (file: TFile) => void): Command {
  return {
    id,
    name,
    checkCallback: (checking) => {
      const file = actions.activeMarkdownFile();
      const published = !!file && actions.isPublished(file);
      if (checking) return published;
      if (file && published) run(file);
      return true;
    },
  };
}

/** A command gated on a setting rather than on the active note. */
function whenEnabled(id: string, name: string, enabled: () => boolean, run: () => void): Command {
  return {
    id,
    name,
    checkCallback: (checking) => {
      if (checking) return enabled();
      run();
      return true;
    },
  };
}

/** Every command Companion registers, in palette-registration order. */
export function companionCommands(actions: CommandActions): Command[] {
  const commands: Command[] = [
    { id: "open-chat", name: "Open chat panel", callback: () => actions.openChat() },
    { id: "new-chat", name: "New chat", callback: () => actions.newChat() },
    { id: "new-chat-tab", name: "New chat tab", callback: () => actions.newChatTab() },
    onActiveFile("plan-from-note", "Generate implementation plan from current note", actions, () => void actions.generatePlanFromNote()),
    { id: "artifact-from-selection", name: "Turn selection / note into a beautiful artifact", callback: () => actions.generateArtifactFromContext() },
    {
      id: "rewrite-selection",
      name: "Edit with Claude at cursor…",
      editorCheckCallback: (checking: boolean, editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
        const has = view instanceof MarkdownView && !!view.file;
        if (checking) return has;
        actions.editWithClaude(editor, view as MarkdownView);
        return true;
      },
    },
    onActiveFile("enrich-note", "Tidy current note with Claude… (rename, tags, links, lint)", actions, (file) => actions.enrichNote(file)),
    { id: "ask-vault", name: "Ask Claude about my vault (search-augmented)", callback: () => actions.enableVaultSearch() },
    { id: "rebuild-semantic-index", name: "Rebuild semantic index (local embeddings)", callback: () => actions.rebuildSemanticIndex() },
    { id: "open-related-notes", name: "Open related notes panel", callback: () => actions.openRelatedNotes() },
    { id: "open-research-desk", name: "Open research desk", callback: () => actions.openResearchDesk() },
    { id: "triage-clippings", name: "Find research themes in a folder…", callback: () => actions.triageClippings() },
    {
      id: "research-from-active-note",
      name: "Start research project from active note",
      // Survives losing focus to the desk itself, so it falls back to the last note.
      checkCallback: (checking) => {
        const file = actions.activeMarkdownFile() ?? actions.lastMarkdownFile();
        if (checking) return !!file;
        actions.startResearchFromActiveNote();
        return true;
      },
    },
    { id: "semantic-index-status", name: "Semantic index status", callback: () => actions.showSemanticIndexStatus() },
    { id: "browse-conversations", name: "Resume a past conversation", callback: () => actions.browseConversations() },
    whenEnabled("delete-active-conversation", "Delete the current conversation", () => actions.hasActiveConversation(), () => void actions.deleteActiveConversation()),
    onActiveFile("build-from-plan", "Build current plan with Claude", actions, () => void actions.handoffToBuild()),
    { id: "open-build-runner", name: "Open Build Runner", callback: () => actions.openBuildRunner() },
    onActiveFile("mark-note-as-plan", "Mark current note as a plan (adds type: plan + Build icon)", actions, (file) => actions.markNoteAsPlan(file)),
    { id: "organize-clippings", name: "Organize clippings (rename, tag, sort into folders)", callback: () => actions.organizeClippings() },
    { id: "dispatch-cloud-session", name: "Send to cloud Claude session (mobile-friendly)", callback: () => actions.dispatchCloudSession() },
    { id: "pull-cloud-replies", name: "Pull cloud session replies into the vault", callback: () => actions.pullCloudReplies() },
    { id: "review-link-suggestions", name: "Review link suggestions for current note", callback: () => actions.reviewLinkSuggestions() },
    { id: "open-workflows", name: "Run a vault workflow… (manifests, rollup, MOC, digest)", callback: () => actions.openWorkflowPicker() },
    { id: "create-prompt-template", name: "Create prompt template", callback: () => actions.createPromptTemplate() },
    { id: "new-standing-order", name: "New standing order", callback: () => actions.createStandingOrder() },
    { id: "run-standing-order", name: "Run standing order now…", callback: () => actions.runStandingOrder() },
    onActiveFile("publish-note", "Publish note to GitHub Gist", actions, (file) => actions.publishNote(file)),
    publishedFile("copy-published-link", "Copy published link", actions, (file) => actions.copyPublishedLink(file)),
    publishedFile("unpublish-note", "Unpublish note from GitHub Gist", actions, (file) => actions.unpublishNote(file)),
  ];

  if (actions.desktop) {
    commands.push({ id: "capture-session-memory", name: "Capture session memory…", callback: () => actions.openSessionPicker() });
  }

  commands.push(
    { id: "open-memory-view", name: "Open session memory", callback: () => actions.openMemoryView() },
    { id: "consolidate-memory", name: "Consolidate session memory into knowledge note", callback: () => actions.consolidateMemory() },
    {
      id: "enrich-note-as-source",
      name: "Enrich note as source (typed frontmatter)",
      checkCallback: (checking) => {
        const file = actions.activeMarkdownFile();
        if (checking) return actions.sourceCaptureEnabled() && !!file;
        if (file) actions.enrichNoteAsSource(file);
        return true;
      },
    },
    {
      id: "reenrich-source",
      name: "Re-enrich current source",
      checkCallback: (checking) => {
        const file = actions.activeMarkdownFile();
        if (checking) return actions.sourceCaptureEnabled() && !!file;
        if (file) actions.enrichNoteAsSource(file, true);
        return true;
      },
    },
    {
      id: "open-living-view",
      name: "Open living view for this source",
      checkCallback: (checking) => {
        const file = actions.activeMarkdownFile();
        if (checking) return !!file && actions.hasLivingView(file);
        if (file) actions.openLivingView(file);
        return true;
      },
    },
    { id: "open-source-inbox", name: "Open source inbox", callback: () => actions.openSourceInbox() },
    { id: "open-system", name: "Open system status", callback: () => actions.openSystem() },
    whenEnabled("export-clipper-templates", "Export Web Clipper templates (typed clipping)", () => actions.sourceCaptureEnabled(), () => actions.exportClipperTemplates()),
    { id: "optimize-brain", name: "Optimize brain: review tag merges", callback: () => actions.optimizeBrain() },
    { id: "optimize-links", name: "Optimize brain: connect orphan notes", callback: () => actions.optimizeLinks() },
    { id: "optimize-types", name: "Optimize brain: type untyped notes", callback: () => actions.optimizeTypes() },
    whenEnabled("seed-ontology", "Seed ontology (default type schemas)", () => actions.ontologyEnabled(), () => actions.seedOntology()),
    { id: "open-setup-wizard", name: "Connect Companion", callback: () => actions.openSetupWizard() },
  );

  return commands;
}
