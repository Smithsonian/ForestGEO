// @vitest-environment node
/**
 * ailogger in the Node server process (#433): with no browser SDK it must hand every call to the
 * sink instrumentation-node registers, so server errors reach App Insights instead of only the
 * App Service console (whose logs are off).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { getAppInsights } from './applicationinsights';
import ailogger from './ailogger';
import { getServerTelemetrySink, registerServerTelemetrySink, type ServerTelemetrySink } from './lib/telemetry/server-telemetry-registry';

vi.unmock('@/ailogger');
vi.mock('./applicationinsights', () => ({
  getAppInsights: vi.fn(() => null)
}));

const SEVERITY = { verbose: 0, information: 1, warning: 2, error: 3, critical: 4 } as const;

function makeRecordingSink(): ServerTelemetrySink & { [K in keyof ServerTelemetrySink]: Mock } {
  return {
    trackException: vi.fn(),
    trackTrace: vi.fn(),
    trackEvent: vi.fn(),
    trackMetric: vi.fn(),
    flush: vi.fn(async () => {}),
    stop: vi.fn()
  };
}

describe('ailogger on the server', () => {
  const mockGetAppInsights = getAppInsights as Mock;
  let sink: ReturnType<typeof makeRecordingSink>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAppInsights.mockReturnValue(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    sink = makeRecordingSink();
    registerServerTelemetrySink(sink);
  });

  afterEach(() => {
    registerServerTelemetrySink(null);
    vi.restoreAllMocks();
  });

  it('runs without a window, so it takes the server path', () => {
    expect(typeof window).toBe('undefined');
  });

  it('sends a server error to the sink as an exception and a trace, tagged as server telemetry', () => {
    const failure = new Error('ER_LOCK_WAIT_TIMEOUT');

    ailogger.error('ctfs-sql export failed', failure, { schema: 'forestgeo_testing', appCensusId: 4 });

    console.log(
      '[#433 server error] exception calls:',
      JSON.stringify(sink.trackException.mock.calls),
      'trace calls:',
      JSON.stringify(sink.trackTrace.mock.calls)
    );
    expect(sink.trackException).toHaveBeenCalledTimes(1);
    const [exception, severity, properties] = sink.trackException.mock.calls[0];
    expect(exception).toBe(failure);
    expect(severity).toBe(SEVERITY.error);
    expect(properties).toMatchObject({ schema: 'forestgeo_testing', appCensusId: 4, name: 'Error', stack: failure.stack, logger: 'server' });
    expect(sink.trackTrace).toHaveBeenCalledWith('ctfs-sql export failed', SEVERITY.error, expect.objectContaining({ logger: 'server' }));
  });

  it('builds an exception from the message when the caller passes no error', () => {
    ailogger.critical('pool exhausted');

    const [exception, severity] = sink.trackException.mock.calls[0];
    expect(exception).toBeInstanceOf(Error);
    expect((exception as Error).message).toBe('pool exhausted');
    expect(severity).toBe(SEVERITY.critical);
  });

  it('sends traces, events and metrics with their severities', () => {
    ailogger.debug('debug line');
    ailogger.info('upload.sweeper.startup', { dispatched: 2 });
    ailogger.warn('instrumentation.pool_unavailable', { errorMessage: 'ECONNREFUSED' });
    ailogger.event('ctfs-sql export generated', { measurementCount: 156 });
    ailogger.metric('upload.rows', 25000, { schema: 'forestgeo_mpala' });

    expect(sink.trackTrace.mock.calls.map(([message, severity]) => [message, severity])).toEqual([
      ['debug line', SEVERITY.verbose],
      ['upload.sweeper.startup', SEVERITY.information],
      ['instrumentation.pool_unavailable', SEVERITY.warning]
    ]);
    expect(sink.trackEvent).toHaveBeenCalledWith('ctfs-sql export generated', expect.objectContaining({ measurementCount: 156, logger: 'server' }));
    expect(sink.trackMetric).toHaveBeenCalledWith('upload.rows', 25000, expect.objectContaining({ schema: 'forestgeo_mpala' }));
  });

  it('prefers an initialized browser SDK and leaves the sink alone', () => {
    const browser = { trackTrace: vi.fn(), trackException: vi.fn(), trackEvent: vi.fn(), trackMetric: vi.fn() };
    mockGetAppInsights.mockReturnValue(browser);

    ailogger.warn('only once');

    expect(browser.trackTrace).toHaveBeenCalledTimes(1);
    expect(sink.trackTrace).not.toHaveBeenCalled();
  });

  it('keeps logging to the console and never throws when the sink throws', () => {
    sink.trackException.mockImplementation(() => {
      throw new Error('sink exploded');
    });

    expect(() => ailogger.error('still reported', new Error('cause'))).not.toThrow();
    expect(console.error).toHaveBeenCalledWith('[ERROR] still reported', expect.objectContaining({ logger: 'server' }));
  });

  it('logs to the console only when no sink is registered', () => {
    registerServerTelemetrySink(null);

    expect(() => ailogger.error('no sink', new Error('cause'))).not.toThrow();
    expect(sink.trackException).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('[ERROR] no sink', expect.anything());
  });
});

describe('registerServerTelemetrySink', () => {
  afterEach(() => registerServerTelemetrySink(null));

  it('stops the sink it replaces, so a re-evaluated instrumentation never leaves two flush timers running', () => {
    const first = makeRecordingSink();
    const second = makeRecordingSink();

    registerServerTelemetrySink(first);
    registerServerTelemetrySink(second);

    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(second.stop).not.toHaveBeenCalled();
    expect(getServerTelemetrySink()).toBe(second);

    registerServerTelemetrySink(null);
    expect(second.stop).toHaveBeenCalledTimes(1);
    expect(getServerTelemetrySink()).toBeNull();
  });
});
