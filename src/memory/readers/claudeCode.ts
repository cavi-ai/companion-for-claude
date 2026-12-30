// Sessions recorded by Claude Code: one JSONL transcript per session under its projects folder.

import { listSessionsForVault, type SessionFiles, type SessionReader } from "../sessions";
import { digestTranscript } from "../transcript";

export function claudeCodeSessionReader(files: SessionFiles, projectsRoot: string): SessionReader {
  return {
    list: (vaultPath) => listSessionsForVault(files, vaultPath, projectsRoot),
    async read(session) {
      if (!session.path) throw new Error("This Claude Code session has no file to read.");
      return digestTranscript(await files.read(session.path));
    },
  };
}
