import { FuzzySuggestModal, type FuzzyMatch, type App } from "obsidian";
import type { HostSession } from "../memory/sessions";

/** Fuzzy picker over this vault's agent sessions, newest first. */
export class SessionPicker extends FuzzySuggestModal<HostSession> {
  constructor(
    app: App,
    private sessions: HostSession[],
    private onChoose: (session: HostSession) => void,
  ) {
    super(app);
    this.setPlaceholder(
      sessions.length ? "Capture an agent session…" : "No sessions found for this vault",
    );
    this.setInstructions([
      { command: "↑↓", purpose: "navigate" },
      { command: "↵", purpose: "capture" },
      { command: "esc", purpose: "dismiss" },
    ]);
  }

  override getItems(): HostSession[] {
    return this.sessions;
  }

  override getItemText(item: HostSession): string {
    return `${item.preview} ${item.host} ${item.gitBranch ?? ""}`;
  }

  override renderSuggestion(match: FuzzyMatch<HostSession>, el: HTMLElement): void {
    const s = match.item;
    el.addClass("cc-conv-suggestion");
    el.createDiv({ cls: "cc-conv-title", text: s.preview });
    const when = s.startedAt ? s.startedAt.slice(0, 10) : "";
    const meta = [s.host, when, s.gitBranch, s.model].filter(Boolean).join(" · ");
    el.createDiv({ cls: "cc-conv-meta", text: meta });
  }

  override onChooseItem(item: HostSession): void {
    this.onChoose(item);
  }
}
