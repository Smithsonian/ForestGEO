export const LOCAL_TIMING_HEADER = 'X-ForestGeo-Local-Timing';
export const LOCAL_TIMING_HEADER_VALUE = '1';

const PHASES = ['auth', 'scope', 'analyze', 'apply'] as const;
const MAX_PHASE_MS = 180000;

export type EditTimingOperation = 'preview' | 'apply';
export type EditServerPhases = Partial<Record<(typeof PHASES)[number], number>>;

export function isLocalTimingOrigin(origin: string): boolean {
  const match = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::([1-9]\d{0,4}))?$/.exec(origin);
  return match !== null && match[0] === origin && (match[1] === undefined || Number(match[1]) <= 65535);
}

export function isLocalEditTimingRequest(request: Pick<Request, 'url' | 'headers'>): boolean {
  try {
    const { headers, url } = request;
    if (headers.get(LOCAL_TIMING_HEADER) !== LOCAL_TIMING_HEADER_VALUE || headers.has('forwarded') || headers.has('via')) return false;

    const requestOrigin = /^http:\/\/[^/?#]+/.exec(url)?.[0];
    const host = headers.get('host');
    const hostOrigin = 'http://' + host;
    if (!requestOrigin || !isLocalTimingOrigin(requestOrigin) || !isLocalTimingOrigin(hostOrigin)) return false;

    const parsed = new URL(url);
    if (parsed.origin !== new URL(hostOrigin).origin) return false;

    // Next supplies these fields even for direct requests, so require their local values when present.
    const forwardedHost = headers.get('x-forwarded-host');
    const forwardedPort = headers.get('x-forwarded-port');
    const forwardedProto = headers.get('x-forwarded-proto');
    const forwardedFor = headers.get('x-forwarded-for');
    return (
      (forwardedHost === null || forwardedHost === host) &&
      (forwardedPort === null || forwardedPort === (parsed.port || '80')) &&
      (forwardedProto === null || forwardedProto === 'http') &&
      (forwardedFor === null || forwardedFor === '127.0.0.1' || forwardedFor === '::1' || forwardedFor === '::ffff:127.0.0.1') &&
      !headers.has('x-real-ip')
    );
  } catch {
    return false;
  }
}

function validDuration(duration: number | undefined): duration is number {
  return duration !== undefined && Number.isFinite(duration) && duration >= 0 && duration <= MAX_PHASE_MS;
}

export function formatEditServerTiming(phases: EditServerPhases): string | undefined {
  const entries = [];
  for (const phase of PHASES) {
    const duration = phases[phase];
    if (validDuration(duration)) entries.push(`${phase};dur=${Math.round(duration)}`);
  }
  return entries.length ? entries.join(', ') : undefined;
}

export function parseEditServerTiming(header: string | null, operation: EditTimingOperation): EditServerPhases | undefined {
  if (!header) return undefined;

  const phases: EditServerPhases = {};
  const seen = new Set<string>();
  // Only commas outside quoted descriptions separate metrics.
  for (const [, entry] of header.matchAll(/((?:[^",]|"(?:[^"\\]|\\.)*")*)(?:,|$)/gy)) {
    const [name, ...parameters] = entry.trim().split(';');
    const phase = PHASES.find(phase => phase === name);
    if (!phase || (operation === 'preview' ? phase === 'apply' : phase === 'analyze')) continue;
    if (seen.has(phase)) {
      delete phases[phase];
      continue;
    }
    seen.add(phase);

    const match = parameters.length === 1 ? /^dur=(\d+(?:\.\d+)?)$/.exec(parameters[0]) : null;
    const duration = match ? Number(match[1]) : undefined;
    if (validDuration(duration)) phases[phase] = Math.round(duration);
  }
  return Object.keys(phases).length ? phases : undefined;
}
