import { readFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync, strToU8 } from "fflate";
import ts from "typescript";
import z85 from "../src/z85.json" with { type: "json" };

const assetNames = new Map([
  ["vaultCli.ts", ["COMPANION_VAULT_CLI_SOURCE"]],
  ["desktopExtension.ts", ["PROXY_SOURCE"]],
  ["bridgeClientSource.ts", ["BRIDGE_LOOPBACK_CHECK_SOURCE", "BRIDGE_PARSE_MESSAGES_SOURCE", "BRIDGE_LAUNCH_OBSIDIAN_SOURCE"]],
  ["chapterMap.ts", ["CSS", "SCRIPT"]],
  ["datasetExplorer.ts", ["CSS", "SCRIPT"]],
  ["argumentMap.ts", ["CSS"]],
  ["page.ts", ["BASE_CSS"]],
]);

export function encodeBytes(bytes) {
  // The last Z85 group is padded with zero bytes. The decoder receives the true length.
  const padded = Buffer.alloc(Math.ceil(bytes.length / 4) * 4);
  padded.set(bytes);
  const groups = [];
  for (let offset = 0; offset < padded.length; offset += 4) {
    let word = padded.readUInt32BE(offset);
    let group = "";
    for (let digit = 0; digit < 5; digit++) {
      group = z85.alphabet[word % 85] + group;
      word = Math.floor(word / 85);
    }
    groups.push(group);
  }
  return groups.join("");
}

function compressedText(raw) {
  if (raw.length < 256) return JSON.stringify(raw);
  const gzip = gzipSync(strToU8(raw), { level: 9, mtime: 0 });
  return `inflateEmbeddedText(${JSON.stringify(encodeBytes(gzip))}, ${gzip.length})`;
}

function compressedTemplate(file, initializer) {
  if (ts.isNoSubstitutionTemplateLiteral(initializer)) return compressedText(initializer.text);
  if (!ts.isTaggedTemplateExpression(initializer) || initializer.tag.getText(file) !== "String.raw") {
    throw new Error(`Expected a static template or String.raw in ${file.fileName}`);
  }
  // Preserve the original interpolation expressions and their evaluation order.
  const { template } = initializer;
  const scriptPart = (part) => compressedText(part.rawText ?? part.text);
  const interpolate = (expression) => "${" + expression + "}";
  const parts = ts.isTemplateExpression(template)
    ? [interpolate(scriptPart(template.head)), ...template.templateSpans.flatMap(({ expression, literal }) => [
      interpolate(expression.getText(file)), interpolate(scriptPart(literal)),
    ])]
    : [interpolate(scriptPart(template))];
  return "`" + parts.join("") + "`";
}

function compressAssets(source, filename) {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const pending = new Set(assetNames.get(path.basename(filename)));
  const declarations = file.statements.filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations]);
  // Replace from the end so earlier source offsets stay valid.
  for (const { name, initializer } of declarations.reverse()) {
    if (!initializer || !ts.isIdentifier(name) || !pending.delete(name.text)) continue;
    source = source.slice(0, initializer.getStart(file)) + compressedTemplate(file, initializer) + source.slice(initializer.end);
  }
  if (pending.size) throw new Error(`Missing embedded asset ${[...pending].join(", ")} in ${filename}`);
  return 'import { inflateEmbeddedText } from "../embeddedText";\n' + source;
}

export function compressedEmbeddedAssets() {
  return {
    name: "compressed-embedded-assets",
    setup(build) {
      build.onLoad({ filter: /[/\\](?:vaultCli|desktopExtension|bridgeClientSource|living[/\\](?:chapterMap|datasetExplorer|argumentMap|page))\.ts$/ }, async ({ path: filename }) => ({
        contents: compressAssets(await readFile(filename, "utf8"), filename),
        loader: "ts",
        resolveDir: path.dirname(filename),
      }));
      build.onLoad({ filter: /[/\\]embed-worker\.txt\.gz$/ }, async ({ path: filename }) => {
        const bytes = await readFile(filename);
        return {
          contents: `export const byteLength = ${bytes.length};\nexport default ${JSON.stringify(encodeBytes(bytes))};`,
          loader: "js",
        };
      });
    },
  };
}
