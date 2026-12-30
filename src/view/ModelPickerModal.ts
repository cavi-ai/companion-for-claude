import { Modal, setIcon, type App } from "obsidian";
import { type ModelChoiceGroup, ModelCatalogSource } from "./chat/modelCatalog";

/** Grouped route picker; discovery adds rows without replacing the focused control. */
export class ModelPickerModal extends Modal {
  private opened = false;
  private input!: HTMLInputElement;
  private list!: HTMLElement;
  private empty!: HTMLElement;
  private status!: HTMLElement;
  private groups = new Map<string, { section: HTMLElement; heading: HTMLElement; options: HTMLElement }>();
  private rows = new Map<string, { button: HTMLButtonElement; label: HTMLElement; check: HTMLElement; search: string }>();

  constructor(app: App, private source: ModelCatalogSource, private choose: (value: string) => void, private configure: () => void) { super(app); }

  override onOpen(): void {
    this.opened = true;
    this.titleEl.setText("Choose model");
    this.modalEl.addClass("cc-model-picker");
    this.contentEl.addClass("cc-model-picker-content");
    this.input = this.contentEl.createEl("input", { cls: "cc-model-search", attr: { type: "search", placeholder: "Search models or backends…", "aria-label": "Search models or backends" } });
    this.list = this.contentEl.createDiv({ cls: "cc-model-groups" });
    this.empty = this.list.createDiv({ cls: "cc-model-group-title", text: "No matching models", attr: { role: "status" } });
    this.status = this.contentEl.createDiv({ cls: "cc-model-discovery-status", attr: { role: "status" } });
    this.input.addEventListener("input", () => this.filter());
    const visibleButtons = () => [...this.list.querySelectorAll("button")].filter(button => !button.hidden);
    this.input.addEventListener("keydown", event => {
      const visible = visibleButtons();
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        visible[event.key === "ArrowDown" ? 0 : visible.length - 1]?.focus();
      } else if (event.key === "Enter" && visible[0]) {
        event.preventDefault();
        const value = visible[0].getAttribute("data-model-value")!;
        this.close();
        this.choose(value);
      }
    });
    this.list.addEventListener("keydown", event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const buttons = visibleButtons();
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      if (index < 0) return;
      event.preventDefault();
      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    });
    const configure = this.contentEl.createEl("button", { cls: "cc-model-configure", text: "Configure models…" });
    configure.addEventListener("click", () => { this.close(); this.configure(); });
    this.renderCatalog(this.source.snapshot());
    this.input.focus();
    void this.source.refresh(groups => this.renderCatalog(groups), () => {
      this.status.setText("Some models could not be refreshed. Your configured models are available.");
    });
  }

  renderCatalog(groups: ModelChoiceGroup[]): void {
    if (!this.opened) return;
    const values = new Set<string>();
    const selected = this.source.selected();
    let movedFocus: HTMLButtonElement | null = null;
    for (const group of groups) {
      let container = this.groups.get(group.backend);
      if (!container) {
        const section = this.list.createEl("section", { cls: "cc-model-group", attr: { "data-backend": group.backend } });
        const heading = section.createEl("h3", { cls: "cc-model-group-title" });
        container = { section, heading, options: section.createDiv({ cls: "cc-model-options" }) };
        this.groups.set(group.backend, container);
      }
      container.heading.setText(group.label);
      container.section.setAttr("aria-label", group.label);
      for (const choice of group.choices) {
        values.add(choice.value);
        let row = this.rows.get(choice.value);
        if (!row) {
          const button = container.options.createEl("button", { cls: "cc-model-option", attr: { type: "button", "data-model-value": choice.value } });
          const label = button.createSpan({ cls: "cc-model-option-label" });
          const check = button.createSpan({ cls: "cc-model-option-check", attr: { "aria-hidden": "true" } });
          setIcon(check, "check");
          row = { button, label, check, search: "" };
          this.rows.set(choice.value, row);
          button.addEventListener("click", () => { this.close(); this.choose(choice.value); });
        } else if (row.button.parentElement !== container.options) {
          if (row.button.ownerDocument.activeElement === row.button) movedFocus = row.button;
          container.options.appendChild(row.button);
        }
        row.label.setText(choice.label);
        row.search = (group.backend === "claude-routes" ? choice.label : `${group.label} ${choice.label} ${choice.value}`).toLocaleLowerCase();
        row.button.setAttr("aria-pressed", String(choice.value === selected));
        row.button.toggleClass("is-selected", choice.value === selected);
        row.check.hidden = choice.value !== selected;
      }
    }
    for (const [value, row] of this.rows) {
      if (values.has(value)) continue;
      const focused = row.button.ownerDocument.activeElement === row.button;
      row.button.remove();
      this.rows.delete(value);
      if (focused) this.input.focus();
    }
    this.filter();
    if (movedFocus) (movedFocus.hidden ? this.input : movedFocus).focus();
  }

  private filter(): void {
    const query = this.input.value.trim().toLocaleLowerCase();
    for (const row of this.rows.values()) row.button.hidden = !!query && !row.search.includes(query);
    for (const { section, options } of this.groups.values()) section.hidden = ![...options.children].some(child => !(child as HTMLElement).hidden);
    this.empty.hidden = [...this.rows.values()].some(row => !row.button.hidden);
  }

  override onClose(): void {
    this.opened = false;
    this.source.dispose();
    this.rows.clear();
    this.groups.clear();
    this.contentEl.empty();
  }
}
