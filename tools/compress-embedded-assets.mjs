import { readFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync, strToU8 } from "fflate";
import ts from "typescript";
import z85 from "../src/z85.json" with { type: "json" };

const scriptExports = new Map([
  ["vaultCli.ts", "COMPANION_VAULT_CLI_SOURCE"],
  ["desktopExtension.ts", "PROXY_SOURCE"],
]);

function encodeBytes(bytes) {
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

function scriptPart(part) {
  const raw = part.rawText ?? part.text;
  if (raw.length < 256) return JSON.stringify(raw);
  const gzip = gzipSync(strToU8(raw), { level: 9, mtime: 0 });
  return `inflateEmbeddedText(${JSON.stringify(encodeBytes(gzip))}, ${gzip.length})`;
}

function compressScript(source, filename) {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const name = scriptExports.get(path.basename(filename));
  const declaration = file.statements.filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === name);
  const initializer = declaration?.initializer;
  if (!initializer || !ts.isTaggedTemplateExpression(initializer) || initializer.tag.getText(file) !== "String.raw") {
    throw new Error(`Expected a String.raw template for ${name} in ${filename}`);
  }

  // Preserve the original interpolation expressions and their evaluation order.
  const { template } = initializer;
  const interpolate = (expression) => "${" + expression + "}";
  const parts = ts.isTemplateExpression(template)
    ? [interpolate(scriptPart(template.head)), ...template.templateSpans.flatMap(({ expression, literal }) => [
      interpolate(expression.getText(file)), interpolate(scriptPart(literal)),
    ])]
    : [interpolate(scriptPart(template))];
  return 'import { inflateEmbeddedText } from "../embeddedText";\n' +
    source.slice(0, initializer.getStart(file)) + "`" + parts.join("") + "`" + source.slice(initializer.end);
}

export function compressedEmbeddedAssets() {
  return {
    name: "compressed-embedded-assets",
    setup(build) {
      build.onLoad({ filter: /[/\\](?:vaultCli|desktopExtension)\.ts$/ }, async ({ path: filename }) => ({
        contents: compressScript(await readFile(filename, "utf8"), filename),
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
