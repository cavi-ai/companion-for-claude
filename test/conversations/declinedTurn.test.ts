import { describe, expect, it } from "vitest";
import { historyHasMedia, loadHistoryMedia, projectRequestMessages } from "../../src/chat/mediaHistory";
import { appendAssistantMessage } from "../../src/chat/turnStart";
import { ConversationsController } from "../../src/conversations/controller";
import { distillInput } from "../../src/conversations/distill";
import { emptyState, fromPersisted, newConversation, saveConversation, transcriptText, type ConversationState } from "../../src/conversations/store";
import type { ActivityStore } from "../../src/activity/store";
import type { ChatMessage, PluginSettings } from "../../src/types";

const refusal = { category: "cyber", explanation: "Declined." };
const answered: ChatMessage[] = [{ role: "user", content: "First" }, { role: "assistant", content: "Answer" }];
const declined: ChatMessage[] = [{ role: "user", content: "Declined question" }, { role: "assistant", content: "Partial", refusal }];
const next: ChatMessage = { role: "user", content: "Next" };

function harness(messages: ChatMessage[]) {
  let state: ConversationState = saveConversation(emptyState(), { ...newConversation("c1", 1), messages }, 0);
  const controller = new ConversationsController({
    state: { get: () => state, set: (value) => { state = value; } },
    persist: async () => undefined,
    activity: () => ({ start: () => undefined, update: () => undefined, dismiss: () => undefined }) as unknown as ActivityStore,
    settings: () => ({ maxConversations: 0 }) as PluginSettings,
  });
  const reloaded = () => fromPersisted(JSON.parse(JSON.stringify(state))).conversations[0]!;
  return { controller, reloaded };
}
const turnInput = { backend: "claude", model: "m", mode: "ask" as const };

describe("a declined turn", () => {
  it("is left out of the next request together with its question", () => {
    expect(projectRequestMessages([...answered, ...declined, next], new Map(), [], "")).toEqual([
      { role: "user", content: "First" },
      { role: "assistant", content: "Answer" },
      { role: "user", content: "Next" },
    ]);
  });

  it("leaves the latest answered artifact whole for a follow-up", () => {
    const artifact = "```claude-html\n<html></html>\n```";
    const sent = projectRequestMessages([{ role: "user", content: "Draw" }, { role: "assistant", content: artifact }, ...declined, next], new Map(), [], "");
    expect(sent[1]?.content).toBe(artifact);
  });

  it("is left out of a CLI transcript and a distilled note", () => {
    expect(transcriptText([...answered, ...declined])).not.toMatch(/Declined question|Partial/);
    expect(distillInput([...answered, ...declined]).text).not.toMatch(/Declined question|Partial/);
  });

  it("does not load its attachments again", async () => {
    const withMedia: ChatMessage[] = [{ ...declined[0]!, media: [{ label: "Chart.png", kind: "image", mime: "image/png", path: "Chart.png" }] }, declined[1]!];
    expect(historyHasMedia(withMedia)).toBe(false);
    expect(await loadHistoryMedia(withMedia, async () => { throw new Error("must not load"); })).toEqual(new Map());
  });

  it.each(["Partial", ""])("stays in the saved conversation with its refusal when the reply is %j", async (text) => {
    const { controller, reloaded } = harness(answered);
    const question: ChatMessage[] = [...answered, declined[0]!];
    const turn = await controller.beginTurn("c1", question, turnInput);
    await controller.completeTurn("c1", turn.turnId, appendAssistantMessage(question, { text, trace: [], refusal }));
    expect(reloaded().messages.slice(2)).toEqual([declined[0], { role: "assistant", content: text, refusal }]);
    expect(projectRequestMessages([...reloaded().messages, next], new Map(), [], "").at(-1)).toEqual({ role: "user", content: "Next" });
  });

  it("does not replace an answer when a regeneration is declined", async () => {
    const { controller, reloaded } = harness(answered);
    const turn = await controller.beginTurn("c1", [answered[0]!], { ...turnInput, regenerating: true });
    await controller.completeTurn("c1", turn.turnId, appendAssistantMessage([answered[0]!], { text: "Partial", trace: [], refusal }));
    expect(reloaded().messages).toEqual(answered);
    expect(reloaded().activeTurn?.error).toBe("The model declined this request (category: cyber). Declined.");
  });

  it("is replaced by the answer a regeneration gets", async () => {
    const { controller, reloaded } = harness(declined);
    const turn = await controller.beginTurn("c1", [declined[0]!], { ...turnInput, regenerating: true });
    const answer: ChatMessage[] = [declined[0]!, { role: "assistant", content: "Now answered" }];
    await controller.completeTurn("c1", turn.turnId, answer);
    expect(reloaded().messages).toEqual(answer);
  });
});
