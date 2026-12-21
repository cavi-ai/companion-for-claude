import type { DataAdapter } from "obsidian";

export const NATIVE_CAPTURE_PROFILE = ".companion-capture.json";

/** Small, credential-free destination profile consumed by the native share target. */
export function nativeCaptureProfile(inboxFolder: string): string {
  const folder = inboxFolder.replace(/\/+$/, "");
  const enabled = !!folder && !folder.includes("\\") && !/[\p{Cc}\p{Cf}]/u.test(folder)
    && folder.split("/").every((part) => !!part && !part.startsWith("."));
  return JSON.stringify({ version: 1, enabled, inboxFolder: enabled ? folder : "Clippings" }) + "\n";
}

/** Serialize updates so a slower settings save cannot restore an older destination. */
export class NativeCaptureProfile {
  private tail: Promise<void> = Promise.resolve();
  private active = true;
  constructor(private adapter: Pick<DataAdapter, "exists" | "read" | "write">) {}
  publish(folder: string): Promise<void> {
    const content = nativeCaptureProfile(folder);
    const operation = this.tail.then(async () => {
      if (!this.active) return;
      if (await this.adapter.exists(NATIVE_CAPTURE_PROFILE) && await this.adapter.read(NATIVE_CAPTURE_PROFILE) === content) return;
      if (this.active) await this.adapter.write(NATIVE_CAPTURE_PROFILE, content);
    });
    this.tail = operation.catch(() => {});
    return operation;
  }
  dispose(): void { this.active = false; }
}
