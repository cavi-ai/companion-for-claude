import { afterEach, describe, it, expect } from "vitest";
import { defaultChatControls, knobVisibility, shapeRequest, type ChatControls } from "../src/claude/chatControls";
import { AnthropicProvider } from "../src/providers/anthropic";
import { parseModelList } from "../src/claude/modelList";
import type { AuthMode } from "../src/providers/auth";
import { capsOf } from "./fakes/modelsApi";

const ctl = (over: Partial<ChatControls>): ChatControls => ({ ...defaultChatControls("claude-opus-4-8"), ...over });
/** Shape a request with the fields the Models API reports for the selected model. */
const shape = (over: Partial<ChatControls>, fallbackMaxTokens = 4096) => {
  const controls = ctl(over);
  return shapeRequest(controls, fallbackMaxTokens, capsOf(controls.model));
};

describe("progress notes in agent mode", () => {
  /** A recorded `GET /v1/models` entry, cut to the fields the plugin reads. */
  const recorded = {
    data: [{
      type: "model", id: "claude-opus-5-6", display_name: "Claude Opus 5.6", created_at: "2026-01-01T00:00:00Z", max_input_tokens: 1_000_000, max_tokens: 128_000,
      capabilities: {
        effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: true }, max: { supported: true } },
        thinking: { supported: true, types: { adaptive: { supported: true }, between_tools: { supported: false }, disabled: { supported: false }, enabled: { supported: false } } },
      },
    }],
    has_more: false,
  };
  const caps = parseModelList(recorded)[0]!.capabilities!;
  const agentShape = (over: Partial<ChatControls>, progressNotes = true) => shapeRequest(ctl({ model: "claude-opus-5-6", ...over }), 4096, caps, { progressNotes });

  const realFetch = window.fetch;
  afterEach(() => { window.fetch = realFetch; });
  async function sent(shape: ReturnType<typeof shapeRequest>, mode: AuthMode = "apiKey") {
    const calls: Array<{ body: { thinking?: unknown }; beta: string | undefined }> = [];
    window.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls.push({ body: JSON.parse(init?.body as string) as { thinking?: unknown }, beta: (init?.headers as Record<string, string>)["anthropic-beta"] });
      return new Response("", { status: 200 });
    }) as typeof window.fetch;
    const stream = async (_url: string, headers: Record<string, string>, body: string) => {
      calls.push({ body: JSON.parse(body) as { thinking?: unknown }, beta: headers["anthropic-beta"] });
      return { status: 200, errorBody: "" };
    };
    const provider = new AnthropicProvider({ mode, apiKey: "sk-ant-api-test", oauthToken: "sk-ant-oat-test", baseUrl: "" }, { capabilities: () => caps, streamTransport: { stream } });
    await provider.stream({ system: "s", messages: [{ role: "user", content: "hi" }], model: "claude-opus-5-6", tools: [], ...shape }, { onText: () => undefined });
    return calls[0]!;
  }

  it("asks for updates with their beta when the setting is on", async () => {
    const { body, beta } = await sent(agentShape({}));
    expect(body.thinking).toEqual({ type: "adaptive", display: "updates" });
    expect(beta?.split(",")).toContain("thinking-display-updates-2026-08-18");
  });

  it("sends the beta next to the OAuth one", async () => {
    const { beta } = await sent(agentShape({}), "oauthToken");
    expect(beta?.split(",")).toEqual(expect.arrayContaining(["oauth-2025-04-20", "thinking-display-updates-2026-08-18"]));
  });

  it("keeps summarized reasoning when the user shows it", async () => {
    const { body, beta } = await sent(agentShape({ thinking: true, showThinking: true }));
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(beta).toBeUndefined();
  });

  it("sends neither with the setting off", async () => {
    const { body, beta } = await sent(agentShape({ thinking: true, showThinking: false }, false));
    expect(body.thinking).toEqual({ type: "adaptive", display: "omitted" });
    expect(beta).toBeUndefined();
  });

  it("leaves thinking off where the user turned it off", () => {
    expect(shapeRequest(ctl({ model: "claude-haiku-5-5", thinking: false }), 4096, capsOf("claude-haiku-5-5"), { progressNotes: true }).thinking).toEqual({ type: "disabled" });
  });
});

describe("shapeRequest — max tokens", () => {
  it("uses the per-message override when set, else the fallback", () => {
    expect(shape({ model: "claude-sonnet-4-6", maxTokens: 9000 }).maxTokens).toBe(9000);
    expect(shape({ model: "claude-sonnet-4-6", maxTokens: null }).maxTokens).toBe(4096);
  });
});

describe("shapeRequest — thinking", () => {
  it("adaptive model + thinking on → adaptive + summarized display", () => {
    const s = shape({ model: "claude-opus-4-8", thinking: true, showThinking: true });
    expect(s.thinking).toEqual({ type: "adaptive" });
    expect(s.thinkingDisplay).toBe("summarized");
  });
  it("adaptive model + thinking on + showThinking off → omitted display", () => {
    const s = shape({ model: "claude-opus-4-8", thinking: true, showThinking: false });
    expect(s.thinkingDisplay).toBe("omitted");
  });
  it("adaptive model + thinking off → explicitly disabled", () => {
    const s = shape({ model: "claude-sonnet-4-6", thinking: false });
    expect(s.thinking).toEqual({ type: "disabled" });
  });
  it("Sonnet 5.5 + thinking off → bare between_tools, effort clamped to high", () => {
    const s = shape({ model: "claude-sonnet-5-5", thinking: false, showThinking: true, effort: "max" });
    expect(s.thinking).toEqual({ type: "between_tools" });
    expect(s.thinkingDisplay).toBeUndefined();
    expect(s.outputConfig).toEqual({ effort: "high" });
  });
  it("Sonnet 5.5 + thinking on keeps max effort", () => {
    const s = shape({ model: "claude-sonnet-5-5", thinking: true, effort: "max" });
    expect(s.thinking).toEqual({ type: "adaptive" });
    expect(s.outputConfig).toEqual({ effort: "max" });
  });
  it("Haiku 5.5 + thinking on → adaptive with the requested effort, no temperature", () => {
    const s = shape({ model: "claude-haiku-5-5", thinking: true, effort: "xhigh", temperature: 0.3 });
    expect(s.thinking).toEqual({ type: "adaptive" });
    expect(s.outputConfig).toEqual({ effort: "xhigh" });
    expect(s.temperature).toBeUndefined();
  });
  it("Haiku 5.5 + thinking off → disabled, effort clamped to high, no temperature", () => {
    const s = shape({ model: "claude-haiku-5-5", thinking: false, effort: "max", temperature: 0.3 });
    expect(s.thinking).toEqual({ type: "disabled" });
    expect(s.outputConfig).toEqual({ effort: "high" });
    expect(s.temperature).toBeUndefined();
  });
  it("always-thinking model + thinking off → no thinking field (disabled would 400), effort still sent", () => {
    for (const model of ["claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-1"]) {
      const s = shape({ model, thinking: false, effort: "medium" });
      expect(s.thinking).toBeUndefined();
      expect(s.outputConfig).toEqual({ effort: "medium" });
    }
  });
  it("always-thinking model keeps xhigh effort with the Think toggle off", () => {
    expect(shape({ model: "claude-opus-5-5", thinking: false, effort: "xhigh" }).outputConfig).toEqual({ effort: "xhigh" });
  });
  it("always-thinking model + show reasoning → adaptive with summarized display", () => {
    const s = shape({ model: "claude-fable-5-1", thinking: true, showThinking: true });
    expect(s.thinking).toEqual({ type: "adaptive" });
    expect(s.thinkingDisplay).toBe("summarized");
  });
  it("budget model + thinking on → enabled with budget < max_tokens, ≥ 1024", () => {
    const s = shape({ model: "claude-sonnet-4-5", thinking: true, maxTokens: 8000 });
    expect(s.thinking?.type).toBe("enabled");
    const b = (s.thinking as { budget_tokens: number }).budget_tokens;
    expect(b).toBeGreaterThanOrEqual(1024);
    expect(b).toBeLessThan(8000);
  });
  it("budget model at the floor → budget still < max_tokens", () => {
    const b = (shape({ model: "claude-sonnet-4-5", thinking: true, maxTokens: 1025 }).thinking as { budget_tokens: number }).budget_tokens;
    expect(b).toBeGreaterThanOrEqual(1024);
    expect(b).toBeLessThan(1025);
  });
  it("budget model with max_tokens too small → omits thinking instead of sending an invalid budget", () => {
    // budget_tokens must be ≥ 1024 and < max_tokens, so nothing valid fits at ≤ 1024.
    expect(shape({ model: "claude-sonnet-4-5", thinking: true, maxTokens: 1024 }).thinking).toBeUndefined();
    expect(shape({ model: "claude-sonnet-4-5", thinking: true, maxTokens: 512 }).thinking).toBeUndefined();
  });
  it("Haiku 4.5 + thinking on → a token budget and no effort", () => {
    const s = shape({ model: "claude-haiku-4-5", thinking: true, maxTokens: 8000 });
    expect(s.thinking?.type).toBe("enabled");
    expect(s.outputConfig).toBeUndefined();
  });
  it("a model the provider did not report → no thinking, effort or temperature", () => {
    const on = shape({ model: "my-local-llama", thinking: true, effort: "high" });
    expect(on.thinking).toBeUndefined();
    expect(on.outputConfig).toBeUndefined();
    expect(shape({ model: "my-local-llama", thinking: false, temperature: 0.3 }).temperature).toBeUndefined();
  });
});

describe("shapeRequest — effort", () => {
  it("sends the requested effort when the model accepts it", () => {
    expect(shape({ model: "claude-opus-4-8", thinking: true, effort: "max" }).outputConfig).toEqual({ effort: "max" });
    expect(shape({ model: "claude-sonnet-4-6", thinking: true, effort: "max" }).outputConfig).toEqual({ effort: "max" });
  });
  it("replaces a level the model does not accept with high", () => {
    expect(shape({ model: "claude-sonnet-4-6", thinking: true, effort: "xhigh" }).outputConfig).toEqual({ effort: "high" });
  });
  it("clamps to high when thinking is turned off", () => {
    expect(shape({ model: "claude-opus-5", thinking: false, effort: "max" }).outputConfig).toEqual({ effort: "high" });
    expect(shape({ model: "claude-opus-5", thinking: true, effort: "max" }).outputConfig).toEqual({ effort: "max" });
  });
  it("omits effort for models that don't support it", () => {
    expect(shape({ model: "claude-haiku-4-5", effort: "high" }).outputConfig).toBeUndefined();
  });
});

describe("shapeRequest — temperature gating", () => {
  it("sends temperature only when the model accepts it and thinking is off", () => {
    expect(shape({ model: "claude-sonnet-4-6", temperature: 0.3, thinking: false }).temperature).toBe(0.3);
  });
  it("drops temperature on models that reject it (Opus 4.8)", () => {
    expect(shape({ model: "claude-opus-4-8", temperature: 0.3, thinking: false }).temperature).toBeUndefined();
  });
  it("drops temperature on Sonnet 5", () => {
    expect(shape({ model: "claude-sonnet-5", temperature: 0.3, thinking: false }).temperature).toBeUndefined();
  });
  it("drops temperature when thinking is on", () => {
    expect(shape({ model: "claude-sonnet-4-6", temperature: 0.3, thinking: true }).temperature).toBeUndefined();
  });
  it("drops temperature when user left it at default (null)", () => {
    expect(shape({ model: "claude-sonnet-4-6", temperature: null }).temperature).toBeUndefined();
  });
});

describe("knobVisibility", () => {
  const vis = (model: string, thinking: boolean) => knobVisibility(capsOf(model), ctl({ model, thinking }));
  it("adaptive model shows effort and reasoning only while Think is on", () => {
    expect(vis("claude-opus-5", false)).toEqual({ think: true, effort: false, showReasoning: false });
    expect(vis("claude-opus-5", true)).toEqual({ think: true, effort: true, showReasoning: true });
  });
  it("always-thinking model shows effort even with Think off", () => {
    expect(vis("claude-opus-5-5", false)).toEqual({ think: true, effort: true, showReasoning: false });
    expect(vis("claude-fable-5-1", true)).toEqual({ think: true, effort: true, showReasoning: true });
  });
  it("Haiku 5.5 shows Think, and effort and reasoning while Think is on", () => {
    expect(vis("claude-haiku-5-5", false)).toEqual({ think: true, effort: false, showReasoning: false });
    expect(vis("claude-haiku-5-5", true)).toEqual({ think: true, effort: true, showReasoning: true });
  });
  it("Haiku 4.5 shows Think with no effort or reasoning toggle", () => {
    expect(vis("claude-haiku-4-5", true)).toEqual({ think: true, effort: false, showReasoning: false });
  });
  it("model without thinking shows no thinking knobs", () => {
    expect(vis("some-custom-model", true)).toEqual({ think: false, effort: false, showReasoning: false });
  });
});
