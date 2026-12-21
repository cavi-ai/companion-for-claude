import { describe, expect, it } from "vitest";
import {
  classifyEndpoint,
  isLiteralLocalEndpoint,
  safePublicWebUrl,
  safeWebUrl,
  sanitizeEndpointForDisplay,
  type EndpointClassification,
} from "../../src/net/urlPolicy";

describe("classifyEndpoint", () => {
  it.each<[string, EndpointClassification]>([
    // loopback
    ["http://localhost:11434", "loopback"],
    ["http://localhost.:11434", "loopback"],
    ["http://worker.localhost:11434", "loopback"],
    ["http://localhost.localdomain:11434", "loopback"],
    ["http://ip6-localhost:11434", "loopback"],
    ["http://ip6-loopback:11434", "loopback"],
    ["http://127.0.0.1:11434", "loopback"],
    ["http://127.255.255.254:11434", "loopback"],
    ["http://[::1]:11434", "loopback"],
    // wildcard-local
    ["http://0.0.0.0:11434", "wildcard-local"],
    ["http://[::]:11434", "wildcard-local"],
    ["http://[::0]:11434", "wildcard-local"],
    // LAN / private / link-local IPv4
    ["http://10.0.0.1:11434", "lan"],
    ["http://172.16.0.1:11434", "lan"],
    ["http://172.31.255.255:11434", "lan"],
    ["http://192.168.1.24:11434", "lan"],
    ["http://169.254.169.254", "lan"],
    // adjacent public IPv4 ranges
    ["http://172.15.255.255", "remote"],
    ["http://172.32.0.1", "remote"],
    ["http://192.169.0.1", "remote"],
    ["http://169.255.0.1", "remote"],
    // IPv4-mapped & IPv4-compatible IPv6
    ["http://[::ffff:127.0.0.1]:11434", "loopback"],
    ["http://[::ffff:7f00:1]:11434", "loopback"],
    ["http://[::127.0.0.1]:11434", "loopback"],
    ["http://[::7f00:1]:11434", "loopback"],
    ["http://[::ffff:0.0.0.0]:11434", "wildcard-local"],
    ["http://[::ffff:0:0]:11434", "wildcard-local"],
    ["http://[::ffff:10.0.0.1]:11434", "lan"],
    ["http://[::ffff:172.16.0.1]:11434", "lan"],
    ["http://[::ffff:192.168.1.1]:11434", "lan"],
    ["http://[::ffff:169.254.1.1]:11434", "lan"],
    ["http://[::10.0.0.1]:11434", "lan"],
    ["http://[::169.254.169.254]:11434", "lan"],
    ["http://[0:0:0:0:0:0:0:1]:11434", "loopback"],
    ["http://[::ffff:93.184.216.34]:11434", "remote"],
    // hostnames classified lexically as remote
    ["http://ollama.lan:11434", "remote"],
    ["http://studio.local:1234", "remote"],
    ["http://foo.internal:8080", "remote"],
    ["https://models.example.com", "remote"],
    ["https://models.example.com/v1", "remote"],
    // invalid endpoints (protocol, userinfo, query, fragment, malformed host)
    ["ftp://models.example.com/v1", "invalid"],
    ["http://user:password@models.example.com/v1", "invalid"],
    ["http://@models.example.com/v1", "invalid"],
    ["https://models.example.com/v1?token=secret", "invalid"],
    ["https://models.example.com/v1?", "invalid"],
    ["https://models.example.com/v1#private", "invalid"],
    ["https://models.example.com/v1#", "invalid"],
    ["https://bad_host.example.com/v1", "invalid"],
    ["https://-models.example.com/v1", "invalid"],
    ["https://models..example.com/v1", "invalid"],
    ["http://exa mple.com", "invalid"],
    ["not a url", "invalid"],
    ["", "invalid"],
  ])("classifies %s as %s", (url, expected) => {
    expect(classifyEndpoint(url)).toBe(expected);
  });
});

describe("isLiteralLocalEndpoint", () => {
  it.each([
    "http://localhost:11434",
    "http://worker.localhost:11434",
    "http://127.0.0.1:11434",
    "http://[::1]:11434",
    "http://[::ffff:127.0.0.1]:11434",
    "http://192.168.1.24:11434",
    "http://0.0.0.0:11434",
  ])("returns true for %s", (url) => {
    expect(isLiteralLocalEndpoint(url)).toBe(true);
  });

  it.each([
    "https://127.example.com/v1",
    "https://10.example.com",
    "http://nas.local:11434",
    "http://localhost.localdomain:11434",
    "http://ip6-localhost:11434",
    "https://models.example.com",
    "not a url",
  ])("returns false for %s", (url) => {
    expect(isLiteralLocalEndpoint(url)).toBe(false);
  });
});

describe("sanitizeEndpointForDisplay", () => {
  it("strips userinfo, query, fragment, and trailing slashes", () => {
    expect(sanitizeEndpointForDisplay("http://alice:supersecret@models.example.com:1234/v1/?token=private#fragment"))
      .toBe("http://models.example.com:1234/v1");
    expect(sanitizeEndpointForDisplay("https://models.example.com/"))
      .toBe("https://models.example.com");
  });

  it.each([
    "http://alice:supersecret@",
    "ssh://alice:supersecret@models.example.com/v1",
    "ftp://alice:supersecret@models.example.com/v1",
    "alice:supersecret@models.example.com",
    "not a url",
  ])("returns generic placeholder for invalid endpoint %s", (endpoint) => {
    const display = sanitizeEndpointForDisplay(endpoint);
    expect(display).toBe("(invalid endpoint)");
    expect(display).not.toMatch(/alice|supersecret|ssh|ftp/i);
  });
});

describe("safeWebUrl", () => {
  it("allows http and https URLs including loopback and query strings", () => {
    expect(safeWebUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080/");
    expect(safeWebUrl(" https://example.com/path?a=1#h ")).toBe("https://example.com/path?a=1#h");
  });

  it.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>",
    "",
    "   ",
    "not a url",
    null,
    undefined,
    42,
  ])("rejects non-web or invalid value: %o", (value) => {
    expect(safeWebUrl(value)).toBeUndefined();
  });
});

describe("safePublicWebUrl", () => {
  it.each([
    // loopback
    "http://127.0.0.1:8080/",
    "http://localhost/",
    "http://worker.localhost/",
    "http://localhost.localdomain/",
    "http://[::1]/",
    // wildcard-local
    "http://0.0.0.0/",
    "http://[::]/",
    "http://[::0]/",
    // LAN / link-local IPv4
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    // IPv4-mapped & IPv4-compatible IPv6
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:0.0.0.0]/",
    "http://[::ffff:0.1.2.3]/",
    "http://[::ffff:10.0.0.1]/",
    "http://[::ffff:100.64.0.1]/",
    "http://[::ffff:172.16.0.1]/",
    "http://[::ffff:192.168.1.1]/",
    "http://[::ffff:169.254.1.1]/",
    "http://[::10.0.0.1]/",
    "http://[::169.254.169.254]/",
    // reserved / CGNAT / multicast IPv4
    "http://100.64.0.1/",
    "http://100.127.255.254/",
    "http://0.1.2.3/",
    "http://224.0.0.1/",
    "http://240.0.0.1/",
    // IPv6 ULA, link-local, & multicast
    "http://[fc00::1]/",
    "http://[fd00::1]/",
    "http://[fdff:1234::1]/",
    "http://[fe80::1]/",
    "http://[febf::1]/",
    "http://[ff02::1]/",
    // .local / .internal (including trailing dot)
    "http://printer.local/",
    "http://printer.local./",
    "http://foo.internal/",
    "http://foo.internal./",
    // userinfo
    "http://user:pass@example.com/",
    "http://user@example.com/",
    "http://@example.com/",
    // invalid scheme / value
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ftp://example.com/",
    "not a url",
    "",
    "   ",
    null,
    undefined,
  ])("rejects non-public or unsafe URL: %o", (value) => {
    expect(safePublicWebUrl(value)).toBeUndefined();
  });

  it("allows public http(s) URLs and preserves query strings and fragments", () => {
    expect(safePublicWebUrl("https://example.com/article")).toBe("https://example.com/article");
    expect(safePublicWebUrl("https://example.com/article?page=2&sort=asc#top"))
      .toBe("https://example.com/article?page=2&sort=asc#top");
    expect(safePublicWebUrl("http://example.com/article?q=hello"))
      .toBe("http://example.com/article?q=hello");
    expect(safePublicWebUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/"))
      .toBe("https://[2606:2800:220:1:248:1893:25c8:1946]/");
    expect(safePublicWebUrl("http://100.63.255.255/")).toBe("http://100.63.255.255/");
    expect(safePublicWebUrl("http://100.128.0.1/")).toBe("http://100.128.0.1/");
  });
});
