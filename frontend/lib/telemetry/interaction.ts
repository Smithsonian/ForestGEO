import { isLocalTimingOrigin, parseEditServerTiming, type EditServerPhases } from './edit-server-timing';

const INACTIVITY_MS = 180000;
const REQUEST_LIMIT = 16;
const SAMPLE_RATE = 0.1;
const OUTCOMES = [
  'lost-input',
  'unchanged',
  'already-current',
  'blocked',
  'failed',
  'cancelled',
  'superseded',
  'timeout',
  'committed-read-failed',
  'success'
] as const;
const WRITES = ['none', 'unknown', 'confirmed'] as const;
const REFRESH_STRATEGIES = ['unknown', 'none', 'paginated', 'infinite'] as const;
const SIZE_BUCKETS = ['unknown', 'under-10k', '10k-99k', '100k+'] as const;
const LOOKUP_AVAILABILITY = ['unknown', 'loading', 'failed', 'empty', 'ready'] as const;
const LOOKUP_PROVENANCE = ['unknown', 'current', 'stale'] as const;
const MARKS = ['acknowledged', 'save', 'confirm', 'reviewVisible', 'applyUsable', 'apply', 'applyResponse', 'failed', 'settled'] as const;
const OPERATIONS = ['preview', 'apply', 'validation', 'grid'] as const;

export type InteractionOutcome = (typeof OUTCOMES)[number];
export type InteractionWrite = (typeof WRITES)[number];
export type InteractionMark = (typeof MARKS)[number];
export type InteractionOperation = (typeof OPERATIONS)[number];
export type InteractionRefreshStrategy = (typeof REFRESH_STRATEGIES)[number];
export type InteractionSizeBucket = (typeof SIZE_BUCKETS)[number];
export type InteractionLookupAvailability = (typeof LOOKUP_AVAILABILITY)[number];
export type InteractionLookupProvenance = (typeof LOOKUP_PROVENANCE)[number];

export interface InteractionOptions {
  origin: number;
  refreshStrategy: InteractionRefreshStrategy;
  sizeBucket: InteractionSizeBucket;
  filteredTotal?: boolean;
  random?: () => number;
  getTimeoutWrite?: () => InteractionWrite;
}

export interface InteractionObservations {
  lookupAtIntent?: InteractionLookupAvailability;
  lookupAtSave?: InteractionLookupAvailability;
  lookupProvenanceAtIntent?: InteractionLookupProvenance;
  lookupProvenanceAtSave?: InteractionLookupProvenance;
  selected?: boolean;
  restoredOriginal?: boolean;
  speciesInDiff?: boolean;
  lostInput?: boolean;
  previewAffectedCount?: number;
  returnedRowCount?: number;
  appliedAffectedCount?: number;
}

export interface InteractionTerminal {
  outcome: InteractionOutcome;
  write: InteractionWrite;
}

export interface InteractionRequestRecord {
  operation: InteractionOperation;
  sequence: number;
  elapsedMs?: number;
  status?: number;
  count?: number;
  bytes?: number;
  phases?: EditServerPhases;
}

export interface InteractionRecord extends InteractionTerminal {
  operation: 'view-data.species';
  id: string;
  build: string;
  refreshStrategy: InteractionRefreshStrategy;
  sizeBucket: InteractionSizeBucket;
  filteredTotal?: boolean;
  elapsedMs?: number;
  marks: Partial<Record<InteractionMark, number>>;
  observations: InteractionObservations;
  requests: InteractionRequestRecord[];
  requestOverflow: number;
}

export interface InteractionRequest {
  response(response: Pick<Response, 'status' | 'headers' | 'redirected'>, count?: number): void;
  error(): void;
}

type Cleanup = () => void | Promise<void>;

export interface InteractionHandle {
  mark(mark: InteractionMark, at?: number): void;
  touch(): void;
  pauseInactivity(): void;
  resumeInactivity(): void;
  update(observations: InteractionObservations): void;
  startRequest(operation: InteractionOperation): InteractionRequest | undefined;
  addCleanup(cleanup: Cleanup): () => void;
  finish(terminal: InteractionTerminal): void;
}

declare global {
  interface Window {
    __forestGeoLocalTiming?: {
      full?: boolean;
      emit(record: InteractionRecord): void | Promise<void>;
    };
  }
}

function observe<T>(callback: () => T): T | undefined {
  try {
    return callback();
  } catch {
    return undefined;
  }
}

function runObservation(callback: Cleanup) {
  const pending = observe(callback);
  if (pending) void Promise.resolve(pending).catch(() => undefined);
}

function elapsedSince(origin: number | undefined, at?: number): number | undefined {
  if (origin === undefined) return undefined;
  const now = at ?? observe(() => performance.now());
  if (now === undefined || !Number.isFinite(now) || now < origin) return undefined;
  const elapsed = Math.round(now - origin);
  return Number.isSafeInteger(elapsed) ? elapsed : undefined;
}

function isCount(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

export function startInteraction(options: InteractionOptions): InteractionHandle | undefined {
  if (process.env.NEXT_PUBLIC_FORESTGEO_LOCAL_TIMING !== '1' || typeof window === 'undefined') return undefined;

  return observe(() => {
    if (!isLocalTimingOrigin(window.location.origin)) return undefined;
    const sink = window.__forestGeoLocalTiming;
    const sinkEmit = sink?.emit;
    if (!sink || typeof sinkEmit !== 'function') return undefined;
    const emit = sinkEmit.bind(sink);

    const id = crypto.randomUUID();
    const build = process.env.NEXT_PUBLIC_FORESTGEO_TIMING_BUILD;
    const { origin, refreshStrategy, sizeBucket, filteredTotal, random = Math.random, getTimeoutWrite } = options;
    if (!Number.isFinite(origin) || origin < 0) return undefined;

    const record: InteractionRecord = {
      operation: 'view-data.species',
      id,
      build: build && /^[0-9a-f]{7,12}$/.test(build) ? build : 'unknown',
      outcome: 'failed',
      write: 'unknown',
      refreshStrategy: REFRESH_STRATEGIES.includes(refreshStrategy) ? refreshStrategy : 'unknown',
      sizeBucket: SIZE_BUCKETS.includes(sizeBucket) ? sizeBucket : 'unknown',
      marks: {},
      observations: {},
      requests: [],
      requestOverflow: 0
    };
    if (typeof filteredTotal === 'boolean') record.filteredTotal = filteredTotal;

    const cleanups = new Set<Cleanup>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let paused = false;
    let finished = false;
    let sequence = 0;
    let inFlightApply = 0;

    function clearTimer() {
      if (timer !== undefined) {
        observe(() => clearTimeout(timer));
        timer = undefined;
      }
    }

    function finish(terminal: InteractionTerminal) {
      if (finished) return;
      finished = true;
      clearTimer();
      const elapsed = elapsedSince(origin);
      if (elapsed !== undefined) record.elapsedMs = elapsed;
      for (const cleanup of cleanups) runObservation(cleanup);
      cleanups.clear();

      runObservation(() => {
        const { outcome, write } = terminal;
        if (OUTCOMES.includes(outcome)) record.outcome = outcome;
        if (WRITES.includes(write)) record.write = write;
        const routineSuccess = record.outcome === 'success' && record.write === 'confirmed' && !record.observations.lostInput;
        if (routineSuccess && sink?.full !== true && !(random() < SAMPLE_RATE)) return;
        return emit(record);
      });
    }

    function touch() {
      if (finished || paused) return;
      clearTimer();
      timer = observe(() =>
        setTimeout(() => {
          const snapshot = getTimeoutWrite && observe(getTimeoutWrite);
          const write = snapshot && WRITES.includes(snapshot) ? snapshot : inFlightApply ? 'unknown' : 'none';
          finish({ outcome: 'timeout', write });
        }, INACTIVITY_MS)
      );
    }

    function update(values: InteractionObservations) {
      if (finished) return;
      observe(() => {
        const target = record.observations;
        const {
          lookupAtIntent,
          lookupAtSave,
          lookupProvenanceAtIntent,
          lookupProvenanceAtSave,
          selected,
          restoredOriginal,
          speciesInDiff,
          lostInput,
          previewAffectedCount,
          returnedRowCount,
          appliedAffectedCount
        } = values;
        if (lookupAtIntent !== undefined && LOOKUP_AVAILABILITY.includes(lookupAtIntent)) target.lookupAtIntent = lookupAtIntent;
        if (lookupAtSave !== undefined && LOOKUP_AVAILABILITY.includes(lookupAtSave)) target.lookupAtSave = lookupAtSave;
        if (lookupProvenanceAtIntent !== undefined && LOOKUP_PROVENANCE.includes(lookupProvenanceAtIntent)) {
          target.lookupProvenanceAtIntent = lookupProvenanceAtIntent;
        }
        if (lookupProvenanceAtSave !== undefined && LOOKUP_PROVENANCE.includes(lookupProvenanceAtSave)) {
          target.lookupProvenanceAtSave = lookupProvenanceAtSave;
        }
        if (typeof selected === 'boolean') target.selected = selected;
        if (typeof restoredOriginal === 'boolean') target.restoredOriginal = restoredOriginal;
        if (typeof speciesInDiff === 'boolean') target.speciesInDiff = speciesInDiff;
        if (typeof lostInput === 'boolean') target.lostInput = lostInput;
        if (isCount(previewAffectedCount)) target.previewAffectedCount = previewAffectedCount;
        if (isCount(returnedRowCount)) target.returnedRowCount = returnedRowCount;
        if (isCount(appliedAffectedCount)) target.appliedAffectedCount = appliedAffectedCount;
      });
    }

    function startRequest(operation: InteractionOperation): InteractionRequest | undefined {
      if (finished || !OPERATIONS.includes(operation)) return undefined;
      touch();
      const started = observe(() => performance.now());
      const request = sequence < REQUEST_LIMIT ? { operation, sequence: ++sequence } : undefined;
      if (request) record.requests.push(request);
      else record.requestOverflow++;
      if (operation === 'apply') inFlightApply++;

      let settled = false;
      const settle = (response?: Pick<Response, 'status' | 'headers' | 'redirected'>, count?: number) => {
        if (finished || settled) return;
        settled = true;
        if (operation === 'apply') inFlightApply--;
        touch();
        if (!request) return;

        const summary: InteractionRequestRecord = request;
        const elapsed = elapsedSince(started);
        if (elapsed !== undefined) summary.elapsedMs = elapsed;
        if (isCount(count)) summary.count = count;
        if (!response) return;

        observe(() => {
          const { status } = response;
          if (Number.isInteger(status) && (status === 0 || (status >= 100 && status <= 599))) summary.status = status;
          const { headers } = response;
          const length = headers.get('Content-Length');
          if (typeof length === 'string' && /^\d+$/.test(length)) {
            const bytes = Number(length);
            if (isCount(bytes)) summary.bytes = bytes;
          }
          if (status === 200 && !response.redirected && (operation === 'preview' || operation === 'apply')) {
            const phases = parseEditServerTiming(headers.get('Server-Timing'), operation);
            if (phases) summary.phases = phases;
          }
        });
      };
      return { response: settle, error: () => settle() };
    }

    touch();
    return {
      mark(mark, at) {
        if (finished || !MARKS.includes(mark)) return;
        touch();
        if (record.marks[mark] !== undefined) return;
        const elapsed = elapsedSince(origin, at);
        if (elapsed !== undefined) record.marks[mark] = elapsed;
      },
      touch,
      pauseInactivity() {
        if (finished) return;
        paused = true;
        clearTimer();
      },
      resumeInactivity() {
        paused = false;
        touch();
      },
      update,
      startRequest,
      addCleanup(cleanup) {
        if (finished) runObservation(cleanup);
        else cleanups.add(cleanup);
        return () => cleanups.delete(cleanup);
      },
      finish
    };
  });
}
