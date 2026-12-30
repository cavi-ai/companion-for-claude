import { App, FakeElement } from "obsidian";
import { describe, expect, it } from "vitest";
import type { AgentTurnHandlers } from "../../src/agent/loop";
import { ChatTurnService } from "../../src/chat/turnService";
import { DEFAULT_SETTINGS } from "../../src/types";
import { ChatSession } from "../../src/view/chat/chatSession";
import type { TranscriptHost } from "../../src/view/chat/hosts";
import { Transcript, type TranscriptDeps } from "../../src/view/chat/Transcript";

describe("progress notes in the transcript", () => {
  it("stand above the tool call they introduce, for a view that opens late too", () => {
    const chat = new ChatSession({ writes: () => false, setWrites: () => undefined, save: async () => undefined, notify: () => undefined });
    const host = { settings: DEFAULT_SETTINGS, conversations: () => ({ list: () => [] }) } as unknown as TranscriptHost;
    const transcript = new Transcript(new App(), host, chat, { renderMarkdownInto: async () => undefined } as unknown as TranscriptDeps);
    transcript.messagesEl = new FakeElement() as unknown as HTMLElement;
    const service = new ChatTurnService();
    let handlers!: AgentTurnHandlers;
    service.start("c1", {
      turnId: "t1", title: "Turn",
      run: (given) => { handlers = given; return new Promise(() => undefined); },
      completeTurn: async () => undefined, interruptTurn: async () => undefined, registerTurn: () => () => undefined,
    });
    handlers.onProgress?.("Tokens last an hour.");
    const { bubble, body } = transcript.createAssistantBubble();
    const detach = transcript.startTurnRendering("c1", bubble, body, false, service);
    handlers.onToolStart?.({ type: "tool_use", id: "t1", name: "note_read", input: { path: "A.md" } });
    const rows = (bubble as unknown as FakeElement).querySelector(".cc-tool-chips")!.children as unknown as FakeElement[];
    expect(rows.map((row) => row.textContent || row.querySelector("summary")?.textContent)).toEqual(["Tokens last an hour.", "Read note — A"]);
    detach();
    transcript.clearThinkingStatus();
  });
});
