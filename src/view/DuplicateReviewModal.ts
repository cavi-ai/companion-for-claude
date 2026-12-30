import { App, Modal, Setting } from "obsidian";
import { keeperRename, type DuplicateGroup, type DuplicateReason } from "../sources/duplicates";

const REASON_LABEL: Record<DuplicateReason, string> = {
  "same source": "same source URL",
  "same title": "same title",
  "same content": "same content",
};

/**
 * Review gate for duplicate notes: every copy starts checked to move to trash,
 * the kept note is never trashed. Keep all leaves the vault untouched.
 */
export class DuplicateReviewModal extends Modal {
  private decided = false;

  constructor(
    app: App,
    private groups: DuplicateGroup[],
    private onDone: (accepted: DuplicateGroup[] | null) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    const count = this.groups.reduce((total, group) => total + group.duplicates.length, 0);
    this.titleEl.setText(`${count} duplicate note${count === 1 ? "" : "s"}`);
    const { contentEl } = this;
    contentEl.addClass("cc-organize-review");
    contentEl.addClass("cc-duplicate-review");
    contentEl.createDiv({ cls: "cc-organize-unresolved", text: "Checked copies move to trash. Each kept note stays." });

    const checks: Array<{ path: string; el: HTMLInputElement }> = [];
    for (const group of this.groups) {
      const reason = group.reason === "mixed" ? "with matching sources, titles, or content" : `with the ${REASON_LABEL[group.reason]}`;
      contentEl.createDiv({ cls: "cc-organize-group-heading", text: `${group.duplicates.length + 1} notes ${reason}` });
      const keep = contentEl.createDiv({ cls: "cc-organize-row cc-duplicate-keep" });
      const keepText = keep.createSpan({ cls: "cc-organize-text" });
      keepText.createSpan({ cls: "cc-organize-from", text: `Keep ${group.keep}` });
      const rename = keeperRename(group.keep, (path) => !group.duplicates.includes(path));
      const renamePreview = rename ? keepText.createSpan({ cls: "cc-organize-to", text: `→ ${rename}` }) : undefined;
      for (const path of group.duplicates) {
        const row = contentEl.createEl("label", { cls: "cc-organize-row" });
        const check = row.createEl("input", { attr: { type: "checkbox" } });
        check.checked = true;
        checks.push({ path, el: check });
        if (renamePreview && path === rename) {
          check.addEventListener("change", () => renamePreview.toggle(check.checked));
        }
        row.createSpan({ cls: "cc-organize-text" }).createSpan({ cls: "cc-organize-from", text: path });
      }
    }

    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Keep all").onClick(() => this.finish(null)))
      .addButton((b) =>
        b
          .setButtonText("Move selected to trash")
          .setDestructive()
          .onClick(() => {
            const selected = new Set(checks.filter(({ el }) => el.checked).map(({ path }) => path));
            this.finish(this.groups
              .map((group) => ({ ...group, duplicates: group.duplicates.filter((path) => selected.has(path)) }))
              .filter((group) => group.duplicates.length > 0));
          }),
      );
  }

  private finish(accepted: DuplicateGroup[] | null): void {
    this.decided = true;
    this.onDone(accepted);
    this.close();
  }

  override onClose(): void {
    if (!this.decided) this.onDone(null);
  }
}
