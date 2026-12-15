import { describe, expect, it } from 'vitest';
import { formatEditServerTiming, isLocalEditTimingRequest, parseEditServerTiming } from './edit-server-timing';

describe('edit Server-Timing', () => {
  it('formats only fixed phase names and rounds in-range durations', () => {
    const timings = { apply: 180000, auth: 0, scope: 4.6, analyze: -0.4, other: 9 };
    expect(formatEditServerTiming(timings)).toBe('auth;dur=0, scope;dur=5, apply;dur=180000');
    expect(formatEditServerTiming({ auth: Infinity, scope: NaN, analyze: 180000.1 })).toBeUndefined();
  });

  it('omits duplicate, foreign, malformed and out-of-range fields', () => {
    expect(parseEditServerTiming('auth;dur=1, auth;dur=2, scope;dur=7, analyze;dur=3, foreign;dur=6, apply;dur=8', 'preview')).toEqual({
      scope: 7,
      analyze: 3
    });
    expect(parseEditServerTiming('auth;dur=1, auth;dur=no, scope;dur=180001, apply;dur=+1', 'apply')).toBeUndefined();
    expect(parseEditServerTiming('Auth;dur=1, auth;dur=1e2, scope;dur=2;desc="text", apply;dur=4.5', 'apply')).toEqual({ apply: 5 });
    expect(parseEditServerTiming('auth;dur=0, scope;dur=180000', 'apply')).toEqual({ auth: 0, scope: 180000 });
    expect(parseEditServerTiming('foreign;desc="text,auth;dur=19,more text", apply;dur=6', 'apply')).toEqual({ apply: 6 });
    expect(parseEditServerTiming('scope;dur=7, foreign;desc="text,apply;dur=19,tail', 'apply')).toEqual({ scope: 7 });
    expect(parseEditServerTiming(null, 'preview')).toBeUndefined();
  });

  it.each(['localhost:3000', '127.0.0.1:3000', 'localhost'])('accepts matching loopback signals for %s', host => {
    const headers = new Headers({
      host,
      'X-ForestGeo-Local-Timing': '1',
      'x-forwarded-host': host,
      'x-forwarded-for': '::ffff:127.0.0.1',
      'x-forwarded-proto': 'http',
      'x-forwarded-port': host.includes(':') ? '3000' : '80'
    });
    expect(isLocalEditTimingRequest({ url: 'http://' + host + '/api/edits/preview', headers })).toBe(true);
    for (const forwardedFor of ['192.0.2.1', '127.0.0.1, 127.0.0.1']) {
      headers.set('x-forwarded-for', forwardedFor);
      expect(isLocalEditTimingRequest({ url: 'http://' + host + '/api/edits/preview', headers })).toBe(false);
    }
  });

  describe('Next loopback requests', () => {
    const url = 'http://localhost:3000/api/edits/preview';
    const localHeaders = {
      host: 'localhost:3000',
      'X-ForestGeo-Local-Timing': '1',
      'x-forwarded-host': 'localhost:3000',
      'x-forwarded-for': '::ffff:127.0.0.1',
      'x-forwarded-proto': 'http',
      'x-forwarded-port': '3000'
    };

    it('accepts matching local headers', () => {
      expect(isLocalEditTimingRequest({ url, headers: new Headers(localHeaders) })).toBe(true);
    });

    it.each([
      ['Via', '1.1 proxy'],
      ['X-Real-IP', '127.0.0.1'],
      ['x-forwarded-proto', 'https'],
      ['x-forwarded-port', '3001']
    ])('rejects %s with value %s', (name, value) => {
      const headers = new Headers(localHeaders);
      headers.set(name, value);
      expect(isLocalEditTimingRequest({ url, headers })).toBe(false);
    });
  });

  it.each(['http://LOCALHOST', 'http://127.1', 'http://localhost:00080', 'http://localhost@localhost', 'http://localhost:65536', 'malformed'])(
    'rejects noncanonical or malformed URLs %s',
    url => {
      expect(isLocalEditTimingRequest({ url, headers: new Headers({ host: 'localhost', 'X-ForestGeo-Local-Timing': '1' }) })).toBe(false);
    }
  );

  it('ignores header access failures', () => {
    const request = {
      url: 'http://localhost',
      get headers(): Headers {
        throw new Error('header access failed');
      }
    };
    expect(isLocalEditTimingRequest(request)).toBe(false);
  });
});
