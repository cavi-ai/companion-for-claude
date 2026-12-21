import { afterEach, describe, expect, it, vi } from "vitest";
import {
  App,
  MarkdownView,
  TFile,
  TFolder,
  WorkspaceLeaf,
  clearNotices,
  getNoticeMessages,
} from "../fakes/obsidian";
import {
  registerVaultListeners,
  registerWorkspaceTracking,
  type VaultListenersHost,
  type VaultListenersWiring,
  type WorkspaceTrackingHost,
  type WorkspaceTrackingWiring,
} from "../../src/composition/vaultEvents";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../src/types";
import { ChatView } from "../../src/view/ChatView";

function makeVaultRig(settingsOverrides: Partial<PluginSettings> = {}) {
  const app = new App();
  const registered: unknown[] = [];
  const removeNote = vi.fn(async () => undefined);
  const mocks = {
    queueReindex: vi.fn(),
    removeNote,
    renameNoteSemantic: vi.fn(async () => undefined),
    indexer: vi.fn<() => { removeNote: (path: string) => Promise<void> } | null>(() => ({
      removeNote,
    })),
    queueEnrich: vi.fn(),
    queueVerification: vi.fn(),
    renameAttachments: vi.fn(async () => undefined),
    invalidateCitations: vi.fn(async () => undefined),
    scheduleResearchRefresh: vi.fn(),
    renameNotePublish: vi.fn(async () => undefined),
    renameDocuments: vi.fn(async () => undefined),
    syncInboxBadge: vi.fn(),
    scheduleInboxBadgeSync: vi.fn(),
    scheduleOntologyReload: vi.fn(),
  };

  const host = {
    app,
    settings: { ...structuredClone(DEFAULT_SETTINGS), ...settingsOverrides },
    registerEvent: vi.fn((ref: unknown) => {
      registered.push(ref);
    }),
    semantic: () => ({
      queueReindex: mocks.queueReindex,
      indexer: mocks.indexer,
      renameNote: mocks.renameNoteSemantic,
    }),
    enrichment: () => ({ queueEnrich: mocks.queueEnrich }),
    clipperSetup: () => ({ queueVerification: mocks.queueVerification }),
    conversations: () => ({
      renameAttachments: mocks.renameAttachments,
      invalidateCitations: mocks.invalidateCitations,
    }),
    research: () => ({ scheduleResearchRefresh: mocks.scheduleResearchRefresh }),
    publish: () => ({ renameNote: mocks.renameNotePublish }),
    views: () => ({
      syncInboxBadge: mocks.syncInboxBadge,
      scheduleInboxBadgeSync: mocks.scheduleInboxBadgeSync,
    }),
    onboarding: () => ({ scheduleOntologyReload: mocks.scheduleOntologyReload }),
  };

  const wiring: VaultListenersWiring = {
    build: () => ({ renameDocuments: mocks.renameDocuments }),
  };

  registerVaultListeners(host as unknown as VaultListenersHost, wiring);
  return { app, host, mocks, registered };
}

function makeWorkspaceRig(initialActiveId: string | null = "conv-1") {
  const app = new App();
  let activeView: MarkdownView | null = null;
  Object.assign(app.workspace, {
    getActiveViewOfType: (ctor: unknown) => (ctor === MarkdownView ? activeView : null),
  });

  const registered: unknown[] = [];
  let activeConversationId = initialActiveId;
  const viewsState: { lastFocusedChatLeaf: WorkspaceLeaf | null } = { lastFocusedChatLeaf: null };
  const mocks = {
    syncPlanBuildActions: vi.fn(),
    scheduleResearchRefresh: vi.fn(),
    setActive: vi.fn(async (id: string) => {
      activeConversationId = id;
      return null;
    }),
  };

  const host = {
    app,
    lastMarkdownFile: null as TFile | null,
    registerEvent: vi.fn((ref: unknown) => {
      registered.push(ref);
    }),
    research: () => ({
      syncPlanBuildActions: mocks.syncPlanBuildActions,
      scheduleResearchRefresh: mocks.scheduleResearchRefresh,
    }),
    views: () => viewsState,
    conversations: () => ({ setActive: mocks.setActive }),
  };

  const wiring: WorkspaceTrackingWiring = {
    activeConversationId: () => activeConversationId,
  };

  registerWorkspaceTracking(host as unknown as WorkspaceTrackingHost, wiring);
  return {
    app,
    host,
    mocks,
    registered,
    viewsState,
    setActiveMarkdownView(view: MarkdownView | null) {
      activeView = view;
    },
    setActiveConversationId(id: string | null) {
      activeConversationId = id;
    },
  };
}

function makeChatLeaf(app: App, conversationId: unknown): WorkspaceLeaf {
  const leaf = new WorkspaceLeaf(app);
  const view = Object.create(ChatView.prototype) as ChatView;
  view.getState = () => ({ conversationId });
  Object.assign(leaf, { view });
  return leaf;
}

afterEach(() => {
  clearNotices();
  vi.restoreAllMocks();
});

describe("registerVaultListeners", () => {
  it("registers all 21 listeners for teardown and immediately syncs the inbox badge", () => {
    const { app, mocks, registered } = makeVaultRig();
    expect(registered).toHaveLength(21);
    expect(mocks.syncInboxBadge).toHaveBeenCalledTimes(1);

    // Unregistering all returned refs detaches every vault and metadataCache handler.
    for (const ref of registered) {
      app.vault.offref(ref as (...args: unknown[]) => void);
      app.metadataCache.offref(ref as (...args: unknown[]) => void);
    }
    const note = app.vault.seed("Note.md", "# Note");
    app.vault.trigger("create", note);
    app.vault.trigger("modify", note);
    app.vault.trigger("delete", note);
    app.vault.trigger("rename", note, "Old.md");
    app.metadataCache.trigger("changed", note);

    expect(mocks.queueReindex).not.toHaveBeenCalled();
    expect(mocks.scheduleInboxBadgeSync).not.toHaveBeenCalled();
    expect(mocks.scheduleResearchRefresh).not.toHaveBeenCalled();
  });

  it("filters semantic reindexing by md/pdf and reads semanticIndexPdfs dynamically", () => {
    const { app, host, mocks } = makeVaultRig({ semanticIndexPdfs: false });
    const md = app.vault.seed("Notes/Idea.md", "# Idea");
    const pdf = app.vault.seed("Papers/Study.pdf", "%PDF");
    const csv = app.vault.seed("Data/Table.csv", "a,b");
    const folder = new TFolder("Notes");

    app.vault.trigger("modify", md);
    app.vault.trigger("modify", pdf);
    app.vault.trigger("modify", csv);
    app.vault.trigger("modify", folder);
    app.vault.trigger("create", pdf);
    expect(mocks.queueReindex).toHaveBeenCalledTimes(1);
    expect(mocks.queueReindex).toHaveBeenCalledWith("Notes/Idea.md");

    // Flip settings object dynamically after registration — PDFs are now indexed.
    host.settings = { ...host.settings, semanticIndexPdfs: true };
    app.vault.trigger("modify", pdf);
    app.vault.trigger("create", pdf);
    expect(mocks.queueReindex).toHaveBeenNthCalledWith(2, "Papers/Study.pdf");
    expect(mocks.queueReindex).toHaveBeenNthCalledWith(3, "Papers/Study.pdf");
  });

  it("removes and renames md and pdf files in the semantic index even when semanticIndexPdfs is off", () => {
    const { app, mocks } = makeVaultRig({ semanticIndexPdfs: false });
    const md = app.vault.seed("A.md", "a");
    const pdf = app.vault.seed("B.pdf", "b");
    const csv = app.vault.seed("C.csv", "c");
    const folder = new TFolder("Dir");

    app.vault.trigger("delete", md);
    app.vault.trigger("delete", pdf);
    app.vault.trigger("delete", csv);
    app.vault.trigger("delete", folder);
    expect(mocks.removeNote).toHaveBeenCalledTimes(2);
    expect(mocks.removeNote).toHaveBeenNthCalledWith(1, "A.md");
    expect(mocks.removeNote).toHaveBeenNthCalledWith(2, "B.pdf");

    app.vault.trigger("rename", md, "OldA.md");
    app.vault.trigger("rename", pdf, "OldB.pdf");
    app.vault.trigger("rename", csv, "OldC.csv");
    app.vault.trigger("rename", folder, "OldDir");
    expect(mocks.renameNoteSemantic).toHaveBeenCalledTimes(2);
    expect(mocks.renameNoteSemantic).toHaveBeenNthCalledWith(1, "OldA.md", "A.md");
    expect(mocks.renameNoteSemantic).toHaveBeenNthCalledWith(2, "OldB.pdf", "B.pdf");

    // Gracefully tolerates an uninitialized semantic indexer on delete.
    mocks.indexer.mockReturnValueOnce(null);
    expect(() => app.vault.trigger("delete", md)).not.toThrow();
  });

  it("gates create enrichment on md/csv and dynamic sourceCaptureEnabled/sourceEnrichOnCreate settings", () => {
    const { app, host, mocks } = makeVaultRig({
      sourceCaptureEnabled: false,
      sourceEnrichOnCreate: true,
    });
    const md = app.vault.seed("Inbox/Clip.md", "# Clip");
    const csv = app.vault.seed("Inbox/Data.csv", "k,v");
    const pdf = app.vault.seed("Inbox/Doc.pdf", "%PDF");
    const folder = new TFolder("Inbox");

    app.vault.trigger("create", md);
    app.vault.trigger("create", csv);
    expect(mocks.queueEnrich).not.toHaveBeenCalled();
    // Clipper verification still queues markdown creates regardless of sourceCaptureEnabled.
    expect(mocks.queueVerification).toHaveBeenCalledTimes(1);
    expect(mocks.queueVerification).toHaveBeenCalledWith(md);

    host.settings = { ...host.settings, sourceCaptureEnabled: true, sourceEnrichOnCreate: false };
    app.vault.trigger("create", md);
    expect(mocks.queueEnrich).not.toHaveBeenCalled();

    host.settings = { ...host.settings, sourceCaptureEnabled: true, sourceEnrichOnCreate: true };
    app.vault.trigger("create", md);
    app.vault.trigger("create", csv);
    app.vault.trigger("create", pdf);
    app.vault.trigger("create", folder);
    expect(mocks.queueEnrich).toHaveBeenCalledTimes(2);
    expect(mocks.queueEnrich).toHaveBeenNthCalledWith(1, md);
    expect(mocks.queueEnrich).toHaveBeenNthCalledWith(2, csv);
  });

  it("routes research, publish, build, and inbox badge updates on vault and metadata events", () => {
    const { app, mocks } = makeVaultRig();
    const md = app.vault.seed("Research/Note.md", "# Note");
    const png = app.vault.seed("Assets/Img.png", "bin");
    const folder = new TFolder("Folder");

    app.vault.trigger("create", md);
    app.vault.trigger("create", png);
    app.vault.trigger("delete", md);
    app.vault.trigger("delete", png);
    app.vault.trigger("rename", md, "Research/Old.md");
    app.vault.trigger("rename", png, "Research/WasMarkdown.md");
    app.vault.trigger("rename", png, "Assets/Old.png");
    app.vault.trigger("rename", folder, "OldFolder");
    app.metadataCache.trigger("changed", md);

    expect(mocks.scheduleResearchRefresh).toHaveBeenCalledTimes(4);
    expect(mocks.scheduleResearchRefresh).toHaveBeenNthCalledWith(1, "Research/Note.md");
    expect(mocks.scheduleResearchRefresh).toHaveBeenNthCalledWith(2, "Research/Note.md");
    expect(mocks.scheduleResearchRefresh).toHaveBeenNthCalledWith(3, "Research/Note.md", "Research/Old.md");
    expect(mocks.scheduleResearchRefresh).toHaveBeenNthCalledWith(4, "Assets/Img.png", "Research/WasMarkdown.md");

    expect(mocks.renameNotePublish).toHaveBeenCalledTimes(1);
    expect(mocks.renameNotePublish).toHaveBeenCalledWith("Research/Old.md", "Research/Note.md");

    expect(mocks.renameDocuments).toHaveBeenCalledTimes(4);
    expect(mocks.renameDocuments).toHaveBeenNthCalledWith(1, "Research/Old.md", "Research/Note.md");
    expect(mocks.renameDocuments).toHaveBeenNthCalledWith(4, "OldFolder", "Folder");

    // 2 creates + 2 deletes + 4 renames + 1 metadataCache changed = 9 badge syncs.
    expect(mocks.scheduleInboxBadgeSync).toHaveBeenCalledTimes(9);
  });

  it("shows notices when conversation attachment rename or citation invalidation rejects", async () => {
    const { app, mocks } = makeVaultRig();
    const file = app.vault.seed("Attachments/Report.pdf", "pdf");

    mocks.renameAttachments.mockRejectedValueOnce(new Error("disk full"));
    mocks.invalidateCitations.mockRejectedValueOnce("permission denied");

    app.vault.trigger("rename", file, "Attachments/Old.pdf");
    app.vault.trigger("delete", file);

    await vi.waitFor(() => expect(getNoticeMessages()).toHaveLength(2));
    expect(getNoticeMessages()).toEqual([
      "Couldn't save renamed chat attachments: disk full",
      "Couldn't save deleted source references: permission denied",
    ]);
  });

  it("reloads ontology only for md files under the normalized ontology folder prefix when enabled", () => {
    const { app, host, mocks } = makeVaultRig({
      ontologyEnabled: false,
      ontologyFolder: "/Schemas/Ontology/",
    });
    const inFolder = app.vault.seed("Schemas/Ontology/Person.md", "# Person");
    const siblingPrefix = app.vault.seed("Schemas/OntologyExtra/Fake.md", "# Fake");
    const nonMd = app.vault.seed("Schemas/Ontology/Data.csv", "a,b");
    const outside = app.vault.seed("Notes/Outside.md", "# Outside");

    // Disabled -> no reloads.
    app.vault.trigger("modify", inFolder);
    app.vault.trigger("create", inFolder);
    app.vault.trigger("delete", inFolder);
    app.vault.trigger("rename", inFolder, "Notes/Old.md");
    expect(mocks.scheduleOntologyReload).not.toHaveBeenCalled();

    // Enabled dynamically -> only md files inside normalized ontologyFolder/ trigger reload.
    host.settings = { ...host.settings, ontologyEnabled: true };
    app.vault.trigger("modify", inFolder);
    app.vault.trigger("modify", siblingPrefix);
    app.vault.trigger("modify", nonMd);
    app.vault.trigger("create", inFolder);
    app.vault.trigger("delete", inFolder);
    // Moving into or out of the ontology folder triggers reload; moving outside does not.
    app.vault.trigger("rename", inFolder, "Notes/MovedIn.md");
    app.vault.trigger("rename", outside, "Schemas/Ontology/MovedOut.md");
    app.vault.trigger("rename", outside, "Notes/Other.md");
    expect(mocks.scheduleOntologyReload).toHaveBeenCalledTimes(5);

    // Changing ontologyFolder dynamically shifts the watched prefix.
    host.settings = { ...host.settings, ontologyFolder: "Custom/Types" };
    app.vault.trigger("modify", inFolder);
    expect(mocks.scheduleOntologyReload).toHaveBeenCalledTimes(5);
    const customSchema = app.vault.seed("Custom/Types/Book.md", "# Book");
    app.vault.trigger("modify", customSchema);
    expect(mocks.scheduleOntologyReload).toHaveBeenCalledTimes(6);
  });
});

describe("registerWorkspaceTracking", () => {
  it("registers all 6 workspace and metadataCache listeners for teardown", () => {
    const { registered } = makeWorkspaceRig();
    expect(registered).toHaveLength(6);
  });

  it("tracks lastMarkdownFile on file-open and active-leaf-change while ignoring non-markdown files", () => {
    const { app, host, mocks, setActiveMarkdownView } = makeWorkspaceRig();
    const md1 = app.vault.seed("Plan.md", "# Plan");
    const md2 = app.vault.seed("Notes.md", "# Notes");
    const pdf = app.vault.seed("Paper.pdf", "%PDF");

    app.workspace.trigger("file-open", md1);
    expect(host.lastMarkdownFile).toBe(md1);
    expect(mocks.syncPlanBuildActions).toHaveBeenCalledTimes(1);

    app.workspace.trigger("file-open", pdf);
    app.workspace.trigger("file-open", null);
    expect(host.lastMarkdownFile).toBe(md1);
    expect(mocks.syncPlanBuildActions).toHaveBeenCalledTimes(3);

    const view = new MarkdownView();
    Object.assign(view, { file: md2 });
    setActiveMarkdownView(view);
    app.workspace.trigger("active-leaf-change", new WorkspaceLeaf(app));
    expect(host.lastMarkdownFile).toBe(md2);
    expect(mocks.syncPlanBuildActions).toHaveBeenCalledTimes(4);

    // Empty active markdown view preserves the previously tracked markdown file.
    setActiveMarkdownView(null);
    app.workspace.trigger("active-leaf-change", null);
    expect(host.lastMarkdownFile).toBe(md2);
  });

  it("switches the active conversation when focusing a ChatView leaf with a different conversationId", () => {
    const { app, mocks, viewsState, setActiveConversationId } = makeWorkspaceRig("conv-1");

    // Non-ChatView leaf does not touch lastFocusedChatLeaf or active conversation.
    const plainLeaf = new WorkspaceLeaf(app);
    Object.assign(plainLeaf, { view: new MarkdownView() });
    app.workspace.trigger("active-leaf-change", plainLeaf);
    expect(viewsState.lastFocusedChatLeaf).toBeNull();
    expect(mocks.setActive).not.toHaveBeenCalled();

    // ChatView already matching the active conversation updates leaf focus only.
    const sameConvLeaf = makeChatLeaf(app, "conv-1");
    app.workspace.trigger("active-leaf-change", sameConvLeaf);
    expect(viewsState.lastFocusedChatLeaf).toBe(sameConvLeaf);
    expect(mocks.setActive).not.toHaveBeenCalled();

    // ChatView with a different conversationId switches active conversation.
    const otherConvLeaf = makeChatLeaf(app, "conv-2");
    app.workspace.trigger("active-leaf-change", otherConvLeaf);
    expect(viewsState.lastFocusedChatLeaf).toBe(otherConvLeaf);
    expect(mocks.setActive).toHaveBeenCalledTimes(1);
    expect(mocks.setActive).toHaveBeenCalledWith("conv-2");

    // Dynamic activeConversationId check: refocusing conv-2 does not re-call setActive.
    setActiveConversationId("conv-2");
    app.workspace.trigger("active-leaf-change", otherConvLeaf);
    expect(mocks.setActive).toHaveBeenCalledTimes(1);

    // Non-string conversationId updates leaf focus without calling setActive.
    const unsetLeaf = makeChatLeaf(app, undefined);
    app.workspace.trigger("active-leaf-change", unsetLeaf);
    expect(viewsState.lastFocusedChatLeaf).toBe(unsetLeaf);
    expect(mocks.setActive).toHaveBeenCalledTimes(1);
  });

  it("syncs plan build actions and schedules research refresh on metadataCache changed", () => {
    const { app, mocks } = makeWorkspaceRig();
    const note = app.vault.seed("Projects/Alpha.md", "# Alpha");

    app.metadataCache.trigger("changed", note);
    expect(mocks.syncPlanBuildActions).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleResearchRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleResearchRefresh).toHaveBeenCalledWith("Projects/Alpha.md");
  });
});
