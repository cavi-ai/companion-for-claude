import { describe, expect, it, vi } from "vitest";
import { ChatSession } from "../../src/view/chat/chatSession";
import { defaultChatControls } from "../../src/claude/chatControls";
import { CHOSEN_MODEL } from "../fakes/modelCatalogs";

describe("ChatSession", () => {
  it("clears to a fresh conversation: no messages or usage, outside Plan Mode, controls and write grant kept", async () => {
    const chat = new ChatSession({ writes: () => true, setWrites: vi.fn(), save: vi.fn(async () => undefined), notify: vi.fn() });
    const controls = defaultChatControls(CHOSEN_MODEL);
    chat.controls = controls;
    chat.writeGrant = true;
    chat.messages = [{ role: "user", content: "hi" }];
    chat.turn.session = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, requests: [{ input_tokens: 10, output_tokens: 5 }] };
    await chat.mode.change("plan");

    chat.clear();

    expect(chat.messages).toEqual([]);
    expect(chat.turn.session.requests).toEqual([]);
    expect(chat.mode.mode).toBe("act");
    expect(chat.controls).toBe(controls);
    expect(chat.writeGrant).toBe(true);
  });
});
