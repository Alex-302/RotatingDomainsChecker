import * as cheerio from "cheerio";
import { decodeHTMLAttribute } from "entities";
import { linkifyit, type LinkifyIt } from "linkify-it";
import tlds from "tlds" with { type: "json" };
import type { MirrorExtractRule } from "./types.js";

export interface MirrorExtractTarget {
  /** Normalized lowercase hostname (without trailing dot) */
  hostname: string;
  /** Absolute candidate URL to follow from the redirect chain */
  url: string;
  /** Optional rule name for diagnostics */
  ruleName?: string;
}

export interface HostCandidate {
  hostname: string;
  url: string;
}

const MAX_BASE64_TOKEN_LENGTH = 8192;
const MIN_BASE64_TOKEN_LENGTH = 16;

const linkifier: LinkifyIt = linkifyit({ fuzzyLink: true, fuzzyEmail: false }).tlds(tlds);

/**
 * Parse a regex configured either as `/pattern/flags` literal or as a plain
 * regex source string (no flags). Returns undefined for invalid patterns.
 */
export function compileMirrorRegex(input: string | undefined): RegExp | undefined {
  if (typeof input !== "string" || input.length === 0) return undefined;

  const literal = /^\/([\s\S]+)\/([a-zA-Z]*)$/.exec(input);
  if (literal) {
    try {
      return new RegExp(literal[1], literal[2]);
    } catch {
      // Invalid literal flags/pattern: fall back to treating input as plain source
    }
  }

  try {
    return new RegExp(input);
  } catch {
    return undefined;
  }
}

function regexTest(re: RegExp, value: string): boolean {
  const fresh = new RegExp(re.source, re.flags);
  return fresh.test(value);
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Decode common JS/JSON string escapes without executing any code.
 */
export function unescapeMirrorText(text: string): string {
  return text
    .replace(/\\\//g, "/")
    .replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_match, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, "/");
}

export function parseCandidateUrl(candidate: string): HostCandidate | undefined {
  let value = candidate.trim();
  if (!value) return undefined;

  if (value.startsWith("//")) {
    value = `https:${value}`;
  } else if (value.startsWith("/") || value.startsWith("./") || value.startsWith("../") ||
             value.startsWith("?") || value.startsWith("#")) {
    // Reject relative paths/fragments rather than inventing a host
    return undefined;
  } else if (/^https?:\/\//i.test(value)) {
    // Explicit http(s) URL, preserve scheme as-is
  } else if (/^(?:localhost|(?=[^/?#:]*\.)[^/?#:\s]+):\d+(?:[/?#]|$)/i.test(value)) {
    // Bare host with port (e.g. example200.com:8443/e/a), not a scheme
    value = `https://${value}`;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    // Reject non-http(s) schemes such as mailto:, javascript:, ftp:, data:
    return undefined;
  } else {
    value = `https://${value}`;
  }

  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    // Reject URLs with userinfo to avoid ambiguous credential-bearing candidates
    if (parsed.username || parsed.password) return undefined;
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (!hostname) return undefined;
    return { hostname, url: parsed.href };
  } catch {
    return undefined;
  }
}

/**
 * Find URL/host candidates in a text segment using linkify-it, then filter by
 * the optional host_pattern. The returned list is deduplicated by hostname.
 */
export function extractHostCandidates(text: string, hostPattern?: RegExp): HostCandidate[] {
  // Segments are already HTML-normalized at the source boundary. Here we only
  // unescape JS/JSON escapes, mask userinfo URLs before linkify can truncate
  // them, and replace quote delimiters.
  const decodedText = unescapeMirrorText(text)
    .replace(/(?:https?:)?\/\/[^\s"'<>/?#@]+@[^\s"'<>]+/gi, " ")
    .replace(/["'`]/g, " ");
  const matches = linkifier.match(decodedText) ?? [];
  const byHost = new Map<string, string>();

  const addCandidate = (candidateText: string): void => {
    const parsed = parseCandidateUrl(candidateText);
    if (!parsed) return;
    if (hostPattern && !regexTest(hostPattern, parsed.hostname)) return;
    if (!byHost.has(parsed.hostname)) {
      byHost.set(parsed.hostname, parsed.url);
    }
  };

  for (const match of matches) {
    const schema = (match.schema || "").toLowerCase();
    if (schema !== "" && schema !== "//" && schema !== "http:" && schema !== "https:") {
      continue;
    }

    // parseCandidateUrl adds https:// for fuzzy/schema-less matches (and keeps
    // explicit http(s) URLs as-is), so bare matches are not forced to http://.
    addCandidate(match.raw || match.text || match.url);
  }

  // Minimal fallback for bare host:port URLs, which linkify-it does not match
  // without a protocol. Skip explicit URLs via the negative lookbehind.
  const bareHostPortRegex =
    /(?<![A-Za-z0-9./-])((?:localhost|(?=[^/?#:\s]*\.)[^/?#:\s]+):\d+(?:[/?#][^\s"'<>]*)?)/gi;
  let bareMatch: RegExpExecArray | null;
  while ((bareMatch = bareHostPortRegex.exec(decodedText)) !== null) {
    addCandidate(bareMatch[1]);
  }

  return Array.from(byHost, ([hostname, url]) => ({ hostname, url }));
}

function isPlausibleDecodedText(text: string): boolean {
  if (!text || text.includes("\uFFFD")) return false;
  // Reject binary-looking payloads and C0/C1 control characters.
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isAllowedWhitespace = code === 9 || code === 10 || code === 13;
    if ((code < 0x20 && !isAllowedWhitespace) || (code >= 0x7f && code <= 0x9f)) {
      return false;
    }
  }
  return /[A-Za-z]/.test(text);
}

function decodeBase64Token(token: string): string | undefined {
  const trimmed = token.replace(/=+$/, "");
  if (trimmed.length < MIN_BASE64_TOKEN_LENGTH || trimmed.length > MAX_BASE64_TOKEN_LENGTH) {
    return undefined;
  }
  if (trimmed.length % 4 === 1) return undefined;

  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const paddingLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(paddingLength);

  try {
    const buffer = Buffer.from(padded, "base64");
    if (buffer.length === 0) return undefined;
    const decoded = buffer.toString("utf8");
    return isPlausibleDecodedText(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function candidateFromDecodedSegments(segments: string[], hostPattern?: RegExp): HostCandidate | undefined {
  const byHost = new Map<string, string>();
  const tokenRegex = /[A-Za-z0-9+/_-]{16,}={0,2}/g;

  for (const segment of segments) {
    // Unescape JS/JSON escapes before token scanning so escaped slashes inside
    // Base64 tokens (e.g. \/) do not split or truncate the token. Segments are
    // already HTML-normalized at the source boundary.
    const preparedSegment = unescapeMirrorText(segment);
    tokenRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRegex.exec(preparedSegment)) !== null) {
      const decoded = decodeBase64Token(match[0]);
      if (!decoded) continue;
      for (const candidate of extractHostCandidates(decoded, hostPattern)) {
        if (!byHost.has(candidate.hostname)) {
          byHost.set(candidate.hostname, candidate.url);
        }
      }
    }
  }

  if (byHost.size !== 1) return undefined;
  const [[hostname, url]] = Array.from(byHost.entries());
  return { hostname, url };
}

function uniqueCandidate(candidates: HostCandidate[]): HostCandidate | undefined {
  if (candidates.length !== 1) return undefined;
  return candidates[0];
}

function applyPattern(source: string, pattern: RegExp | undefined): string[] {
  if (!pattern) return [source];

  const re = new RegExp(pattern.source, pattern.flags);
  const segments: string[] = [];

  if (re.global) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(source)) !== null) {
      segments.push(match[1] !== undefined ? match[1] : match[0]);
      if (match[0].length === 0) {
        re.lastIndex++;
        if (re.lastIndex > source.length) break;
      }
    }
  } else {
    const match = re.exec(source);
    if (match) {
      segments.push(match[1] !== undefined ? match[1] : match[0]);
    }
  }

  return segments;
}

interface SelectedSource {
  source: string;
}

function collectSelectedSources(html: string, rule: MirrorExtractRule): SelectedSource[] {
  const $ = cheerio.load(html);
  const hasTextRegex = typeof rule.text_regex === "string" && rule.text_regex.length > 0;
  const textRegex = compileMirrorRegex(hasTextRegex ? (rule.text_regex as string) : undefined);
  if (hasTextRegex && !textRegex) return [];

  if (typeof rule.selector === "string" && rule.selector.trim().length > 0) {
    const selected: SelectedSource[] = [];
    try {
      const selection = $(rule.selector);
      for (const node of selection.toArray()) {
        const wrapped = $(node);
        const tagName = String((node as { tagName?: string }).tagName ?? "").toLowerCase();
        const textContent = collapseWhitespace(wrapped.text());
        if (textRegex && !regexTest(textRegex, textContent)) continue;

        // Script content is raw text and must not have HTML entities decoded.
        // For other elements use outerHTML and decode entities exactly once at
        // the source boundary (outerHTML re-encodes '&' as '&amp;').
        const source = tagName === "script" ? wrapped.text() : decodeHTMLAttribute($.html(node));
        selected.push({ source });
      }
    } catch {
      return [];
    }
    return selected;
  }

  const textContent = collapseWhitespace($.root().text());
  if (textRegex && !regexTest(textRegex, textContent)) return [];
  return [{ source: decodeHTMLAttribute(html) }];
}

/**
 * Evaluate mirror_extract rules in order against an HTML body and return the
 * first rule that resolves exactly one target hostname.
 */
export function extractMirrorTarget(
  html: string,
  rules: MirrorExtractRule[] | undefined
): MirrorExtractTarget | undefined {
  if (!html || !rules || rules.length === 0) return undefined;

  for (const rule of rules) {
    const pattern = compileMirrorRegex(typeof rule.pattern === "string" ? rule.pattern : undefined);
    const hostPattern = compileMirrorRegex(typeof rule.host_pattern === "string" ? rule.host_pattern : undefined);

    // An explicitly configured pattern/host_pattern that fails to compile
    // makes this rule unusable rather than silently matching everything.
    const hasInvalidPattern = typeof rule.pattern === "string" && rule.pattern.length > 0 && !pattern;
    const hasInvalidHostPattern =
      typeof rule.host_pattern === "string" && rule.host_pattern.length > 0 && !hostPattern;
    if (hasInvalidPattern || hasInvalidHostPattern) continue;

    const selected = collectSelectedSources(html, rule);
    if (selected.length === 0) continue;

    const segments: string[] = [];
    for (const item of selected) {
      segments.push(...applyPattern(item.source, pattern));
    }
    if (segments.length === 0) continue;

    // Plain scan first: if it yields a unique matching host, prefer it.
    const plainByHost = new Map<string, string>();
    for (const segment of segments) {
      for (const candidate of extractHostCandidates(segment, hostPattern)) {
        if (!plainByHost.has(candidate.hostname)) {
          plainByHost.set(candidate.hostname, candidate.url);
        }
      }
    }
    const plainCandidates = Array.from(plainByHost, ([hostname, url]) => ({ hostname, url }));
    const plainUnique = uniqueCandidate(plainCandidates);
    if (plainUnique) {
      return { ...plainUnique, ruleName: rule.name };
    }

    // Ambiguous plain matches (>1 unique host) must not fall back to Base64,
    // otherwise Base64 would arbitrarily break the ambiguity.
    if (plainCandidates.length > 0) continue;

    // Base64 fallback only when plain scanning found zero matching hosts.
    const decoded = candidateFromDecodedSegments(segments, hostPattern);
    if (decoded) {
      return { ...decoded, ruleName: rule.name };
    }
  }

  return undefined;
}
