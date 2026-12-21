import { gunzipSync, strFromU8 } from "fflate";
import z85 from "./z85.json";

// ZeroMQ's Z85 alphabet uses five JavaScript string-safe characters per four bytes.
export function decodeEmbeddedBytes(encoded: string, byteLength: number): Uint8Array {
  const bytes = new Uint8Array(encoded.length / 5 * 4);
  const digits = new Uint8Array(128);
  for (let i = 0; i < z85.alphabet.length; i++) digits[z85.alphabet.charCodeAt(i)] = i;
  for (let input = 0, output = 0; input < encoded.length; input += 5, output += 4) {
    let word = 0;
    for (let i = 0; i < 5; i++) word = word * 85 + digits[encoded.charCodeAt(input + i)]!;
    bytes[output] = word >>> 24;
    bytes[output + 1] = word >>> 16;
    bytes[output + 2] = word >>> 8;
    bytes[output + 3] = word;
  }
  return bytes.subarray(0, byteLength);
}

export function inflateEmbeddedText(encoded: string, byteLength: number): string {
  return strFromU8(gunzipSync(decodeEmbeddedBytes(encoded, byteLength)));
}
