import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startInteraction, type InteractionOptions, type InteractionRecord } from './interaction';

const ID = '12345678-1234-4234-9234-123456789abc';
const INACTIVITY_MS = 180000;

describe('local species interaction', () => {
  let emit: ReturnType<typeof vi.fn<(record: InteractionRecord) => void>>;
  let now: number;

  beforeEach(() => {
    now = 1000;
    emit = vi.fn();
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(ID);
    vi.stubEnv('NEXT_PUBLIC_FORESTGEO_LOCAL_TIMING', '1');
    vi.stubEnv('NEXT_PUBLIC_FORESTGEO_TIMING_BUILD', '0a89c64c1e64');
    vi.stubGlobal('window', { location: { origin: 'http://localhost:3000' }, __forestGeoLocalTiming: { emit, full: true } });
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    expect(fetch).not.toHaveBeenCalled();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function start(options: Partial<InteractionOptions> = {}) {
    return startInteraction({ origin: now, refreshStrategy: 'paginated', sizeBucket: 'under-10k', ...options });
  }

  function advance(ms: number) {
    now += ms;
    vi.advanceTimersByTime(ms);
  }

  it('is completely inert without all three gates', () => {
    vi.stubEnv('NEXT_PUBLIC_FORESTGEO_LOCAL_TIMING', undefined);
    expect(start()).toBeUndefined();
    vi.stubEnv('NEXT_PUBLIC_FORESTGEO_LOCAL_TIMING', '1');
    for (const origin of ['https://localhost:3000', 'http://localhost.example.invalid', 'http://127.1', 'http://LOCALHOST', 'http://localhost/path']) {
      vi.stubGlobal('window', { location: { origin }, __forestGeoLocalTiming: { emit } });
      expect(start()).toBeUndefined();
    }
    vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:3000' } });
    expect(start()).toBeUndefined();
    vi.stubGlobal('window', undefined);
    expect(start()).toBeUndefined();
    expect(crypto.randomUUID).not.toHaveBeenCalled();
    expect(performance.now).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(emit).not.toHaveBeenCalled();
  });

  it('builds exactly one closed record and measures two parallel requests in 60 ms elapsed', () => {
    const random = vi.fn(() => 0.9);
    const handle = start({ filteredTotal: true, random, value: 'omit me' } as Partial<InteractionOptions>)!;
    handle.mark('acknowledged');
    handle.update({
      lookupAtIntent: 'loading',
      lookupAtSave: 'ready',
      lookupProvenanceAtSave: 'current',
      selected: true,
      speciesInDiff: true,
      previewAffectedCount: 4,
      appliedAffectedCount: 4
    });
    const preview = handle.startRequest('preview')!;
    const apply = handle.startRequest('apply')!;
    advance(60);
    preview.response(new Response(null, { headers: { 'Content-Length': '123', 'Server-Timing': 'analyze;dur=13, apply;dur=100, other;dur=80' } }));
    apply.response(new Response(null, { headers: { 'Server-Timing': 'auth;dur=1, scope;dur=2, apply;dur=32' } }));
    preview.error();
    handle.mark('settled');
    handle.finish({ outcome: 'success', write: 'confirmed' });
    handle.finish({ outcome: 'failed', write: 'unknown' });

    expect(emit.mock.calls).toEqual([
      [
        {
          operation: 'view-data.species',
          id: ID,
          build: '0a89c64c1e64',
          outcome: 'success',
          write: 'confirmed',
          refreshStrategy: 'paginated',
          sizeBucket: 'under-10k',
          filteredTotal: true,
          elapsedMs: 60,
          marks: { acknowledged: 0, settled: 60 },
          observations: {
            lookupAtIntent: 'loading',
            lookupAtSave: 'ready',
            lookupProvenanceAtSave: 'current',
            selected: true,
            speciesInDiff: true,
            previewAffectedCount: 4,
            appliedAffectedCount: 4
          },
          requests: [
            { operation: 'preview', sequence: 1, elapsedMs: 60, status: 200, bytes: 123, phases: { analyze: 13 } },
            { operation: 'apply', sequence: 2, elapsedMs: 60, status: 200, phases: { auth: 1, scope: 2, apply: 32 } }
          ],
          requestOverflow: 0
        }
      ]
    ]);
    expect(random).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('omits arbitrary values and invalid metadata at runtime', () => {
    vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1' }, __forestGeoLocalTiming: { emit } });
    vi.stubEnv('NEXT_PUBLIC_FORESTGEO_TIMING_BUILD', 'committed via a private URL');
    const handle = start({ refreshStrategy: 'some internal key', sizeBucket: '342', filteredTotal: 'true' } as unknown as Partial<InteractionOptions>)!;
    handle.mark('https://example.invalid' as 'save');
    handle.mark('save');
    advance(2);
    handle.mark('save');
    handle.update({
      lookupAtIntent: 'speciesCode',
      selected: 123,
      lostInput: true,
      previewAffectedCount: -1,
      returnedRowCount: 0,
      appliedAffectedCount: Number.MAX_SAFE_INTEGER + 1,
      payload: { private: 'omit me' }
    } as unknown as Parameters<typeof handle.update>[0]);
    expect(handle.startRequest('sensitive key' as 'grid')).toBeUndefined();
    const response = new Response(null, {
      status: 422,
      statusText: 'omit this text',
      headers: { 'Content-Length': '10, 10', 'Server-Timing': 'auth;dur=4', 'Other-Header': 'omit me' }
    });
    handle.startRequest('grid')!.response(response, 2.5);
    handle.startRequest('validation')!.error();
    handle.finish({ outcome: 'failed', write: 'unknown' });

    expect(emit.mock.calls[0][0]).toStrictEqual({
      operation: 'view-data.species',
      id: ID,
      build: 'unknown',
      outcome: 'failed',
      write: 'unknown',
      refreshStrategy: 'unknown',
      sizeBucket: 'unknown',
      elapsedMs: 2,
      marks: { save: 0 },
      observations: { lostInput: true, returnedRowCount: 0 },
      requests: [
        { operation: 'grid', sequence: 1, elapsedMs: 0, status: 422 },
        { operation: 'validation', sequence: 2, elapsedMs: 0 }
      ],
      requestOverflow: 0
    });
  });

  it.each(['4.5', '-1', '+2', '1e3', '9007199254740992', ''])('ignores invalid Content-Length %j', length => {
    const handle = start()!;
    handle.startRequest('grid')!.response(new Response(null, { headers: { 'Content-Length': length } }), 0);
    handle.finish({ outcome: 'success', write: 'confirmed' });
    expect(emit.mock.calls[0][0].requests).toStrictEqual([{ operation: 'grid', sequence: 1, elapsedMs: 0, status: 200, count: 0 }]);
  });

  it('uses a strict sample boundary only for routine success and samples once at completion', () => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost' }, __forestGeoLocalTiming: { emit, full: 'true' } });
    const random = vi.fn().mockReturnValueOnce(0.09999).mockReturnValueOnce(0.1);
    const kept = start({ random })!;
    const omitted = start({ random })!;
    const loss = start({ random })!;
    const mixed = start({ random })!;
    expect(random).not.toHaveBeenCalled();
    kept.finish({ outcome: 'success', write: 'confirmed' });
    omitted.finish({ outcome: 'success', write: 'confirmed' });
    omitted.finish({ outcome: 'success', write: 'confirmed' });
    loss.finish({ outcome: 'lost-input', write: 'none' });
    mixed.update({ lostInput: true });
    mixed.finish({ outcome: 'success', write: 'confirmed' });

    expect(random).toHaveBeenCalledTimes(2);
    expect(emit.mock.calls.map(([record]) => record.outcome)).toEqual(['success', 'lost-input', 'success']);
    expect(emit.mock.calls[2][0].observations).toEqual({ lostInput: true });
  });

  it('preserves the originating clock and renews on stage and request progress', () => {
    const handle = start({ origin: 940 })!;
    advance(INACTIVITY_MS - 1);
    handle.mark('save');
    advance(INACTIVITY_MS - 1);
    const pending = handle.startRequest('preview')!;
    advance(INACTIVITY_MS - 1);
    pending.response(new Response(null, { status: 409 }));
    advance(INACTIVITY_MS - 1);
    expect(emit).not.toHaveBeenCalled();
    advance(1);
    expect(emit.mock.calls[0][0]).toMatchObject({
      elapsedMs: 60 + 4 * INACTIVITY_MS - 3,
      outcome: 'timeout',
      write: 'none',
      marks: { save: 60 + INACTIVITY_MS - 1 },
      requests: [{ operation: 'preview', sequence: 1, status: 409, elapsedMs: INACTIVITY_MS - 1 }]
    });
  });

  it('pauses a mounted decision without truncating elapsed wall time and snapshots the latest acknowledged write', () => {
    let write: 'none' | 'confirmed' = 'none';
    const cleanup = vi.fn();
    const cleanupCountsAtDelivery: number[] = [];
    emit.mockImplementation(() => {
      cleanupCountsAtDelivery.push(cleanup.mock.calls.length);
    });
    const handle = start({ getTimeoutWrite: () => write })!;
    handle.addCleanup(cleanup);
    handle.pauseInactivity();
    advance(INACTIVITY_MS * 2);
    expect(vi.getTimerCount()).toBe(0);
    expect(emit).not.toHaveBeenCalled();
    handle.resumeInactivity();
    handle.startRequest('apply')!.response(new Response(null));
    write = 'confirmed';
    advance(INACTIVITY_MS);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({ elapsedMs: INACTIVITY_MS * 3, outcome: 'timeout', write: 'confirmed' });
    expect(cleanupCountsAtDelivery).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('caps detail at sixteen starts but recognizes an overflowed Apply as in flight on timeout', () => {
    const handle = start()!;
    for (let index = 0; index < 16; index++) {
      handle.startRequest('grid')!.response(new Response(null));
    }
    const late = handle.startRequest('apply')!;
    advance(INACTIVITY_MS);
    const [record] = emit.mock.calls[0];
    expect(record).toMatchObject({ outcome: 'timeout', write: 'unknown', requestOverflow: 1 });
    expect(record.requests.map(request => request.sequence)).toEqual(Array.from({ length: 16 }, (_, index) => index + 1));
    late.response(new Response(null));
    handle.mark('settled');
    handle.update({ appliedAffectedCount: 19 });
    expect(handle.startRequest('grid')).toBeUndefined();
    expect(record.observations).toStrictEqual({});
    expect(record.marks).toStrictEqual({});
    expect(emit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('isolates concurrent attempts and delivers only the first settlement from each request', () => {
    const secondID = '22345678-1234-4234-9234-123456789abc';
    const first = start()!;
    vi.mocked(crypto.randomUUID).mockReturnValue(secondID);
    const second = start()!;
    const firstRequest = first.startRequest('apply')!;
    const secondRequest = second.startRequest('preview')!;
    advance(4);
    secondRequest.response(new Response(null, { status: 423 }));
    secondRequest.response(new Response(null));
    second.finish({ outcome: 'blocked', write: 'none' });
    advance(2);
    firstRequest.error();
    firstRequest.response(new Response(null));
    first.finish({ outcome: 'failed', write: 'unknown' });

    expect(emit.mock.calls.map(([record]) => [record.id, record.requests])).toStrictEqual([
      [secondID, [{ operation: 'preview', sequence: 1, elapsedMs: 4, status: 423 }]],
      [ID, [{ operation: 'apply', sequence: 1, elapsedMs: 6 }]]
    ]);
  });

  it('keeps response status when header collection fails and ignores timing from redirects and errors', () => {
    const handle = start()!;
    const headers = new Headers({ 'Server-Timing': 'auth;dur=5, apply;dur=7' });
    handle.startRequest('apply')!.response({ status: 200, headers, redirected: true });
    handle.startRequest('apply')!.response(new Response(null, { status: 500, headers }));
    handle.startRequest('apply')!.response({
      status: 200,
      redirected: false,
      get headers(): Headers {
        throw new Error('headers unavailable');
      }
    });
    handle.finish({ outcome: 'failed', write: 'unknown' });

    expect(emit.mock.calls[0][0].requests).toStrictEqual([
      { operation: 'apply', sequence: 1, elapsedMs: 0, status: 200 },
      { operation: 'apply', sequence: 2, elapsedMs: 0, status: 500 },
      { operation: 'apply', sequence: 3, elapsedMs: 0, status: 200 }
    ]);
  });

  it('keeps terminal delivery available when the timer or elapsed clock fails', () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
      throw new Error('timer unavailable');
    });
    const handle = start()!;
    vi.mocked(performance.now).mockImplementation(() => {
      throw new Error('clock unavailable');
    });
    expect(() => handle.mark('save')).not.toThrow();
    expect(() => handle.finish({ outcome: 'cancelled', write: 'none' })).not.toThrow();
    const [record] = emit.mock.calls[0];
    expect(record).toMatchObject({ outcome: 'cancelled', write: 'none', marks: {} });
    expect(record).not.toHaveProperty('elapsedMs');
    expect(record.marks).not.toHaveProperty('save');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('records a recovered Save gesture at its original timestamp', () => {
    const handle = start({ origin: now - 50 })!;
    handle.mark('save', now - 50);
    handle.mark('reviewVisible', now - 51);
    handle.mark('settled');
    handle.finish({ outcome: 'blocked', write: 'none' });
    expect(emit.mock.calls[0][0].marks).toStrictEqual({ save: 0, settled: 50 });
  });

  it('contains cleanup, ID, sink and random failures, including asynchronous sink rejection', async () => {
    vi.mocked(crypto.randomUUID).mockImplementationOnce(() => {
      throw new Error('local ID failure');
    });
    expect(start()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    emit.mockImplementationOnce(() => {
      throw new Error('sink threw');
    });
    emit.mockImplementationOnce(async () => {
      throw new Error('sink rejected');
    });
    const otherCleanup = vi.fn();
    const removedCleanup = vi.fn();
    const first = start()!;
    first.addCleanup(() => {
      throw new Error('cleanup threw');
    });
    first.addCleanup(async () => {
      throw new Error('cleanup rejected');
    });
    first.addCleanup(otherCleanup);
    first.addCleanup(removedCleanup)();
    expect(() => first.finish({ outcome: 'failed', write: 'none' })).not.toThrow();
    expect(() => start()!.finish({ outcome: 'failed', write: 'none' })).not.toThrow();
    vi.stubGlobal('window', { location: { origin: 'http://localhost' }, __forestGeoLocalTiming: { emit } });
    const random = () => {
      throw new Error('random threw');
    };
    expect(() => start({ random })!.finish({ outcome: 'success', write: 'confirmed' })).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(otherCleanup).toHaveBeenCalledTimes(1);
    expect(removedCleanup).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
