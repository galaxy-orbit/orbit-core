import 'reflect-metadata';
import { VERSION_METADATA, VERSION_NEUTRAL, Version, type VersionValue } from '@galaxy-stack/orbit-common';

export { VERSION_METADATA, VERSION_NEUTRAL, Version };
export type { VersionValue };

/**
 * Versioning strategies supported by Orbit. Exposed as a runtime object so both
 * `VersioningType.URI` and the string literal `'uri'` are accepted.
 */
export const VersioningType = {
  URI: 'uri',
  HEADER: 'header',
  MEDIA_TYPE: 'media',
  CUSTOM: 'custom',
} as const;

export type VersioningType = (typeof VersioningType)[keyof typeof VersioningType];

export type VersioningOptions = {
  type?: VersioningType;
  defaultVersion?: VersionValue;
  header?: string;
  key?: string;
  prefix?: string | false;
  extractor?: (request: Request) => string | string[] | null | undefined;
};

/** Options after applying defaults (type/prefix/header/key are always set). */
export type ResolvedVersioningOptions = VersioningOptions & {
  type: VersioningType;
  header: string;
  key: string;
  prefix: string | false;
};

export type RequestVersion = string | string[] | null;

const VERSION_SEGMENT = /^\d+(\.\d+)*$/;

/**
 * Normalize whatever a version extractor returned into the router's contract:
 * `null` means "the request did not supply a version" (undefined, empty string
 * or an empty array), otherwise a version string or a non-empty list.
 */
export function normalizeRequestVersion(
  raw: string | string[] | null | undefined
): RequestVersion {
  if (raw === undefined || raw === null) return null;

  if (Array.isArray(raw)) {
    const versions = raw.filter((v): v is string => typeof v === 'string' && v.length > 0);
    return versions.length > 0 ? versions : null;
  }

  if (typeof raw === 'string') {
    return raw.length > 0 ? raw : null;
  }

  return null;
}

/**
 * Resolve the effective version of a route for the active versioning config.
 * Explicit metadata (`@Version` on the method > `@Controller({ version })` /
 * class-level `@Version`) wins; otherwise the app `defaultVersion` applies.
 * Returns `undefined` when versioning is disabled or nothing applies.
 * `VERSION_NEUTRAL` is explicit and never replaced by the default version.
 */
export function resolveEffectiveVersion(
  explicitVersion: VersionValue | undefined,
  options: VersioningOptions | null
): VersionValue | undefined {
  if (!options) return undefined;
  return explicitVersion !== undefined ? explicitVersion : options.defaultVersion;
}

function getVersionPrefix(options: VersioningOptions | null | undefined): string {
  if (options?.prefix === false) return '';
  if (options?.prefix === undefined) return 'v';
  return options.prefix;
}

function buildVersionedPathWithPrefix(basePath: string, version: string, prefix: string): string {
  const versionPath = `${prefix}${version}`;
  const normalized = basePath.replace(/^\/+|\/+$/g, '');
  return normalized ? `/${versionPath}/${normalized}` : `/${versionPath}`;
}

/**
 * Expand a route path into the concrete paths it should be registered under
 * (URI versioning only). Version segments are inserted before the controller
 * path; array versions produce one path per version; `VERSION_NEUTRAL` and
 * unversioned routes keep the base path. Non-URI versioning returns the base
 * path unchanged.
 */
export function expandVersionedRoutePaths(
  basePath: string,
  version: VersionValue | undefined,
  options: VersioningOptions | null
): string[] {
  if (!options || options.type !== VersioningType.URI) {
    return [basePath];
  }

  if (version === undefined || version === null || version === VERSION_NEUTRAL) {
    return [basePath];
  }

  const versions = Array.isArray(version) ? version : [version];
  const prefix = getVersionPrefix(options);
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (path: string) => {
    if (!seen.has(path)) {
      seen.add(path);
      paths.push(path);
    }
  };

  for (const v of versions) {
    if (v === VERSION_NEUTRAL || v === '') {
      add(basePath);
      continue;
    }
    if (typeof v === 'string') {
      add(buildVersionedPathWithPrefix(basePath, v, prefix));
    }
  }

  return paths;
}

export class VersioningManager {
  private options: ResolvedVersioningOptions | null = null;

  configure(options: VersioningOptions): void {
    const defaultVersion = Array.isArray(options.defaultVersion)
      ? Array.from(new Set(options.defaultVersion))
      : options.defaultVersion;

    this.options = {
      ...options,
      type: options.type ?? VersioningType.URI,
      prefix: options.prefix === undefined ? 'v' : options.prefix,
      header: options.header ?? 'X-API-Version',
      key: options.key ?? 'version',
      ...(defaultVersion !== undefined ? { defaultVersion } : {}),
    };
  }

  getOptions(): ResolvedVersioningOptions | null {
    return this.options;
  }

  extractVersion(request: Request): RequestVersion {
    if (!this.options) return null;

    if (this.options.extractor) {
      return normalizeRequestVersion(this.options.extractor(request));
    }

    switch (this.options.type) {
      case 'uri':
        return this.extractFromUri(request);
      case 'header':
        return this.extractFromHeader(request);
      case 'media':
        return this.extractFromMediaType(request);
      default:
        return null;
    }
  }

  /**
   * Extract the version supplied by a request for router matching.
   * Returns `null` when the request supplied no version (an absent header,
   * `Accept: application/json`, an extractor returning undefined/empty, ...);
   * an empty version value is treated as "no version".
   */
  extractRequestVersion(request: Request): RequestVersion {
    if (!this.options) return null;
    return normalizeRequestVersion(this.extractVersion(request));
  }

  private uriPrefix(): string | false {
    return getVersionPrefix(this.options);
  }

  private matchVersionSegment(part: string): string | null {
    const prefix = this.uriPrefix();
    if (prefix === false) {
      return VERSION_SEGMENT.test(part) ? part : null;
    }
    if (!part.startsWith(prefix)) return null;
    const version = part.slice(prefix.length);
    return VERSION_SEGMENT.test(version) ? version : null;
  }

  private extractFromUri(request: Request): string | null {
    const url = new URL(request.url);
    const pathParts = url.pathname.split('/').filter(Boolean);

    for (const part of pathParts) {
      const version = this.matchVersionSegment(part);
      if (version !== null) return version;
    }

    return null;
  }

  /**
   * Remove the version segment from a URI pathname (URI versioning only).
   * Returns the path without the version prefix so it can be matched against
   * controller routes, plus the extracted version.
   */
  stripVersionFromUri(request: Request): { path: string; version: string | null } {
    const url = new URL(request.url);
    return this.stripVersionFromPath(url.pathname);
  }

  stripVersionFromPath(pathname: string): { path: string; version: string | null } {
    if (!this.options || this.options.type !== 'uri') {
      return { path: pathname, version: null };
    }

    const parts = pathname.split('/').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const version = this.matchVersionSegment(parts[i]);
      if (version !== null) {
        const remaining = [...parts.slice(0, i), ...parts.slice(i + 1)];
        const path = '/' + remaining.join('/');
        return { path: path === '/' ? '/' : path, version };
      }
    }

    return { path: pathname, version: null };
  }

  /**
   * Strip the leading version segment from a URI pathname. Unlike
   * stripVersionFromPath(), only the first segment is considered because URI
   * versioning always places the version before the controller path (used by
   * middleware route matching).
   */
  stripLeadingVersionFromPath(pathname: string): { path: string; version: string | null } {
    if (!this.options || this.options.type !== 'uri') {
      return { path: pathname, version: null };
    }

    const parts = pathname.split('/').filter(Boolean);
    if (parts.length === 0) return { path: pathname, version: null };

    const version = this.matchVersionSegment(parts[0]);
    if (version === null) return { path: pathname, version: null };

    const remaining = parts.slice(1);
    return { path: remaining.length > 0 ? '/' + remaining.join('/') : '/', version };
  }

  private extractFromHeader(request: Request): string | null {
    const header = this.options?.header || 'X-API-Version';
    const value = request.headers.get(header);
    // An empty header supplies no version (mirrors Nest's "No Version" cases).
    return value ? value : null;
  }

  private extractFromMediaType(request: Request): string | null {
    const accept = request.headers.get('Accept') || '';
    if (!accept) return null;

    const rawKey = this.options?.key || 'version';
    // Nest's media-type option is written as a key ending with '=' (e.g. 'v='),
    // while Orbit historically accepted a bare key ('version'). Accept both.
    const key = rawKey.endsWith('=') ? rawKey.slice(0, -1) : rawKey;
    if (!key) return null;

    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Media-type parameter form: `application/json;v=1`, `application/json; version=2`.
    const parameterMatch = accept.match(
      new RegExp(`(?:^|[;\\s])${escapedKey}\\s*=\\s*(\\d+(?:\\.\\d+)*)`)
    );
    if (parameterMatch) return parameterMatch[1];

    // Legacy compact form: `application/json; version2` / `;v1`.
    const compactMatch = accept.match(
      new RegExp(`(?:^|[;\\s])${escapedKey}(\\d+(?:\\.\\d+)*)`)
    );
    return compactMatch ? compactMatch[1] : null;
  }

  /**
   * Standalone compatibility matcher (kept for existing unit tests/API).
   * It falls back to `defaultVersion` when the request has no version; the
   * HTTP router uses matchesRequestVersion() for Nest adapter semantics.
   */
  matchVersion(
    requestVersion: string | string[] | null,
    handlerVersion: string | string[] | typeof VERSION_NEUTRAL | undefined
  ): boolean {
    if (handlerVersion === VERSION_NEUTRAL) {
      return true;
    }

    if (!handlerVersion) {
      return true;
    }

    if (!requestVersion) {
      const fallback = this.options?.defaultVersion;
      // defaultVersion may be VERSION_NEUTRAL or an array holding it; only a
      // string/string[] can stand in for a missing request version.
      const normalizedFallback: string | string[] | null = Array.isArray(fallback)
        ? fallback.filter((v): v is string => typeof v === 'string')
        : typeof fallback === 'string'
          ? fallback
          : null;
      if (normalizedFallback && (Array.isArray(normalizedFallback) ? normalizedFallback.length > 0 : normalizedFallback.length > 0)) {
        requestVersion = normalizedFallback;
      } else {
        return true;
      }
    }

    const handlerVersions = Array.isArray(handlerVersion) ? handlerVersion : [handlerVersion];
    const requestVersions = Array.isArray(requestVersion) ? requestVersion : [requestVersion];

    return handlerVersions.some(hv => requestVersions.includes(hv));
  }

  /**
   * Router-level version predicate mirroring Nest's adapter version filter:
   * - routes with no effective version (unversioned) pass for any/no version;
   * - VERSION_NEUTRAL (alone or inside a version array) passes for any/no version;
   * - an explicit string/array version requires a supplied request version that
   *   matches (intersects); when the request supplied NO version it never falls
   *   back to `defaultVersion` (the default is already baked into the route's
   *   effective version).
   */
  matchesRequestVersion(
    requestVersion: RequestVersion,
    handlerVersion: VersionValue | undefined
  ): boolean {
    if (handlerVersion === undefined || handlerVersion === null) {
      return true;
    }

    if (handlerVersion === VERSION_NEUTRAL) {
      return true;
    }

    const handlerVersions: (string | typeof VERSION_NEUTRAL)[] = Array.isArray(handlerVersion)
      ? handlerVersion
      : [handlerVersion];
    const hasNeutral = handlerVersions.some(v => v === VERSION_NEUTRAL);
    const explicitHandlerVersions = handlerVersions.filter(
      (v): v is string => typeof v === 'string' && v !== ''
    );

    // An empty-string version carries no constraint (Nest treats it as falsy
    // and registers the route unversioned). An empty/blank version ARRAY is
    // different: Nest registers the route but its version filter matches
    // nothing, so every request is rejected.
    if (explicitHandlerVersions.length === 0 && !hasNeutral) {
      return !Array.isArray(handlerVersion);
    }

    const requested = normalizeRequestVersion(requestVersion);
    if (requested === null) {
      // No version supplied: only neutral (in an array) or constraint-free
      // handlers pass — never fall back to defaultVersion here.
      return hasNeutral;
    }

    // A supplied version only matches explicit handler versions; a neutral
    // entry inside a mixed array does not match arbitrary supplied versions
    // (mirrors Nest's header/media/custom adapter filter).
    const requestVersions = Array.isArray(requested) ? requested : [requested];
    return explicitHandlerVersions.some(hv => requestVersions.includes(hv));
  }

  buildVersionedPath(basePath: string, version: string): string {
    if (!this.options || this.options.type !== 'uri') {
      return basePath;
    }

    return buildVersionedPathWithPrefix(basePath, version, getVersionPrefix(this.options));
  }
}

export const versioningManager = new VersioningManager();
