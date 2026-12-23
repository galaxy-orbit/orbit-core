import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import {
  compileHostPatterns, matchHostPatterns, normalizeHost, stripHostPort,
  getRequestHostInfo, setMatchedHostParams, getMatchedHostParams,
} from './host-matcher';

describe('host pattern matcher', () => {
  test('exact host is case-insensitive and ignores the port', () => {
    const compiled = compileHostPatterns('admin.example.com');
    expect(matchHostPatterns(compiled, 'admin.example.com')).toEqual({});
    expect(matchHostPatterns(compiled, 'ADMIN.Example.COM')).toEqual({});
    expect(matchHostPatterns(compiled, 'admin.example.com:8080')).toEqual({});
    expect(matchHostPatterns(compiled, 'api.example.com')).toBeNull();
    expect(matchHostPatterns(compiled, 'sub.admin.example.com')).toBeNull();
  });

  test(':sub.example.com captures exactly one label (multi-label does NOT match)', () => {
    const compiled = compileHostPatterns(':sub.example.com');
    expect(matchHostPatterns(compiled, 'acme.example.com')).toEqual({ sub: 'acme' });
    expect(matchHostPatterns(compiled, 'ACME.example.com:3000')).toEqual({ sub: 'acme' });
    expect(matchHostPatterns(compiled, 'a.b.example.com')).toBeNull();
    expect(matchHostPatterns(compiled, 'example.com')).toBeNull();
  });

  test('*.example.com matches one or more sub-domain labels, not the apex', () => {
    const compiled = compileHostPatterns('*.example.com');
    expect(matchHostPatterns(compiled, 'a.example.com')).toEqual({});
    expect(matchHostPatterns(compiled, 'a.b.example.com')).toEqual({});
    expect(matchHostPatterns(compiled, 'x.y.z.example.com')).toEqual({});
    expect(matchHostPatterns(compiled, 'A.B.EXAMPLE.COM:8080')).toEqual({});
    expect(matchHostPatterns(compiled, 'example.com')).toBeNull();
    expect(matchHostPatterns(compiled, 'notexample.com')).toBeNull();
    expect(matchHostPatterns(compiled, 'a.example.org')).toBeNull();
  });

  test('multi-wildcard and param+wildcard patterns compile and match', () => {
    const multi = compileHostPatterns('*.*.example.com');
    expect(matchHostPatterns(multi, 'a.b.example.com')).toEqual({});
    expect(matchHostPatterns(multi, 'a.b.c.example.com')).toEqual({});
    expect(matchHostPatterns(multi, 'a.example.com')).toBeNull();

    const mixed = compileHostPatterns(':sub.*.example.com');
    expect(matchHostPatterns(mixed, 'acme.foo.example.com')).toEqual({ sub: 'acme' });
    expect(matchHostPatterns(mixed, 'acme.a.b.example.com')).toEqual({ sub: 'acme' });
    expect(matchHostPatterns(mixed, 'acme.example.com')).toBeNull();
  });

  test('array patterns match when any pattern matches', () => {
    const compiled = compileHostPatterns(['admin.example.com', ':sub.api.example.com']);
    expect(matchHostPatterns(compiled, 'admin.example.com')).toEqual({});
    expect(matchHostPatterns(compiled, 'x.api.example.com')).toEqual({ sub: 'x' });
    expect(matchHostPatterns(compiled, 'other.example.com')).toBeNull();
  });

  test('null/undefined/empty patterns are unrestricted', () => {
    expect(compileHostPatterns(undefined)).toBeNull();
    expect(compileHostPatterns(null)).toBeNull();
    expect(compileHostPatterns([])).toBeNull();
    expect(matchHostPatterns(null, 'anything.example.com')).toEqual({});
  });

  test('stripHostPort / normalizeHost helpers', () => {
    expect(stripHostPort('admin.example.com:8080')).toBe('admin.example.com');
    expect(stripHostPort('admin.example.com')).toBe('admin.example.com');
    expect(stripHostPort('[::1]:8080')).toBe('[::1]');
    expect(normalizeHost(' ADMIN.Example.com.:80 ')).toBe('admin.example.com');
  });

  test('getRequestHostInfo prefers Host header (port stripped), falls back to URL hostname', () => {
    const withHeader = new Request('http://ignored.local/x', { headers: { Host: 'Admin.Example.com:8080' } });
    expect(getRequestHostInfo(withHeader)).toEqual({
      hostname: 'Admin.Example.com',
      rawHostHeader: 'Admin.Example.com:8080',
    });
    const noHeader = new Request('http://admin.example.com/x');
    expect(getRequestHostInfo(noHeader)).toEqual({
      hostname: 'admin.example.com',
      rawHostHeader: null,
    });
  });

  test('matched host params are stored per request', () => {
    const req = new Request('http://acme.example.com/x');
    expect(getMatchedHostParams(req)).toBeUndefined();
    setMatchedHostParams(req, { sub: 'acme' });
    expect(getMatchedHostParams(req)).toEqual({ sub: 'acme' });
    setMatchedHostParams(req, null);
    expect(getMatchedHostParams(req)).toBeUndefined();
  });
});
