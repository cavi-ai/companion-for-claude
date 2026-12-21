// Code-block processors (claude-html artifacts, provenance, living status),
// editor/file context menus, and inline edit flow extracted from main.ts.

import { MarkdownView, TFile, TFolder, type App, type Editor, type EventRef, type MarkdownPostProcessorContext } from "obsidian";
import { beginActivity } from "../activity/progress";
import type { ActivityStore } from "../activity/store";
import { ARTIFACT_HEIGHT, renderArtifactInline } from "../artifacts/renderInline";
import { commitModalRewrite, inlineEditMenuTitle, planModalRewrite, runInlineEdit, type ModalRewrite } from "./inlineEdit";
import { openInlinePrompt } from "./inlinePrompt";
import { editorViewOf } from "./reviewEdits";
import { reviewInlineWithKeys } from "./reviewKeys";
import { CompanionNotice as Notice } from "../notice";
import { LIVING_STATUS_LANGUAGE } from "../living/view";
import type { ProviderRouter } from "../providers/router";
import type { ProviderId } from "../providers/types";
import { PROVENANCE_LANGUAGE } from "../research/draftSections";
import type { ArtifactOpenTarget, PluginSettings } from "../types";
import { DiffModal } from "../view/DiffModal";
import { renderProvenanceReferences } from "../view/research/provenanceReferences";

export interface EditorArtifactFeatureDeps {
  app: App;
  settings(): PluginSettings;
  activity: ActivityStore;
  router(): ProviderRouter;
  providerErrorHint(message: string, providerId: ProviderId): string | null;
  openArtifact(html: string, title: string): void;
  openArtifactWith(html: string, title: string, target: ArtifactOpenTarget): void;
  publishArtifact(html: string, title: string): Promise<void>;
  renderLivingStatus(el: HTMLElement, sourcePath: string): void;
  hasLivingKind(file: TFile): boolean;
  openLiving(file: TFile): Promise<void>;
  enrichNoteFlow(file: TFile): Promise<void>;
  enrichFolderFlow(folder: TFolder): Promise<void>;
  organizeFolder(folder: TFolder): Promise<void>;
  publishedKeys(): string[];
  publishNote(path: string): Promise<void>;
  copyPublishedLink(path: string): Promise<void>;
  unpublishNote(path: string): Promise<void>;
}

type RegisterCodeBlock = (
  language: string,
  handler: (source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) => void,
) => void;

export class EditorArtifactFeature {
  constructor(private readonly deps: EditorArtifactFeatureDeps) {}

  /** Registers inline interactive artifacts, provenance references, and living source status blocks. */
  registerArtifactBlocks(register: RegisterCodeBlock): void {
    register("claude-html", (source, el, ctx) => {
      let height = ARTIFACT_HEIGHT;
      let title = "Claude artifact";
      const info = ctx.getSectionInfo(el);
      if (info) {
        const fence = info.text.split("\n")[info.lineStart] ?? "";
        const m = /height=(\d+)/.exec(fence);
        if (m?.[1]) height = parseInt(m[1], 10);
      }
      const t = /<title>([^<]+)<\/title>/i.exec(source);
      if (t?.[1]) title = t[1].trim();
      renderArtifactInline(el, source, height, title, {
        open: (h, ti) => this.deps.openArtifact(h, ti),
        openWith: (h, ti, target) => this.deps.openArtifactWith(h, ti, target),
        publish: (h, ti) => { void this.deps.publishArtifact(h, ti); },
      });
    });
    register(PROVENANCE_LANGUAGE, (source, el, ctx) => {
      renderProvenanceReferences(el, source, (path) => { void this.deps.app.workspace.openLinkText(path, ctx.sourcePath); });
    });
    register(LIVING_STATUS_LANGUAGE, (_source, el, ctx) => this.deps.renderLivingStatus(el, ctx.sourcePath));
  }

  /** Right-click entries that mirror commands, on a selection and in the file explorer. */
  registerContextMenus(registerEvent: (ref: EventRef) => void): void {
    registerEvent(
      this.deps.app.workspace.on("editor-menu", (menu, editor, view) => {
        if (!(view instanceof MarkdownView) || !view.file) return;
        menu.addItem((item) =>
          item
            .setTitle(inlineEditMenuTitle(editor.getSelection()))
            .setIcon("sparkles")
            .onClick(() => { void this.startInlineEdit(editor, view); }),
        );
      }),
    );

    registerEvent(
      this.deps.app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof TFile && file.extension === "md") {
          menu.addItem((item) =>
            item
              .setTitle("Tidy with Claude…")
              .setIcon("sparkles")
              .onClick(() => { void this.deps.enrichNoteFlow(file); }),
          );
          if (this.deps.hasLivingKind(file)) {
            menu.addItem((item) =>
              item
                .setTitle("Open living view")
                .setIcon("layout-dashboard")
                .onClick(() => { void this.deps.openLiving(file); }),
            );
          }
          const published = this.deps.publishedKeys().includes(file.path);
          menu.addItem((item) =>
            item
              .setTitle(published ? "Republish to GitHub Gist" : "Publish note to GitHub Gist")
              .setIcon("share-2")
              .onClick(() => { void this.deps.publishNote(file.path); }),
          );
          if (published) {
            menu.addItem((item) =>
              item
                .setTitle("Copy published link")
                .setIcon("link")
                .onClick(() => { void this.deps.copyPublishedLink(file.path); }),
            );
            menu.addItem((item) =>
              item
                .setTitle("Unpublish from GitHub Gist")
                .setIcon("trash")
                .onClick(() => { void this.deps.unpublishNote(file.path); }),
            );
          }
        } else if (file instanceof TFolder) {
          menu.addItem((item) =>
            item
              .setTitle("Tidy notes with Claude…")
              .setIcon("sparkles")
              .onClick(() => { void this.deps.enrichFolderFlow(file); }),
          );
          menu.addItem((item) =>
            item
              .setTitle("Organize notes into subfolders…")
              .setIcon("folder-tree")
              .onClick(() => { void this.deps.organizeFolder(file); }),
          );
        }
      }),
    );
  }

  /**
   * Edit with Claude at the cursor: the inline prompt opens over the
   * selection (rewrite) or at the cursor (insert); writes only through review.
   */
  async startInlineEdit(editor: Editor, view: MarkdownView): Promise<void> {
    const file = view.file;
    const cm = editorViewOf(editor);
    if (!file || !cm) {
      new Notice("Open a note in the editor to edit with Claude.");
      return;
    }
    await runInlineEdit(
      { doc: editor.getValue(), from: editor.posToOffset(editor.getCursor("from")), to: editor.posToOffset(editor.getCursor("to")) },
      {
        path: file.path,
        inlineDiffEnabled: this.deps.settings().inlineDiffEnabled,
        openPrompt: (opts) => openInlinePrompt(cm, opts),
        complete: async (req) => (await this.deps.router().complete("chat", req)).text,
        currentDoc: () => cm.state.doc.toString(),
        review: (session) => reviewInlineWithKeys(this.deps.app, cm, session),
        reviewModal: (rewrite) => this.reviewRewriteInModal(file, cm.state.doc.toString(), rewrite),
        notice: (message) => new Notice(message),
        begin: (label) => beginActivity(this.deps.activity, label),
        failureMessage: (e) => {
          const message = e instanceof Error ? e.message : String(e);
          const hint = this.deps.providerErrorHint(message, this.deps.router().resolve("chat").provider.id);
          return `Edit failed — ${hint ?? message}`;
        },
      },
    );
  }

  /**
   * Inline diff off: per-hunk DiffModal review → vault.process apply. When the
   * selection isn't unique in the note, the diff is planned against the
   * selection alone and the apply is anchored at the editor offsets.
   */
  private async reviewRewriteInModal(file: TFile, content: string, rewrite: ModalRewrite): Promise<void> {
    const prepared = planModalRewrite(content, rewrite);
    const accepted = await new Promise<boolean[] | null>((resolve) =>
      new DiffModal(this.deps.app, { path: file.path, description: `Rewrite — ${rewrite.instruction}`, plan: prepared.plan }, resolve).open(),
    );
    if (!accepted) return;
    await commitModalRewrite(
      (transform) => this.deps.app.vault.process(file, transform),
      prepared,
      accepted,
      (message) => new Notice(message),
    );
  }
}
