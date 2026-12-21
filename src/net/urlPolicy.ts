export type EndpointClassification = "loopback" | "wildcard-local" | "lan" | "remote" | "invalid";

const INVALID_ENDPOINT_DISPLAY = "(invalid endpoint)";

function validEndpoint(url: string): URL | null {
  try {
    const raw = url.trim();
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const authorityStart = raw.indexOf("://") + 3;
    const authorityEndMatch = raw.slice(authorityStart).search(/[/?#]/);
    const authorityEnd = authorityEndMatch < 0 ? raw.length : authorityStart + authorityEndMatch;
    const authority = raw.slice(authorityStart, authorityEnd);
    // URL normalizes empty userinfo/query/fragment markers away, so inspect the
    // literal input too: all of them are forbidden even when their value is empty.
    if (!parsed.hostname || authority.includes("@") || raw.includes("?") || raw.includes("#")) return null;
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!hostname.includes(":")) {
      const labels = hostname.split(".");
      if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))) return null;
    }
    return parsed;
  } catch (e) {
    console.debug("Claude Companion: endpoint URL parse failed", e);
    return null;
  }
}

export function sanitizeEndpointForDisplay(endpoint: string): string {
  const raw = endpoint.trim();
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return INVALID_ENDPOINT_DISPLAY;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    const sanitized = `${parsed.protocol}//${parsed.host}${path}`;
    return validEndpoint(sanitized) ? sanitized : INVALID_ENDPOINT_DISPLAY;
  } catch (e) {
    console.debug("Claude Companion: endpoint sanitize URL parse failed", e);
    return INVALID_ENDPOINT_DISPLAY;
  }
}

function isLanIpv4(first: number, second: number): boolean {
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254);
}

function parseIpv6Hextets(hostname: string): number[] | null {
  if (!hostname.includes(":")) return null;
  const split = hostname.split("::");
  if (split.length > 2) return null;
  const left = split[0] ? split[0].split(":") : [];
  const right = split.length === 2 && split[1] ? split[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (split.length === 1 && missing !== 0)) return null;
  const parts = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (parts.length !== 8 || parts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) return null;
  return parts.map((part) => Number.parseInt(part, 16));
}

function extractIpv4Octets(hostname: string): [number, number, number, number] | null {
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((part) => part > 255)) return null;
    return [octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0];
  }
  const values = parseIpv6Hextets(hostname);
  if (!values) return null;
  const compatible = values.slice(0, 6).every((part) => part === 0);
  const mapped = values.slice(0, 5).every((part) => part === 0) && values[5] === 0xffff;
  if (!compatible && !mapped) return null;
  const high = values[6] ?? 0;
  const low = values[7] ?? 0;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff];
}

function isReservedOrNonPublicIpv4(first: number, second: number): boolean {
  return first === 0 ||
    (first === 100 && second >= 64 && second <= 127) ||
    first >= 224;
}

function embeddedIpv4Class(hostname: string): "loopback" | "wildcard-local" | "lan" | null {
  const values = parseIpv6Hextets(hostname);
  if (!values) return null;
  const compatible = values.slice(0, 6).every((part) => part === 0);
  const mapped = values.slice(0, 5).every((part) => part === 0) && values[5] === 0xffff;
  if (!compatible && !mapped) return null;
  const high = values[6] ?? 0;
  const low = values[7] ?? 0;
  const first = high >> 8;
  const second = high & 0xff;
  const third = low >> 8;
  const fourth = low & 0xff;
  if (compatible && first === 0 && second === 0 && third === 0 && fourth === 1) return "loopback";
  if (first === 127) return "loopback";
  if (first === 0 && second === 0 && third === 0 && fourth === 0) return "wildcard-local";
  if ((mapped || compatible) && isLanIpv4(first, second)) return "lan";
  return null;
}

export function classifyEndpoint(url: string): EndpointClassification {
  const parsed = validEndpoint(url);
  if (!parsed) return "invalid";
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  // This is intentionally lexical: an Obsidian mobile WebView cannot prove
  // arbitrary DNS resolution or rebinding synchronously. Keep ordinary LAN
  // hostnames usable, while covering the standard/common local aliases.
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "localhost.localdomain" ||
    hostname === "ip6-localhost" ||
    hostname === "ip6-loopback" ||
    hostname === "::1" ||
    /^127(?:\.|$)/.test(hostname)
  ) {
    return "loopback";
  }
  if (hostname === "0.0.0.0" || hostname === "::" || hostname === "::0") return "wildcard-local";
  const embedded = embeddedIpv4Class(hostname);
  if (embedded) return embedded;

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((part) => part > 255)) return "invalid";
    const [first = 0, second = 0] = octets;
    if (isLanIpv4(first, second)) return "lan";
  }
  return "remote";
}

/** Strict: loopback, wildcard or private-range only when the host is `localhost` or an IP literal, never a name. */
export function isLiteralLocalEndpoint(url: string): boolean {
  const kind = classifyEndpoint(url);
  if (kind !== "loopback" && kind !== "wildcard-local" && kind !== "lan") return false;
  const parsed = validEndpoint(url);
  if (!parsed) return false;
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.includes(":") ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)
  );
}

/** Return an absolute web URL, or omit values that must never cross into imports or DOM anchors. */
export function safeWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch (e) {
    console.debug("Claude Companion: safe URL parse failed", e);
    return undefined;
  }
}

function isNonPublicIpv6(hostname: string): boolean {
  if (!hostname.includes(":")) return false;
  const firstHextet = hostname.split(":", 1)[0] ?? "";
  if (!/^[0-9a-f]{1,4}$/i.test(firstHextet)) return false;
  const value = Number.parseInt(firstHextet, 16);
  // ULA (fc00::/7), link-local (fe80::/10), and multicast (ff00::/8)
  return (value & 0xfe00) === 0xfc00 || (value & 0xffc0) === 0xfe80 || (value & 0xff00) === 0xff00;
}

/** Return an absolute public http(s) URL, rejecting userinfo, loopback, wildcard, LAN, reserved/multicast, CGNAT, .local/.internal, and IPv6 ULA/link-local/multicast hosts. */
export function safePublicWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const raw = value.trim();
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const authorityStart = raw.indexOf("://");
    if (authorityStart < 0) return undefined;
    const afterScheme = raw.slice(authorityStart + 3);
    const authorityEndMatch = afterScheme.search(/[/?#]/);
    const authority = authorityEndMatch < 0 ? afterScheme : afterScheme.slice(0, authorityEndMatch);
    // URL normalizes empty userinfo away, so inspect raw authority as well.
    if (authority.includes("@") || url.username !== "" || url.password !== "") return undefined;
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!hostname) return undefined;
    // Classify only scheme + host so legitimate query strings and fragments pass.
    const classification = classifyEndpoint(`${url.protocol}//${url.host}`);
    if (classification !== "remote") return undefined;
    const octets = extractIpv4Octets(hostname);
    if (octets && isReservedOrNonPublicIpv4(octets[0], octets[1])) return undefined;
    if (hostname.endsWith(".local") || hostname.endsWith(".internal")) return undefined;
    if (isNonPublicIpv6(hostname)) return undefined;
    return url.toString();
  } catch (e) {
    console.debug("Claude Companion: safe public URL parse failed", e);
    return undefined;
  }
}
