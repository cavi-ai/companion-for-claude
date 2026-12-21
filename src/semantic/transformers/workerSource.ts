// The worker bundle inlined gzipped (built by esbuild's first pass — see
// esbuild.config.mjs). Isolated in its own module so nothing test-imported
// ever resolves the .txt artifact.

import workerGz, { byteLength } from "../../../.build/embed-worker.txt.gz";
import { decodeEmbeddedBytes } from "../../embeddedText";
import { inflateWorkerSource } from "../workerText";

let workerSource: string | null = null;

export function createEmbedWorker(): Worker {
  const source = workerSource ??= inflateWorkerSource(decodeEmbeddedBytes(workerGz, byteLength));
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const w = new Worker(url);
  URL.revokeObjectURL(url);
  return w;
}
