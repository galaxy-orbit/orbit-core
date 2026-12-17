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
  type: VersioningType;
  defaultVersion?: string | string[];
  header?: string;
  key?: string;
  prefix?: string | false;
  extractor?: (request: Request) => string | string[];
};

const VERSION_SEGMENT = /^\d+(\.\d+)*$/;

export class VersioningManager {
  private options: VersioningOptions | null = null;

  configure(options: VersioningOptions): void {
    this.options = {
      prefix: 'v',
      header: 'X-API-Version',
      key: 'version',
      ...options,
    };
  }

  getOptions(): VersioningOptions | null {
    return this.options;
  }

  extractVersion(request: Request): string | string[] | null {
    if (!this.options) return null;

    if (this.options.extractor) {
      return this.options.extractor(request);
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

  private uriPrefix(): string | false {
    const rawPrefix = this.options?.prefix;
    return rawPrefix === false ? false : (rawPrefix || 'v');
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

  private extractFromHeader(request: Request): string | null {
    const header = this.options?.header || 'X-API-Version';
    return request.headers.get(header);
  }

  private extractFromMediaType(request: Request): string | null {
    const accept = request.headers.get('Accept') || '';
    const key = this.options?.key || 'version';
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Accept both media-type parameters (`version=2`, `v=1`) and the legacy
    // compact form (`version2`) that older clients used.
    const match = accept.match(new RegExp(`${escapedKey}\\s*=\\s*(\\d+(?:\\.\\d+)*)`))
      || accept.match(new RegExp(`${escapedKey}(\\d+(?:\\.\\d+)*)`));
    return match ? match[1] : null;
  }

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
      const defaultVersion = this.options?.defaultVersion;
      if (defaultVersion) {
        requestVersion = defaultVersion;
      } else {
        return true;
      }
    }

    const handlerVersions = Array.isArray(handlerVersion) ? handlerVersion : [handlerVersion];
    const requestVersions = Array.isArray(requestVersion) ? requestVersion : [requestVersion];

    return handlerVersions.some(hv => requestVersions.includes(hv));
  }

  buildVersionedPath(basePath: string, version: string): string {
    if (!this.options || this.options.type !== 'uri') {
      return basePath;
    }

    const prefix = this.options.prefix === false ? '' : (this.options.prefix || 'v');
    const versionPath = `${prefix}${version}`;

    if (basePath.startsWith('/')) {
      return `/${versionPath}${basePath}`;
    }

    return `/${versionPath}/${basePath}`;
  }
}

export const versioningManager = new VersioningManager();
