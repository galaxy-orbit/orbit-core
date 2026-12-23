/**
 * Host pattern compilation and matching for host-based route filtering.
 *
 * Patterns:
 * - `admin.example.com`  exact host
 * - `:sub.example.com`  exactly one label before the suffix ([^.]+)
 * - `*.example.com`      one or more sub-domain labels
 *
 * Matching is case-insensitive and ignores the port. Multiple patterns in one
 * route match when any pattern matches.
 */

export interface CompiledHostPatternMatcher {
  pattern: string;
  regex: RegExp;
  keys: string[];
}

export interface CompiledHostPatterns {
  matchers: CompiledHostPatternMatcher[];
}

/** Strip a trailing :port (and keep IPv6 brackets intact). */
export function stripHostPort(host: string): string {
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(0, end + 1);
  }
  const colon = host.lastIndexOf(':');
  if (colon !== -1 && /^\d+$/.test(host.slice(colon + 1))) {
    return host.slice(0, colon);
  }
  return host;
}

/** Normalize a hostname for comparison: trim, drop trailing dot, lowercase. */
export function normalizeHost(host: string): string {
  return stripHostPort(host.trim()).replace(/\.$/, '').toLowerCase();
}

/** Normalize a single host pattern (trim, drop trailing dot, lowercase). */
export function normalizeHostPattern(pattern: string): string {
  return pattern.trim().replace(/\.$/, '').toLowerCase();
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Convert one host pattern to a regex that captures `:name` labels.
 * The regex is case-insensitive and anchored to the whole hostname.
 */
function compilePattern(pattern: string): CompiledHostPatternMatcher {
  const normalized = normalizeHostPattern(pattern);
  const keys: string[] = [];
  const parts: string[] = [];
  const labels = normalized.split('.');

  for (const rawLabel of labels) {
    const label = rawLabel.trim();
    if (label === '*') {
      // One or more labels, including multi-label subdomains. JS-compatible
      // greedy quantifiers (no possessive '++' — that is PCRE/Java syntax).
      parts.push('[^.]+(?:\\.[^.]+)*');
      continue;
    }
    if (label.startsWith(':')) {
      const name = label.slice(1);
      keys.push(name);
      parts.push('([^.]+)');
      continue;
    }
    parts.push(escapeRegexLiteral(label));
  }

  const source = '^' + parts.join('\\.') + '$';
  return { pattern: normalized, regex: new RegExp(source, 'i'), keys };
}

/** Compile a route's host constraint(s), or return null when unrestricted. */
export function compileHostPatterns(
  hosts: string | string[] | undefined | null
): CompiledHostPatterns | null {
  if (hosts === undefined || hosts === null) return null;
  const list = (Array.isArray(hosts) ? hosts : [hosts]).filter(
    (h): h is string => typeof h === 'string' && h.trim().length > 0
  );
  if (list.length === 0) return null;
  return { matchers: list.map(compilePattern) };
}

/**
 * Match a hostname (already without port) against compiled patterns.
 * Returns the captured named params of the first matching pattern, or null
 * when no pattern matches.
 */
export function matchHostPatterns(
  compiled: CompiledHostPatterns | null,
  hostname: string
): Record<string, string> | null {
  if (!compiled) return {};
  const normalized = normalizeHost(hostname);
  if (!normalized) return null;

  for (const matcher of compiled.matchers) {
    const match = matcher.regex.exec(normalized);
    if (!match) continue;
    const params: Record<string, string> = {};
    for (let i = 0; i < matcher.keys.length; i++) {
      const value = match[i + 1];
      if (value !== undefined) params[matcher.keys[i]] = value;
    }
    return params;
  }
  return null;
}

/**
 * Request host info used by both router matching and `@HostParam()`:
 * - `hostname`: the `Host` header without port when present, else the URL hostname.
 * - `rawHostHeader`: the raw `Host` header (with port) or null.
 */
/** Matched host pattern params per request (read by @HostParam()). */
const matchedHostParams = new WeakMap<Request, Record<string, string>>();

/** Record host params captured by the router for @HostParam() resolution. */
export function setMatchedHostParams(
  request: Request,
  params: Record<string, string> | null
): void {
  if (params) matchedHostParams.set(request, params);
  else matchedHostParams.delete(request);
}

/** Host pattern params captured when the request matched a host-restricted route. */
export function getMatchedHostParams(
  request: Request
): Record<string, string> | undefined {
  return matchedHostParams.get(request);
}

export function getRequestHostInfo(request: Request): {
  hostname: string;
  rawHostHeader: string | null;
} {
  const rawHostHeader = request.headers.get('host');
  let hostname = rawHostHeader ? stripHostPort(rawHostHeader.trim()) : '';
  if (!hostname) {
    try {
      hostname = new URL(request.url).hostname;
    } catch {
      hostname = '';
    }
  }
  hostname = hostname.replace(/\.$/, '');
  return { hostname, rawHostHeader };
}
