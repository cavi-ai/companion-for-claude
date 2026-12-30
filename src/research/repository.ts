import { hasPathTraversal } from "../paths";
import { sanitizeFileName } from "../artifacts/parse";
import { fnv1aHex } from "../hashing";
import { buildProjectSnapshot, compareCodeUnits, type ProjectSnapshot } from "./graph";
import { canonicalSourceId, findDuplicate, normalizeUrl } from "./identity";
import { parseResearchCandidate, parseResearchRecord, type ResearchNoteInput } from "./parse";
import { renderResearchRecord } from "./render";
import { upsertInterpretation } from "./interpretation";
import { renderEvidenceOutline } from "./outline";
import { applyDraftSection, draftMarkdownFingerprint, parseDraftSections, type DraftSectionEnvelope, type DraftSectionParseResult, type ParsedDraftSection } from "./draftSections";
import type { DraftGroundingPacket } from "./draftGrounding";
import { validateRevisionResponse, type RevisionRequest } from "./revisionPolicy";
import type {
  ClaimRecord,
  EvidenceRecord,
  QuestionRecord,
  ResearchDocumentRecord,
  ResearchProjectRecord,
  ResearchRecord,
  ResearchSourceRecord,
  ReviewState,
  SourceLocatorKind,
  EvidenceRelation,
  DiscoverySourceProvenance,
} from "./types";
import { isReviewState } from "./types";
import { upsertLimitations } from "./limitations";
import { frontmatterBlock } from "../markdown/frontmatter";

export interface ResearchRepositoryIO {
  listMarkdown(): Promise<ResearchNoteInput[]>;
  listProjectMarkdown?(projectPath: string): Promise<ResearchNoteInput[]>;
  pathExists?(path: string): boolean;
  fillWebCapture?(source: ResearchSourceRecord, text: string, fingerprint: string, metadata: Pick<ResearchSourceRecord, "authors" | "published">): Promise<void>;
  createWithParents(path: string, content: string): Promise<void>;
  updateFrontmatter(path: string, mutator: (frontmatter: Record<string, unknown>) => void): Promise<void>;
  updateText?(path: string, updater: (content: string) => string): Promise<void>;
  readBinary?(path: string): Promise<Uint8Array>;
}

export interface CreateProjectInput {
  title: string;
  question: string;
  folder: string;
  audience?: string;
}

export interface ImportSourceInput {
  title: string;
  sourceKind: ResearchSourceRecord["sourceKind"];
  canonicalId?: string;
  url?: string;
  asset?: string;
  capturedContent?: string | Uint8Array;
  doi?: string;
  arxivId?: string;
  zoteroKey?: string;
  authors?: string[];
  published?: string;
  publication?: string;
  abstract?: string;
  openAccessUrl?: string;
  discoveryProvenance?: DiscoverySourceProvenance[];
}

export type ImportSourceResult = { kind: "created"; path: string } | { kind: "duplicate"; path: string; captured?: true };

export interface LoadProjectOptions {
  /** Re-read binary assets to detect source drift. Expensive; use only for an explicit audit. */
  refreshBinaryFingerprints?: boolean;
}

export interface CreateEvidenceInput {
  project: string;
  source: string;
  title: string;
  excerpt: string;
  locatorKind?: SourceLocatorKind;
  locatorValue?: string;
  interpretation?: string;
  reviewState?: ReviewState;
  model?: string;
}

export interface CreateClaimInput {
  project: string;
  title: string;
  proposition: string;
  confidence?: ClaimRecord["confidence"];
  reviewState?: ReviewState;
  supports?: string[];
  challenges?: string[];
  contextualizes?: string[];
  limitations?: string[];
}

export interface AcceptDraftSectionInput {
  documentPath: string;
  preview: ParsedDraftSection;
  envelope: DraftSectionEnvelope;
  markdown: string;
  currentEvidence: Array<{ path: string; fingerprint: string }>;
  currentClaimFingerprint: string;
}
export interface AcceptRevisionSectionInput extends AcceptDraftSectionInput { packet: DraftGroundingPacket; request: RevisionRequest; response: unknown; }

const LOCATOR_KINDS: readonly SourceLocatorKind[] = ["page", "section", "paragraph", "timestamp", "quote"];

const LAYOUT = {
  "research-source": "Sources",
  evidence: "Evidence",
  claim: "Claims",
  "research-question": "Questions",
  "research-document": "Documents",
} as const;

function safePath(path: string): string {
  if (!path || /[\\\0\r\n]/.test(path) || hasPathTraversal(path) || path.split("/").some((part) => !part || part === ".")) {
    throw new Error(`Unsafe research path: ${path}`);
  }
  return path;
}

function safeTitle(title: string): string {
  const value = title.trim();
  if (!value || value === "." || hasPathTraversal(value) || /[\\\0\r\n]/.test(value)) throw new Error(`Unsafe research title: ${title}`);
  return value;
}

/** The project's folder for a Project.md path, or null when the path isn't one. */
export function projectFolderOf(path: string): string | null {
  return path.endsWith("/Project.md") ? path.slice(0, -"/Project.md".length) : null;
}

function projectFolder(projectPath: string): string {
  safePath(projectPath);
  const folder = projectFolderOf(projectPath);
  if (folder === null) throw new Error(`Project path must end with /Project.md: ${projectPath}`);
  return folder;
}

function recordPath(project: string, type: keyof typeof LAYOUT, title: string): string {
  // Preserve the citation title in YAML. Only the file stem must be link-safe.
  const full = safeTitle(title);
  const name = sanitizeFileName(full, 81);
  // Keep filenames stable across retries and distinguish long titles sharing a prefix.
  const stem = name.length <= 80 ? name : name.slice(0, 71).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "-" + fnv1aHex(full);
  if (stem.startsWith(".")) throw new Error("Research title would create a hidden file");
  return `${projectFolder(project)}/${LAYOUT[type]}/${stem}.md`;
}

function parentFolder(path: string): string {
  return path.slice(0, path.lastIndexOf("/"));
}

async function contentFingerprint(content: string | Uint8Array): Promise<string> {
  const bytes = typeof content === "string"
    ? new TextEncoder().encode(content)
    : content.buffer instanceof ArrayBuffer
      ? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
      : Uint8Array.from(content);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${[...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

interface RepositoryOperations {
  binaryRefreshes: Map<string, Promise<string | undefined>>;
  projectWrites: Map<string, Promise<unknown>>;
}

const pendingOperations = new WeakMap<object, RepositoryOperations>();

export class ResearchRepository {
  private readonly binaryRefreshes: Map<string, Promise<string | undefined>>;
  private readonly projectWrites: Map<string, Promise<unknown>>;

  constructor(private readonly io: ResearchRepositoryIO, scope: object = io) {
    let operations = pendingOperations.get(scope);
    if (!operations) {
      operations = { binaryRefreshes: new Map(), projectWrites: new Map() };
      pendingOperations.set(scope, operations);
    }
    this.binaryRefreshes = operations.binaryRefreshes;
    this.projectWrites = operations.projectWrites;
  }

  /** Serialize duplicate checks and writes across repository instances for one project. */
  private async serializeProjectWrite<T>(project: string, task: () => Promise<T>): Promise<T> {
    const previous = this.projectWrites.get(project) ?? Promise.resolve();
    const write = previous.then(task, task);
    this.projectWrites.set(project, write);
    try {
      return await write;
    } finally {
      if (this.projectWrites.get(project) === write) this.projectWrites.delete(project);
    }
  }

  private refreshBinaryFingerprint(asset: string): Promise<string | undefined> {
    const current = this.binaryRefreshes.get(asset);
    if (current) return current;
    const refresh = (async () => {
      if (!this.io.readBinary) return undefined;
      try { return await contentFingerprint(await this.io.readBinary(asset)); }
      catch { return undefined; }
    })();
    this.binaryRefreshes.set(asset, refresh);
    void refresh.then(
      () => { if (this.binaryRefreshes.get(asset) === refresh) this.binaryRefreshes.delete(asset); },
      () => { if (this.binaryRefreshes.get(asset) === refresh) this.binaryRefreshes.delete(asset); },
    );
    return refresh;
  }

  async listProjects(): Promise<ResearchProjectRecord[]> {
    const projects: ResearchProjectRecord[] = [];
    for (const note of await this.io.listMarkdown()) {
      const parsed = parseResearchRecord(note).record;
      if (parsed?.type === "research-project") projects.push(parsed);
    }
    return projects.sort((left, right) => compareCodeUnits(left.title, right.title) || compareCodeUnits(left.path, right.path));
  }

  async loadProject(projectPath: string, options: LoadProjectOptions = {}): Promise<ProjectSnapshot> {
    projectFolder(projectPath);
    let scoped = false;
    let notes: ResearchNoteInput[];
    if (this.io.listProjectMarkdown) {
      scoped = true;
      notes = await this.io.listProjectMarkdown(projectPath);
    } else {
      notes = await this.io.listMarkdown();
    }
    const parsed = notes.map(scoped ? parseResearchCandidate : parseResearchRecord);
    const records: ResearchRecord[] = [];
    for (const { record } of parsed) {
      if (!record || record.type !== "research-source") {
        if (record) records.push(record);
        continue;
      }
      if (record.capturedContent !== undefined) {
        const { contentFingerprint: _storedFingerprint, ...withoutStoredFingerprint } = record;
        records.push({ ...withoutStoredFingerprint, contentFingerprint: await contentFingerprint(record.capturedContent) });
        continue;
      }
      if (options.refreshBinaryFingerprints && record.asset && this.io.readBinary) {
        const { contentFingerprint: _storedFingerprint, ...withoutStoredFingerprint } = record;
        const fingerprint = await this.refreshBinaryFingerprint(record.asset);
        records.push(fingerprint
          ? { ...withoutStoredFingerprint, contentFingerprint: fingerprint }
          : { ...withoutStoredFingerprint, contentFingerprintUnavailable: true });
        continue;
      }
      // Routine view/model loads use the verified fingerprint stored at import.
      // Re-reading every PDF belongs to the explicit audit path above.
      records.push(record);
    }
    return buildProjectSnapshot(projectPath, records, parsed.flatMap(({ issues }) => issues));
  }

  async createProject(input: CreateProjectInput): Promise<ResearchProjectRecord> {
    const folder = safePath(input.folder.replace(/\/$/, ""));
    const path = `${folder}/Project.md`;
    const record: ResearchProjectRecord = {
      path,
      title: safeTitle(input.title),
      type: "research-project",
      project: path,
      question: input.question.trim(),
      ...(input.audience?.trim() ? { audience: input.audience.trim() } : {}),
      stage: "frame",
      status: "active",
    };
    if (!record.question) throw new Error("Research question must not be empty");
    await this.createRecord(record);
    return record;
  }

  async createQuestion(title: string, properties: Record<string, unknown>, notes: string, tags: string[], folder?: string): Promise<QuestionRecord> {
    for (const key of Object.keys(properties)) {
      if (!["project", "question", "status", "about"].includes(key)) throw new Error(`Put ${key} in the question body instead of properties.`);
    }
    const { record, issues } = parseResearchRecord({
      path: "", frontmatter: { ...properties, type: "research-question", title }, body: notes,
    });
    if (record?.type !== "research-question" || issues.length) {
      throw new Error(issues.map(({ message }) => message).join(". "));
    }
    const path = recordPath(record.project, record.type, record.title);
    if (folder !== undefined && folder !== parentFolder(path)) throw new Error(`Use folder ${parentFolder(path)} or omit folder.`);
    return this.serializeProjectWrite(record.project, async () => {
      const snapshot = await this.loadProject(record.project);
      if (record.about && ![snapshot.project, ...snapshot.sources, ...snapshot.evidence, ...snapshot.claims, ...snapshot.questions, ...snapshot.documents]
        .some((item) => item.path === record.about)) throw new Error("about must link to a record in this project");
      const existing = snapshot.questions.find((item) => item.question === record.question && item.about === record.about);
      if (existing) throw new Error(`Research question already exists: ${existing.path}`);
      const question = { ...record, path };
      await this.createRecord(question, { notes, tags });
      return question;
    });
  }

  async importSource(projectPath: string, input: ImportSourceInput): Promise<ImportSourceResult> {
    const snapshot: ImportSourceInput = {
      ...input,
      ...(input.authors ? { authors: [...input.authors] } : {}),
      ...(input.discoveryProvenance ? { discoveryProvenance: input.discoveryProvenance.map(({ adapter, externalId }) => ({ adapter, externalId })) } : {}),
      ...(input.capturedContent instanceof Uint8Array ? { capturedContent: input.capturedContent.slice() } : {}),
    };
    return this.serializeProjectWrite(projectPath, () => this.writeSource(projectPath, snapshot));
  }

  private async writeSource(projectPath: string, input: ImportSourceInput): Promise<ImportSourceResult> {
    const { authors, discoveryProvenance: provenance } = input;
    const project = await this.loadProject(projectPath);
    if (input.asset) safePath(input.asset);
    if (input.capturedContent instanceof Uint8Array && !input.asset) throw new Error("Binary source capture requires an asset path");
    if (input.openAccessUrl) {
      let protocol: string;
      try { protocol = new URL(input.openAccessUrl).protocol; } catch { throw new Error("Open access URL must be a valid http: or https: URL"); }
      if (protocol !== "http:" && protocol !== "https:") throw new Error("Open access URL must use http: or https:");
    }
    const capturedPayload = input.capturedContent instanceof Uint8Array && input.asset && this.io.readBinary
      ? await this.io.readBinary(input.asset)
      : input.capturedContent;
    const fingerprint = capturedPayload === undefined ? undefined : await contentFingerprint(capturedPayload);
    const candidate: ResearchSourceRecord = {
      path: recordPath(projectPath, "research-source", input.title),
      title: safeTitle(input.title),
      type: "research-source",
      project: project.project.path,
      sourceKind: input.sourceKind,
      ...(input.canonicalId ? { canonicalId: input.canonicalId } : {}),
      ...(input.url ? { url: input.url } : {}),
      ...(input.asset ? { asset: input.asset } : {}),
      ...(typeof input.capturedContent === "string" ? { capturedContent: input.capturedContent } : {}),
      ...(fingerprint ? { contentFingerprint: fingerprint } : {}),
      ...(input.doi ? { doi: input.doi } : {}),
      ...(input.arxivId ? { arxivId: input.arxivId } : {}),
      ...(input.zoteroKey ? { zoteroKey: input.zoteroKey } : {}),
      ...(authors?.length ? { authors } : {}),
      ...(input.published ? { published: input.published } : {}),
      ...(input.publication ? { publication: input.publication } : {}),
      ...(input.abstract !== undefined ? { abstract: input.abstract.slice(0, 20_000) } : {}),
      ...(input.openAccessUrl ? { openAccessUrl: input.openAccessUrl } : {}),
      ...(provenance?.length ? { discoveryProvenance: provenance } : {}),
    };
    const canonicalId = canonicalSourceId(candidate);
    if (canonicalId) candidate.canonicalId = canonicalId;
    const duplicate = findDuplicate(candidate, project.sources);
    if (duplicate?.sourceKind === "web" && candidate.sourceKind === "web" && duplicate.url && candidate.url
        && normalizeUrl(duplicate.url) === normalizeUrl(candidate.url)
        && !duplicate.asset && !duplicate.contentFingerprint && duplicate.capturedContent === undefined
        && candidate.capturedContent?.trim() && fingerprint && this.io.fillWebCapture) {
      await this.io.fillWebCapture(duplicate, candidate.capturedContent, fingerprint, candidate);
      return { kind: "duplicate", path: duplicate.path, captured: true };
    }
    if (duplicate) return { kind: "duplicate", path: duplicate.path };
    await this.createRecord(candidate);
    return { kind: "created", path: candidate.path };
  }

  async createEvidence(input: CreateEvidenceInput): Promise<EvidenceRecord> {
    const snapshot = await this.loadProject(input.project, { refreshBinaryFingerprints: true });
    const source = snapshot.sources.find((candidate) => candidate.path === input.source);
    if (!source) throw new Error(`Source is not part of project: ${input.source}`);
    if (source.contentFingerprintUnavailable) throw new Error(`Cannot capture evidence because the source asset could not be fingerprinted: ${source.asset ?? source.path}`);
    if (!input.excerpt.trim()) throw new Error("Evidence excerpt must not be empty");
    return this.createTyped({
      path: recordPath(input.project, "evidence", input.title), title: safeTitle(input.title), type: "evidence",
      project: input.project, source: source.path,
      ...(source.contentFingerprint ? { sourceFingerprint: source.contentFingerprint } : {}),
      excerpt: input.excerpt, ...(input.locatorKind ? { locatorKind: input.locatorKind } : {}),
      ...(input.locatorValue ? { locatorValue: input.locatorValue } : {}),
      ...(input.interpretation ? { interpretation: input.interpretation } : {}),
      reviewState: input.reviewState ?? "proposed", ...(input.model ? { model: input.model } : {}),
    });
  }

  async createClaim(input: CreateClaimInput): Promise<ClaimRecord> {
    if (!input.proposition.trim()) throw new Error("Claim proposition must not be empty");
    const snapshot = await this.loadProject(input.project);
    const evidencePaths = new Set(snapshot.evidence.map(({ path }) => path));
    for (const path of [...(input.supports ?? []), ...(input.challenges ?? []), ...(input.contextualizes ?? [])]) {
      if (!evidencePaths.has(path)) throw new Error(`Evidence is not part of project: ${path}`);
    }
    return this.createTyped({
      path: recordPath(input.project, "claim", input.title), title: safeTitle(input.title), type: "claim", project: input.project,
      proposition: input.proposition, confidence: input.confidence ?? "moderate", reviewState: input.reviewState ?? "proposed",
      supports: [...(input.supports ?? [])], challenges: [...(input.challenges ?? [])], contextualizes: [...(input.contextualizes ?? [])], limitations: [...(input.limitations ?? [])],
    });
  }

  async linkClaimEvidence(projectPath: string, claimPath: string, evidencePath: string, relation: EvidenceRelation): Promise<void> {
    const snapshot = await this.loadProject(projectPath);
    const claim = snapshot.claims.find((candidate) => candidate.path === claimPath);
    if (!claim) throw new Error(`Claim is not part of project: ${claimPath}`);
    if (!snapshot.evidence.some((candidate) => candidate.path === evidencePath)) throw new Error(`Evidence is not part of project: ${evidencePath}`);
    if (!["supports", "challenges", "contextualizes"].includes(relation)) throw new Error(`Unsupported evidence relation: ${relation}`);
    await this.io.updateFrontmatter(claim.path, (frontmatter) => {
      const current = Array.isArray(frontmatter[relation]) ? (frontmatter[relation] as unknown[]).filter((value): value is string => typeof value === "string") : [];
      frontmatter[relation] = [...new Set([...current, `[[${evidencePath}]]`])];
    });
  }

  async createOutline(projectPath: string, claimPaths: string[]): Promise<{ path: string; content: string }> {
    const snapshot = await this.loadProject(projectPath, { refreshBinaryFingerprints: true });
    const claims = claimPaths.map((path) => {
      const claim = snapshot.claims.find((candidate) => candidate.path === path);
      if (!claim) throw new Error(`Claim is not part of project: ${path}`);
      return claim;
    });
    const record: ResearchDocumentRecord = { path: `${projectFolder(projectPath)}/Documents/Outline.md`, title: "Outline", type: "research-document", project: projectPath, documentKind: "outline", claims: claims.map(({ path }) => path) };
    const content = renderEvidenceOutline(snapshot, claims.map(({ path }) => path));
    safePath(record.path);
    try {
      await this.io.createWithParents(record.path, content);
    } catch (error) {
      if (error instanceof Error && /already exists/i.test(error.message)) throw new Error(`Research record already exists: ${record.path}`, { cause: error });
      throw error;
    }
    return { path: record.path, content };
  }

  async acceptDraftSection(input: AcceptDraftSectionInput): Promise<void> {
    safePath(input.documentPath);
    if (!/\/Documents\/[^/]+\.md$/.test(input.documentPath)) throw new Error(`Research document is outside canonical layout: ${input.documentPath}`);
    if (!this.io.updateText) throw new Error("Atomic research document updates are unavailable");
    if (JSON.stringify(input.envelope.claimPaths) !== JSON.stringify(input.preview.envelope.claimPaths)) throw new Error("Replacement draft section claims must match the previewed section");
    if (JSON.stringify(input.currentEvidence) !== JSON.stringify(input.envelope.evidence)) throw new Error("Draft evidence changed after the preview was generated");
    if (!input.envelope.claimFingerprint || input.currentClaimFingerprint !== input.envelope.claimFingerprint) throw new Error("Draft claim changed after the preview was generated");
    await this.io.updateText(input.documentPath, (current) => {
      const frontmatter = frontmatterBlock(current);
      if (!frontmatter || !/^type:\s*["']?research-document["']?\s*$/m.test(frontmatter.yaml)) throw new Error(`Research record is not a document: ${input.documentPath}`);
      let head = current.slice(0, frontmatter.end);
      if (/^document_kind:\s*["']?outline["']?\s*$/m.test(frontmatter.yaml)) head = head.replace(/^document_kind:\s*["']?outline["']?\s*$/m, "document_kind: draft");
      else if (!/^document_kind:\s*["']?draft["']?\s*$/m.test(frontmatter.yaml)) throw new Error(`Research document kind is invalid: ${input.documentPath}`);
      return `${head}${applyDraftSection(current.slice(frontmatter.end), input.preview, input.envelope, input.markdown)}`;
    });
  }

  async acceptRevisionSection(input: AcceptRevisionSectionInput): Promise<void> {
    const validated = validateRevisionResponse(input.packet, input.request, input.response, input.preview.markdown);
    if (!validated.canAccept || validated.markdown !== input.markdown) throw new Error("Blocked or mismatched revision cannot be accepted");
    if (!input.envelope.revisionIntent || !input.envelope.revisedFromFingerprint) throw new Error("Revision provenance is incomplete");
    if (input.envelope.revisedFromFingerprint !== draftMarkdownFingerprint(input.preview.markdown)) throw new Error("Revision source changed after the preview was generated");
    await this.acceptDraftSection(input);
  }

  async loadDraftSections(documentPath: string): Promise<DraftSectionParseResult> {
    safePath(documentPath);
    if (!/\/Documents\/[^/]+\.md$/.test(documentPath)) throw new Error(`Research document is outside canonical layout: ${documentPath}`);
    const note = (await this.io.listMarkdown()).find(({ path }) => path === documentPath);
    if (!note) throw new Error(`Research document not found: ${documentPath}`);
    const parsed = parseResearchRecord(note);
    if (!parsed.record || parsed.record.type !== "research-document") throw new Error(`Research record is not a document: ${documentPath}`);
    return parseDraftSections(note.body);
  }

  private async createRecord(record: ResearchRecord, detail?: { notes: string; tags: string[] }): Promise<void> {
    safePath(record.path);
    const folder = projectFolder(record.type === "research-project" ? record.path : record.project);
    const expectedParent = record.type === "research-project" ? folder : `${folder}/${LAYOUT[record.type]}`;
    if (parentFolder(record.path) !== expectedParent) throw new Error(`Research record is outside canonical layout: ${record.path}`);
    if (record.type === "research-project" && record.project !== record.path) throw new Error(`Research project must link to itself: ${record.path}`);
    if ((record.type === "claim" || record.type === "evidence" || record.type === "research-source") && !record.title.includes("/")) {
      const originalPath = `${expectedParent}/${record.title}.md`;
      if (record.path !== originalPath) {
        const exists = this.io.pathExists?.(originalPath)
          ?? (await (this.io.listProjectMarkdown?.(record.project) ?? this.io.listMarkdown())).some(({ path }) => path === originalPath);
        if (exists) throw new Error(`Research record already exists: ${originalPath}`);
      }
    }
    try {
      await this.io.createWithParents(record.path, renderResearchRecord(record, detail));
    } catch (error) {
      if (error instanceof Error && /already exists/i.test(error.message)) throw new Error(`Research record already exists: ${record.path}`, { cause: error });
      throw error;
    }
  }

  private async findRecord(path: string): Promise<ResearchRecord | undefined> {
    safePath(path);
    const note = (await this.io.listMarkdown()).find((candidate) => candidate.path === path);
    return note ? parseResearchRecord(note).record ?? undefined : undefined;
  }

  async reviewEvidence(path: string, state: "reviewed" | "rejected"): Promise<EvidenceRecord> {
    safePath(path);
    if (state !== "reviewed" && state !== "rejected") throw new Error(`Unsupported evidence review target: ${String(state)}`);
    const record = await this.findRecord(path);
    if (!record) throw new Error(`Research evidence not found: ${path}`);
    if (record.type !== "evidence") throw new Error(`Research record is not evidence: ${path}`);
    let fingerprint: string | undefined;
    if (state === "reviewed") {
      const source = (await this.loadProject(record.project, { refreshBinaryFingerprints: true })).sources.find((candidate) => candidate.path === record.source);
      if (source?.contentFingerprintUnavailable) throw new Error("The source file can't be read, so this passage can't be re-checked. Restore the file and try again.");
      fingerprint = source?.contentFingerprint;
    }
    await this.io.updateFrontmatter(path, (frontmatter) => {
      frontmatter.review_state = state;
      if (fingerprint) frontmatter.source_fingerprint = fingerprint;
    });
    return { ...record, reviewState: state, ...(fingerprint ? { sourceFingerprint: fingerprint } : {}) };
  }

  async updateEvidenceLocator(path: string, kind: SourceLocatorKind, value: string): Promise<EvidenceRecord> {
    if (!LOCATOR_KINDS.includes(kind)) throw new Error(`Unsupported locator kind: ${String(kind)}`);
    const locator = typeof value === "string" ? value.trim() : "";
    if (!locator) throw new Error("Locator value must not be empty");
    const record = await this.findRecord(path);
    if (!record) throw new Error(`Research evidence not found: ${path}`);
    if (record.type !== "evidence") throw new Error(`Research record is not evidence: ${path}`);
    await this.io.updateFrontmatter(path, (frontmatter) => { frontmatter.locator_kind = kind; frontmatter.locator_value = locator; });
    return { ...record, locatorKind: kind, locatorValue: locator };
  }

  async reviewClaim(path: string, state: ReviewState, limitation?: string): Promise<ClaimRecord> {
    if (!isReviewState(state)) throw new Error(`Unsupported review state: ${String(state)}`);
    const record = await this.findRecord(path);
    if (!record) throw new Error(`Research claim not found: ${path}`);
    if (record.type !== "claim") throw new Error(`Research record is not a claim: ${path}`);
    const note = limitation?.trim();
    const limitations = note && !record.limitations.includes(note) ? [...record.limitations, note] : record.limitations;
    await this.io.updateFrontmatter(path, (frontmatter) => {
      frontmatter.review_state = state;
      if (limitations !== record.limitations) frontmatter.limitations = limitations;
    });
    if (limitations !== record.limitations && this.io.updateText) await this.io.updateText(path, (current) => upsertLimitations(current, limitations));
    return { ...record, reviewState: state, limitations };
  }

  /** Replace (or append) the evidence note's Interpretation block. */
  async updateEvidenceInterpretation(path: string, interpretation: string): Promise<EvidenceRecord> {
    safePath(path);
    if (!this.io.updateText) throw new Error("Atomic research note updates are unavailable");
    const note = (await this.io.listMarkdown()).find((candidate) => candidate.path === path);
    if (!note) throw new Error(`Research evidence not found: ${path}`);
    const result = parseResearchRecord(note);
    if (!result.record || result.record.type !== "evidence") throw new Error(`Research record is not evidence: ${path}`);
    await this.io.updateText(path, (current) => upsertInterpretation(current, interpretation));
    return { ...result.record, interpretation: interpretation.trim() };
  }

  private async createTyped<T extends ResearchRecord>(record: T): Promise<T> {
    await this.loadProject(record.project);
    await this.createRecord(record);
    return record;
  }
}
