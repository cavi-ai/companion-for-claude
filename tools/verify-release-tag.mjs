import { execFileSync } from "node:child_process";

const [version, mode] = process.argv.slice(2);
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? "")) {
  throw new Error("Expected a numeric release version.");
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const head = git("rev-parse", "HEAD");
const tag = "obsidian-v" + version;
const ref = "refs/tags/" + tag;
// ls-remote reports both the tag object and its peeled target for annotated tags.
// A transport or permission error must never look like an unused version.
const result = git("ls-remote", "--tags", "origin", ref, ref + "^{}");
if (!result) {
  if (mode !== "--allow-new") throw new Error(`Missing release tag ${tag} on origin.`);
  console.log("missing");
} else {
  const refs = new Map(result.split("\n").map(line => {
    const [oid, name] = line.split("\t");
    return [name, oid];
  }));
  const target = refs.get(ref + "^{}") ?? refs.get(ref);
  if (!refs.has(ref) || target !== head) {
    throw new Error(`${tag} points to ${target}, but this checkout is ${head}. Rerun the original release commit.`);
  }
  console.log("verified");
}
