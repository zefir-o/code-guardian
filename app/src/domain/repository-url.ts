import { isIP } from "node:net";

export type RepositoryUrlValidation = { repositoryUrl: string } | { error: string };

interface RepositoryUrlPattern {
  host: string;
  path: string[];
}

export const DEFAULT_REPOSITORY_URL_PATTERNS = ["https://github.com/*/*"] as const;

function isIpLiteral(hostname: string): boolean {
  const unwrapped = hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
  return isIP(unwrapped) !== 0;
}

function pathSegments(url: URL): string[] {
  const segments = url.pathname.split("/").slice(1);
  if (segments.at(-1) === "") segments.pop();
  return segments;
}

function parsePattern(value: string): RepositoryUrlPattern {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("each entry must be an absolute URL pattern");
  }
  if (url.protocol !== "https:") throw new Error("each entry must use https");
  if (url.username || url.password) throw new Error("entries must not contain credentials");
  if (url.search || url.hash) throw new Error("entries must not contain a query or fragment");
  if (url.host.includes("*")) throw new Error("hosts must be exact and cannot contain wildcards");
  if (isIpLiteral(url.hostname)) throw new Error("hosts must not be IP literals");

  const path = pathSegments(url);
  if (path.length === 0 || path.some((segment) => segment.length === 0)) {
    throw new Error("each entry must contain non-empty path segments separated by single slashes");
  }
  if (path.some((segment) => segment.includes("*") && segment !== "*")) {
    throw new Error("a wildcard must occupy an entire path segment");
  }
  return { host: url.host, path };
}

function matches(path: string[], pattern: RepositoryUrlPattern): boolean {
  return path.length === pattern.path.length && pattern.path.every((expected, index) => {
    const actual = path[index];
    if (actual === undefined || actual === "." || actual === "..") return false;
    return expected === "*" ? actual.length > 0 : actual === expected;
  });
}

export class RepositoryUrlPolicy {
  private readonly patterns: RepositoryUrlPattern[];

  constructor(patterns: readonly string[] = DEFAULT_REPOSITORY_URL_PATTERNS) {
    if (patterns.length === 0) throw new Error("at least one entry is required");
    this.patterns = patterns.map(parsePattern);
  }

  validate(value: string): RepositoryUrlValidation {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:") return { error: "repositoryUrl must use https" };
      if (url.username || url.password) return { error: "repositoryUrl must not contain credentials" };
      if (url.search || url.hash) return { error: "repositoryUrl must not contain a query or fragment" };
      if (isIpLiteral(url.hostname)) return { error: "repositoryUrl host must not be an IP literal" };

      const hostPatterns = this.patterns.filter((pattern) => pattern.host === url.host);
      if (hostPatterns.length === 0) return { error: "repositoryUrl host is not allowed" };
      const path = pathSegments(url);
      if (!hostPatterns.some((pattern) => matches(path, pattern))) {
        return { error: "repositoryUrl path does not match the configured pattern for its host" };
      }
      return { repositoryUrl: url.toString() };
    } catch {
      return { error: "repositoryUrl must be a valid URL" };
    }
  }
}
