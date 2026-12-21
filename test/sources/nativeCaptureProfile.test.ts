import { describe, expect, it } from "vitest";
import { NativeCaptureProfile, nativeCaptureProfile, NATIVE_CAPTURE_PROFILE } from "../../src/sources/nativeCaptureProfile";

describe("native capture destination profile", () => {
  it("exports the configured inbox without credentials", () => {
    expect(JSON.parse(nativeCaptureProfile("Sources/Inbox/"))).toEqual({ version: 1, enabled: true, inboxFolder: "Sources/Inbox" });
  });
  it.each(["", "../outside", ".obsidian", "Sources//Inbox", "Sources\\Inbox", "Sources/\u0000Inbox"])("disables unsafe or unset destinations: %j", (folder) => {
    expect(JSON.parse(nativeCaptureProfile(folder)).enabled).toBe(false);
  });
  it("keeps the newest destination when saves overlap", async () => {
    const files = new Map<string, string>();
    const profile = new NativeCaptureProfile({ exists: async (path) => files.has(path), read: async (path) => files.get(path)!, write: async (path, data) => { files.set(path, data); } });
    await Promise.all([profile.publish("Old"), profile.publish("New")]);
    expect(JSON.parse(files.get(NATIVE_CAPTURE_PROFILE)!).inboxFolder).toBe("New");
  });
  it("does not write queued configuration after unload", async () => {
    let writes = 0;
    const profile = new NativeCaptureProfile({ exists: async () => false, read: async () => "", write: async () => { writes++; } });
    const queued = profile.publish("Clippings");
    profile.dispose();
    await queued;
    expect(writes).toBe(0);
  });
});
