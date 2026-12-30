// Provider-neutral model catalog. A provider adapter reports its models and the optional request
// fields each one accepts; pickers, request shaping and the context gauge read them from here.

import { distinctModels } from "../providers/localModels";
import type { TokenUsage } from "../claude/sse";
import type { ProviderId } from "../providers/types";
import type { PluginSettings } from "../types";
import { observedCharsPerToken } from "../usage/tokens";
import { withinRequestLimit } from "./requestLimit";

export type ThinkingMode = "adaptive" | "always" | "budget" | "none";

/** The optional request fields a model accepts, as its provider reported them. */
export interface ModelCapabilities {
  /** Sampling parameters such as `temperature` are accepted. */
  temperature: boolean;
  /** How thinking is requested: adaptive, always on, a token budget, or not at all. */
  thinking: ThinkingMode;
  /** The model also accepts a thinking budget alongside its preferred adaptive mode. */
  alsoSupportsThinkingBudget?: true;
  /** Accepted effort levels in increasing order; empty when the model takes none. */
  effortLevels: readonly string[];
  /** The request value that turns adaptive thinking off. */
  thinkingOff?: "disabled" | "between_tools";
  /** Whether the provider can run web searches for the model itself; unset when it did not say. */
  serverWebSearch?: boolean;
}

/** A model no provider described is sent the required fields only. */
export const UNREPORTED: ModelCapabilities = { temperature: false, thinking: "none", effortLevels: [] };

const THINKING_MODES: readonly string[] = ["adaptive", "always", "budget", "none"];
const THINKING_OFF: readonly string[] = ["disabled", "between_tools"];

/** The requested effort when the model accepts it, else its "high", else its top level; null when it takes none. */
export function clampEffort(caps: ModelCapabilities, requested: string): string | null {
  const levels = caps.effortLevels;
  if (levels.length === 0) return null;
  if (levels.includes(requested)) return requested;
  return levels.includes("high") ? "high" : levels[levels.length - 1]!;
}

/** With thinking off, levels above "high" are sent as "high": providers reject them on some models. */
export function effortWithThinkingOff(caps: ModelCapabilities, effort: string): string {
  const ceiling = caps.effortLevels.indexOf("high");
  return ceiling >= 0 && caps.effortLevels.indexOf(effort) > ceiling ? "high" : effort;
}

export interface ModelInfo {
  id: string;
  label: string;
  /** The label where the model is set up, such as one with its download size. */
  setupLabel?: string;
  /** ISO release time. */
  created?: string;
  /** Input context window in tokens. */
  contextWindow?: number;
  /** Largest output token limit the model accepts. */
  maxOutput?: number;
  capabilities?: ModelCapabilities;
}

export interface ListedModel {
  id: string;
  label: string;
}

/** One provider's side of the catalog. */
export interface ModelSource {
  /** Changes with the credential or endpoint; null when no credential is configured. */
  identity(): string | null;
  /** Whether a picker may discover models before a request has been routed to this provider. */
  canDiscover?(): boolean;
  /** Names the endpoint without its credential; null when there is none. */
  scope(): string | null;
  /** The models a picker offers, in display order. */
  list(): Promise<ModelInfo[]>;
  /** Models known without asking; listed from the start. */
  known?(): ModelInfo[];
  /** Maps the ids a provider accepts for one model, such as a dated snapshot, to a single id. */
  canonicalId?(modelId: string): string;
  /** A source on this machine or network: every refresh asks it, and an empty answer is its list. */
  readonly live?: true;
}

export interface CatalogSnapshot {
  scope: string;
  models: ModelInfo[];
  /** Characters per input token by canonical model id, from the usage the provider last reported. */
  charsPerToken?: Record<string, number>;
}

/** Keeps the last reported models and token ratios on this device, so they are known before the provider answers. */
export interface CatalogStore {
  load(): unknown;
  save(snapshot: CatalogSnapshot): void;
}

export type UsageRecorder = (modelId: string, chars: number, usage: TokenUsage) => void;

/** Chat backends whose models a source reports. */
export type CatalogBackend = Exclude<PluginSettings["chatBackend"], "auto">;

export type ModelCatalogs = Record<CatalogBackend, ModelCatalog>;

/** The catalog that holds the facts about a chat provider's models; Claude Code runs the Claude API's models. */
export const FACTS_CATALOG: Partial<Record<ProviderId, CatalogBackend>> = {
  anthropic: "claude", "claude-cli": "claude", ollama: "local", "openai-compat": "custom",
};

export interface ModelCatalogDeps {
  source: ModelSource;
  store?: CatalogStore;
}

/** A reported list or a failed attempt older than this is fetched again on the next refresh, so models released mid-session appear. */
const STALE_AFTER_MS = 10 * 60_000;

export class ModelCatalog {
  private listed: ListedModel[] = [];
  private loadedFor: string | null = null;
  private loadedAt = 0;
  /** The last attempt that reported no models, for the current identity. */
  private failed: { identity: string; at: number } | null = null;
  private inflight: { identity: string; promise: Promise<boolean> } | null = null;
  private reported: CatalogSnapshot | null;

  constructor(private deps: ModelCatalogDeps) {
    this.reported = readSnapshot(deps.store?.load());
    const known = deps.source.known?.();
    const identity = known ? deps.source.identity() : null;
    if (known && identity !== null) this.publish(identity, known);
  }

  /** Picker choices: what the source reported for the current identity, empty until it has answered. */
  models(ignoreDiscoveryGate = false): ListedModel[] {
    return this.loadedFor && (ignoreDiscoveryGate || this.deps.source.canDiscover?.() !== false) && this.loadedFor === this.deps.source.identity() ? this.listed : [];
  }

  /** The last attempt for the current identity brought no models. */
  unavailable(): boolean {
    return this.failed !== null && this.failed.identity === this.deps.source.identity();
  }

  /** What the provider at the current endpoint reported about a model. */
  info(modelId: string): ModelInfo | undefined {
    const reported = this.reported;
    if (!reported || reported.scope !== this.deps.source.scope()) return undefined;
    const id = modelId.trim();
    return reported.models.find((model) => model.id === id) ?? reported.models.find((model) => this.canonical(model.id) === this.canonical(id));
  }

  private canonical(modelId: string): string {
    return this.deps.source.canonicalId?.(modelId.trim()) ?? modelId.trim();
  }

  /** The reported label of a model; undefined when the provider did not report it. */
  label(modelId: string): string | undefined {
    return this.models().find((model) => model.id === modelId)?.label ?? this.info(modelId)?.label;
  }

  /** The choices of a setup screen: the listed models under their setup labels. */
  setupChoices(): ListedModel[] {
    return this.models().map(({ id, label }) => ({ id, label: this.info(id)?.setupLabel ?? label }));
  }

  capabilities(modelId: string): ModelCapabilities {
    return this.info(modelId)?.capabilities ?? UNREPORTED;
  }

  /** Discover capabilities before a caller snapshots the request fields for a turn. */
  async capabilitiesForRequest(modelId: string): Promise<ModelCapabilities> {
    await this.refresh(true);
    return this.capabilities(modelId);
  }

  contextWindow(modelId: string): number | undefined {
    return this.info(modelId)?.contextWindow;
  }

  /** Characters per token observed for a model at the current endpoint; undefined before its first reported usage. */
  charsPerToken(modelId: string): number | undefined {
    const { reported } = this;
    const id = this.canonical(modelId);
    return reported && reported.scope === this.deps.source.scope() && Object.hasOwn(reported.charsPerToken ?? {}, id) ? reported.charsPerToken![id] : undefined;
  }

  /** Learns characters per input token for requests sent to the current endpoint. */
  usageRecorder(): UsageRecorder {
    const scope = this.deps.source.scope();
    return (modelId, chars, usage) => {
      if (scope === null || scope !== this.deps.source.scope()) return;
      const ratio = observedCharsPerToken(chars, usage);
      if (ratio === null || ratio === this.charsPerToken(modelId)) return;
      const known = this.reported?.scope === scope ? this.reported : { scope, models: [] };
      this.reported = { ...known, charsPerToken: { ...known.charsPerToken, [this.canonical(modelId)]: ratio } };
      try {
        this.deps.store?.save(this.reported);
      } catch {
        // A device cache write must not interrupt the response.
      }
    };
  }

  /** Resolves true when the picker list or the reported facts changed. Only reuses a list for the same credential and endpoint. */
  refresh(ignoreDiscoveryGate = false): Promise<boolean> {
    if (!ignoreDiscoveryGate && this.deps.source.canDiscover?.() === false) return Promise.resolve(false);
    const identity = this.deps.source.identity();
    const invalidated = this.loadedFor !== null && identity !== this.loadedFor;
    if (invalidated) {
      this.listed = [];
      this.loadedFor = null;
    }
    if (this.failed && this.failed.identity !== identity) this.failed = null;
    if (identity === null) return Promise.resolve(invalidated);
    if (!this.deps.source.live) {
      if (identity === this.loadedFor && Date.now() - this.loadedAt < STALE_AFTER_MS) return Promise.resolve(false);
      if (this.failed && Date.now() - this.failed.at < STALE_AFTER_MS) return Promise.resolve(false);
    }
    if (this.inflight?.identity === identity) return this.inflight.promise;
    const promise = this.load(identity).then((changed) => changed || invalidated);
    this.inflight = { identity, promise };
    return promise;
  }

  private async load(identity: string): Promise<boolean> {
    try {
      const reported = await withinRequestLimit(this.deps.source.list());
      if (this.deps.source.identity() !== identity) return false;
      if (reported.length === 0 && !this.deps.source.live) {
        this.recordFailure(identity);
        return false;
      }
      return this.publish(identity, reported);
    } catch {
      this.recordFailure(identity);
      return false;
    } finally {
      if (this.inflight?.identity === identity) this.inflight = null;
    }
  }

  private publish(identity: string, reported: ModelInfo[]): boolean {
    const next = distinctModels(reported.map(({ id, label }) => ({ id, label })));
    let changed = identity !== this.loadedFor || !sameList(this.listed, next);
    this.listed = next;
    this.loadedFor = identity;
    this.loadedAt = Date.now();
    this.failed = null;
    const scope = this.deps.source.scope();
    if (scope !== null) {
      const observed = this.reported?.scope === scope ? this.reported.charsPerToken : undefined;
      const snapshot: CatalogSnapshot = { scope, models: reported, ...(observed ? { charsPerToken: observed } : {}) };
      if (JSON.stringify(snapshot) !== JSON.stringify(this.reported)) {
        this.reported = snapshot;
        this.deps.store?.save(snapshot);
        changed = true;
      }
    }
    return changed;
  }

  private recordFailure(identity: string): void {
    if (this.deps.source.identity() === identity) this.failed = { identity, at: Date.now() };
  }
}

function sameList(a: ListedModel[], b: ListedModel[]): boolean {
  return a.length === b.length && a.every((model, i) => model.id === b[i]!.id && model.label === b[i]!.label);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function readCapabilities(raw: unknown): ModelCapabilities | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { temperature, thinking, effortLevels, thinkingOff, alsoSupportsThinkingBudget, serverWebSearch } = raw as Record<string, unknown>;
  if (typeof temperature !== "boolean" || typeof thinking !== "string" || !THINKING_MODES.includes(thinking)) return undefined;
  if (!isStrings(effortLevels)) return undefined;
  return {
    temperature,
    thinking: thinking as ThinkingMode,
    effortLevels,
    ...(thinking === "adaptive" && alsoSupportsThinkingBudget === true ? { alsoSupportsThinkingBudget: true } : {}),
    ...(typeof thinkingOff === "string" && THINKING_OFF.includes(thinkingOff) ? { thinkingOff: thinkingOff as "disabled" | "between_tools" } : {}),
    ...(typeof serverWebSearch === "boolean" ? { serverWebSearch } : {}),
  };
}

function readModel(raw: unknown): ModelInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { id, label, created, contextWindow, maxOutput, capabilities } = raw as Record<string, unknown>;
  if (typeof id !== "string" || id === "" || typeof label !== "string") return null;
  const caps = readCapabilities(capabilities);
  return {
    id,
    label,
    ...(typeof created === "string" ? { created } : {}),
    ...(typeof contextWindow === "number" && contextWindow > 0 ? { contextWindow } : {}),
    ...(typeof maxOutput === "number" && maxOutput > 0 ? { maxOutput } : {}),
    ...(caps ? { capabilities: caps } : {}),
  };
}

function readSnapshot(raw: unknown): CatalogSnapshot | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { scope, models, charsPerToken } = raw as Record<string, unknown>;
  if (typeof scope !== "string" || !Array.isArray(models)) return null;
  const ratios = Object.entries(typeof charsPerToken === "object" && charsPerToken !== null ? charsPerToken : {})
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > 0);
  return {
    scope,
    models: models.map(readModel).filter((model): model is ModelInfo => model !== null),
    ...(ratios.length ? { charsPerToken: Object.fromEntries(ratios) } : {}),
  };
}
