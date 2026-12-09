import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { getAppInsights } from './applicationinsights';
import ailogger from './ailogger';

// The global test setup replaces @/ailogger with a stub; this suite tests the
// real implementation, so restore it and control only the AI accessor.
vi.unmock('@/ailogger');
vi.mock('./applicationinsights', () => ({
  getAppInsights: vi.fn(() => null)
}));

// Regression test for the initialization race: ailogger is a module-level
// singleton, so it is constructed the moment any page chunk imports it —
// usually BEFORE the Providers useEffect calls initializeAppInsights. The old
// implementation captured getAppInsights() once in the constructor, leaving
// the logger permanently detached (all telemetry silently dropped) whenever
// it lost that race. The logger must resolve the instance lazily instead.
describe('ailogger late-initialization binding', () => {
  const mockGetAppInsights = getAppInsights as Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAppInsights.mockReturnValue(null);
  });

  it('does not throw when Application Insights is not initialized yet', () => {
    expect(() => ailogger.event('pre-init-event')).not.toThrow();
    expect(() => ailogger.error('pre-init-error')).not.toThrow();
  });

  it('delivers telemetry emitted AFTER Application Insights initializes, even though the logger was constructed before', () => {
    // Simulate the race being lost at import time…
    ailogger.event('dropped-while-uninitialized');

    // …then Application Insights coming up (Providers useEffect ran).
    const trackEvent = vi.fn();
    const trackTrace = vi.fn();
    const trackException = vi.fn();
    mockGetAppInsights.mockReturnValue({ trackEvent, trackTrace, trackException });

    ailogger.event('login-failure-displayed', { reason: 'user-not-provisioned', email: 'someone@example.com' });
    expect(trackEvent).toHaveBeenCalledWith(
      { name: 'login-failure-displayed' },
      expect.objectContaining({ reason: 'user-not-provisioned', email: 'someone@example.com' })
    );

    ailogger.error('late error', new Error('boom'));
    expect(trackException).toHaveBeenCalledTimes(1);
    expect(trackTrace).toHaveBeenCalled();
  });

  it('survives getAppInsights throwing and falls back to console', () => {
    mockGetAppInsights.mockImplementation(() => {
      throw new Error('accessor exploded');
    });
    expect(() => ailogger.warn('still logs to console')).not.toThrow();
  });
});

// The web SDK's SeverityLevel enum is Verbose 0, Information 1, Warning 2, Error 3, Critical 4. The
// logger once sent each level one step too high, so warnings were stored as errors, errors as
// critical, and critical as an out-of-range 5 (#433).
describe('ailogger severity levels', () => {
  const mockGetAppInsights = getAppInsights as Mock;
  const APP_INSIGHTS_SEVERITY = { verbose: 0, information: 1, warning: 2, error: 3, critical: 4 } as const;

  it('sends each log level with the matching Application Insights severity', () => {
    const trackTrace = vi.fn();
    const trackException = vi.fn();
    mockGetAppInsights.mockReturnValue({ trackEvent: vi.fn(), trackTrace, trackException });

    ailogger.debug('debug message');
    ailogger.info('info message');
    ailogger.warn('warn message');
    ailogger.error('error message', new Error('error cause'));
    ailogger.critical('critical message', new Error('critical cause'));

    const traceSeverities = Object.fromEntries(trackTrace.mock.calls.map(([trace]) => [trace.message, trace.severityLevel]));
    const exceptionSeverities = trackException.mock.calls.map(([exception]) => [exception.exception.message, exception.severityLevel]);
    console.log('[#433 severity] traces:', JSON.stringify(traceSeverities), 'exceptions:', JSON.stringify(exceptionSeverities));
    expect(traceSeverities).toEqual({
      'debug message': APP_INSIGHTS_SEVERITY.verbose,
      'info message': APP_INSIGHTS_SEVERITY.information,
      'warn message': APP_INSIGHTS_SEVERITY.warning,
      'error message': APP_INSIGHTS_SEVERITY.error,
      'critical message': APP_INSIGHTS_SEVERITY.critical
    });
    expect(exceptionSeverities).toEqual([
      ['error cause', APP_INSIGHTS_SEVERITY.error],
      ['critical cause', APP_INSIGHTS_SEVERITY.critical]
    ]);
  });
});
