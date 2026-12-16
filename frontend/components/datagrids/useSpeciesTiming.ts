'use client';

import { useLayoutEffect, useMemo, useRef } from 'react';
import { useSWRConfig } from 'swr';
import type { GridRowId } from '@mui/x-data-grid';
import type { EditTimingObserver } from '@/app/hooks/useEditPreviewFlow';
import type { SpeciesOptionsObserver, SpeciesOptionsStatus } from '@/components/client/clientmacros';
import { isLocalTimingOrigin } from '@/lib/telemetry/edit-server-timing';
import {
  startInteraction,
  type InteractionHandle,
  type InteractionLookupAvailability,
  type InteractionLookupProvenance,
  type InteractionOutcome,
  type InteractionRequest,
  type InteractionWrite
} from '@/lib/telemetry/interaction';
import type { MeasurementEditSaveDecision } from './measurementscommonsutils';

type Strategy = 'paginated' | 'infinite';
type ReadResult = 'completed' | 'failed' | 'superseded';
type GridData = { output: unknown[]; totalCount: number };

const MAX_CACHE_FRAMES = 4;

export function isTimingElementVisible(element: HTMLElement) {
  if (!element.isConnected || !element.getClientRects().length) return false;
  const { visibility, opacity } = window.getComputedStyle(element);
  return visibility === 'visible' && opacity !== '0';
}

export function observeTimingFrame(handle: InteractionHandle, callback: () => void) {
  let frame: number | undefined;
  let closed = false;
  function stop() {
    closed = true;
    const pending = frame;
    frame = undefined;
    try {
      if (pending !== undefined) cancelAnimationFrame(pending);
    } catch {
      // Ignore callbacks from frames the platform failed to cancel.
    }
  }
  const release = handle.addCleanup(stop);
  if (!closed) {
    try {
      frame = requestAnimationFrame(() => {
        if (closed) return;
        closed = true;
        frame = undefined;
        release();
        try {
          callback();
        } catch {
          // Platform observation failures cannot affect the editor.
        }
      });
    } catch {
      stop();
      release();
    }
  }
  return () => {
    stop();
    release();
  };
}

interface Attempt {
  id: GridRowId;
  sequence: number;
  handle: InteractionHandle;
  closed: boolean;
  terminal?: InteractionOutcome;
  bound: boolean;
  changed: boolean;
  restored: boolean;
  selected: boolean;
  write: InteractionWrite;
  dispatched: boolean;
  detached: boolean;
  awaitingReads: boolean;
  failed?: boolean;
}

export interface SpeciesSaveTiming {
  readonly strategy: Strategy;
  readonly handle: InteractionHandle | undefined;
  readonly edit: EditTimingObserver;
  readonly live: boolean;
  readonly visible: boolean;
  waitForConfirmation(): void;
  confirm(): void;
  decision(decision: MeasurementEditSaveDecision): void;
  cancel(): void;
  fail(followUpReads?: boolean): void;
  reserveReads(): void;
  validation(result: ReadResult): void;
  grid(result: ReadResult): void;
}

interface TimingContext {
  scope: string;
  speciesOptions: string[];
  gridKey?: string;
  strategy: Strategy;
  total: number | undefined;
  filtered: boolean;
  allowed: boolean;
}

export function timingAvailable() {
  if (process.env.NEXT_PUBLIC_FORESTGEO_LOCAL_TIMING !== '1' || typeof window === 'undefined') return false;
  try {
    return isLocalTimingOrigin(window.location.origin) && typeof window.__forestGeoLocalTiming?.emit === 'function';
  } catch {
    return false;
  }
}

function timingNow() {
  try {
    return performance.now();
  } catch {
    return undefined;
  }
}

function createSpeciesTiming(context: () => TimingContext) {
  let current: Attempt | undefined;
  const attempts = new Set<Attempt>();
  let gesture: { id: GridRowId; at: number } | undefined;
  let retry: GridRowId | undefined;
  let generation = 0;
  let attemptSequence = 0;
  let loadGeneration = 0;
  let loading = false;
  const published = new WeakMap<string[], { generation: number; status: SpeciesOptionsStatus }>();

  function lookup(): [InteractionLookupAvailability, InteractionLookupProvenance] {
    const options = published.get(context().speciesOptions);
    if (!options) return [loading ? 'loading' : 'unknown', 'unknown'];
    const isCurrent = options.generation === loadGeneration;
    return [options.status, isCurrent ? 'current' : 'stale'];
  }

  function start(id: GridRowId, origin: number | undefined) {
    if (origin === undefined) return;
    const { total, strategy, filtered } = context();
    const handle = startInteraction({
      origin,
      refreshStrategy: strategy,
      sizeBucket: total === undefined ? 'unknown' : total < 10_000 ? 'under-10k' : total < 100_000 ? '10k-99k' : '100k+',
      filteredTotal: filtered,
      getTimeoutWrite: () => {
        if (current === attempt && !attempt.dispatched) retry = id;
        return attempt.write;
      }
    });
    if (!handle) return;
    const attempt: Attempt = {
      id,
      sequence: ++attemptSequence,
      handle,
      closed: false,
      bound: false,
      changed: false,
      restored: false,
      selected: false,
      write: 'none',
      dispatched: false,
      detached: false,
      awaitingReads: false
    };
    if (current && (!current.dispatched || current.awaitingReads)) finish(current, 'superseded');
    retry = undefined;
    attempts.add(attempt);
    current = attempt;
    handle.addCleanup(() => {
      attempt.closed = true;
      attempts.delete(attempt);
      if (current === attempt) current = undefined;
    });
    const [lookupAtIntent, lookupProvenanceAtIntent] = lookup();
    handle.update({ lookupAtIntent, lookupProvenanceAtIntent, selected: false, restoredOriginal: false });
    return attempt;
  }

  function finish(attempt: Attempt, outcome: InteractionOutcome) {
    if (attempt.closed) return;
    attempt.terminal = attempt.failed ? 'failed' : outcome;
    attempt.handle.mark('settled');
    attempt.handle.finish({ outcome: attempt.terminal, write: attempt.write });
  }

  function observeSave(attempt: Attempt, at: number) {
    const [lookupAtSave, lookupProvenanceAtSave] = lookup();
    attempt.handle.update({ lookupAtSave, lookupProvenanceAtSave });
    attempt.handle.mark('save', at);
  }

  function bindSave(id: GridRowId, retainedSpecies: boolean): SpeciesSaveTiming | undefined {
    if (!context().allowed || !timingAvailable()) return;
    const saveGeneration = generation;
    const saveTime = gesture?.id === id ? gesture.at : timingNow();
    if (saveTime === undefined) return;
    const at: number = saveTime;
    gesture = undefined;
    let attempt = current?.id === id && !current.bound ? current : undefined;
    if (!attempt && retainedSpecies && retry === id) attempt = start(id, at);
    retry = undefined;
    const boundSequence = attemptSequence;
    let confirmedAt: number | undefined;
    let speciesInDiff = false;
    let speciesAlreadyCurrent = false;
    let lost = false;
    let changedRow = false;
    let reserved = false;
    let expectsGrid = true;
    let validation: ReadResult | undefined;
    let grid: ReadResult | undefined;
    const { strategy, gridKey } = context();

    function bind() {
      if (!attempt) return;
      attempt.bound = true;
      observeSave(attempt, at);
    }
    bind();

    function rememberRetry() {
      if (retainedSpecies && saveGeneration === generation && (attempt?.sequence ?? boundSequence) === attemptSequence && (!current || current === attempt)) {
        retry = id;
      }
    }

    function complete() {
      if (!attempt || !reserved || !validation || (expectsGrid && !grid)) return;
      const readFailed = validation === 'failed' || grid === 'failed';
      const superseded = validation === 'superseded' || grid === 'superseded';
      const { write } = attempt;
      let outcome: InteractionOutcome;
      if (readFailed) outcome = write === 'confirmed' ? 'committed-read-failed' : 'failed';
      else if (superseded) outcome = 'superseded';
      else if (changedRow && write !== 'confirmed') outcome = 'failed';
      else if (lost) outcome = 'lost-input';
      else if (speciesAlreadyCurrent) outcome = 'already-current';
      else outcome = speciesInDiff ? 'success' : 'unchanged';
      finish(attempt, outcome);
    }

    function reserveReads() {
      reserved = true;
      if (attempt) {
        attempt.awaitingReads = true;
        if (attempt.detached) finish(attempt, 'superseded');
      }
    }

    const edit: EditTimingObserver = {
      handle: () => (attempt?.closed ? undefined : attempt?.handle),
      onReview() {
        if (!attempt) return;
        if (attempt.write === 'none') attempt.dispatched = false;
        attempt.handle.touch();
      },
      onApply(gesture) {
        if (gesture && attempt?.closed && !attempt.terminal && speciesInDiff && saveGeneration === generation) {
          attempt = start(id, timingNow());
          if (attempt) {
            attempt.bound = true;
            attempt.handle.update({ speciesInDiff: true });
          }
        }
        attempt?.handle.resumeInactivity();
        if (gesture) attempt?.handle.mark('apply');
        const applying = attempt;
        return {
          handle: edit.handle(),
          explicit: gesture,
          onWrite(write, planOmitsSpecies) {
            if (!applying || applying.closed || applying.write === 'confirmed') return;
            applying.dispatched = true;
            applying.write = write;
            if (write === 'confirmed') speciesAlreadyCurrent = speciesInDiff && planOmitsSpecies === true;
          }
        };
      },
      onCancel() {
        rememberRetry();
        if (attempt) finish(attempt, 'cancelled');
      }
    };

    return {
      strategy,
      get handle() {
        return edit.handle();
      },
      edit,
      get live() {
        return saveGeneration === generation;
      },
      get visible() {
        const current = context();
        return saveGeneration === generation && current.strategy === strategy && (strategy === 'infinite' || current.gridKey === gridKey);
      },
      waitForConfirmation() {
        attempt?.handle.pauseInactivity();
      },
      confirm() {
        confirmedAt = timingNow();
        attempt?.handle.resumeInactivity();
        attempt?.handle.mark('confirm');
      },
      decision(decision) {
        speciesInDiff = decision.kind === 'save' && Object.hasOwn(decision.diff, 'SpeciesCode');
        changedRow = decision.kind === 'save';
        if ((!attempt || (attempt.closed && !attempt.terminal)) && speciesInDiff && saveGeneration === generation) {
          attempt = start(id, at);
          bind();
          attempt?.handle.resumeInactivity();
          attempt?.handle.mark('confirm', confirmedAt);
        }
        if (!attempt) return;
        lost ||= attempt.changed && !attempt.restored && !speciesInDiff && decision.kind !== 'invalid';
        attempt.handle.update({ speciesInDiff, ...(lost ? { lostInput: true } : {}) });
        if (decision.kind === 'invalid') {
          rememberRetry();
          finish(attempt, 'blocked');
        }
      },
      cancel() {
        rememberRetry();
        if (attempt) finish(attempt, 'cancelled');
      },
      fail(followUpReads) {
        if (attempt?.terminal || attempt?.failed) return;
        rememberRetry();
        if (!attempt || attempt.closed) return;
        attempt.handle.mark('failed');
        attempt.failed = true;
        if (!followUpReads || saveGeneration !== generation) {
          finish(attempt, 'failed');
          return;
        }
        // A rejected row never reaches the infinite grid refresh after processRowUpdate.
        expectsGrid = strategy === 'paginated';
        if (current === attempt) current = undefined;
        reserveReads();
      },
      reserveReads,
      validation(result) {
        validation ??= result;
        complete();
      },
      grid(result) {
        grid ??= result;
        complete();
      }
    };
  }

  return {
    beginOptionsLoad(): SpeciesOptionsObserver | undefined {
      const load = ++loadGeneration;
      if (!context().allowed || !timingAvailable()) return;
      loading = true;
      let status: SpeciesOptionsStatus = 'failed';
      return {
        onStatus(value) {
          status = value;
        },
        onPublish(options) {
          published.set(options, { generation: load, status });
          if (load === loadGeneration) loading = false;
        }
      };
    },
    input(id: GridRowId, original: unknown, value: string, selected: boolean, node: HTMLElement, source?: 'clear-edit-start' | 'select-retained') {
      if (!context().allowed || !timingAvailable()) return;
      const differs = value !== (original ?? '');
      const existing = current?.id === id && !current.bound ? current : undefined;
      const clearOnEditStart = source === 'clear-edit-start';
      const restoresRetry = source === 'select-retained' && !differs && retry === id;
      const attempt = existing ?? (differs || restoresRetry || clearOnEditStart ? start(id, timingNow()) : undefined);
      if (!attempt) return;
      attempt.changed ||= differs || restoresRetry;
      attempt.restored = attempt.changed && !differs;
      attempt.selected ||= selected;
      attempt.handle.update({ selected: attempt.selected, restoredOriginal: attempt.restored });
      attempt.handle.touch();
      if (!existing)
        observeTimingFrame(attempt.handle, () => {
          const editor = clearOnEditStart ? node.querySelector('input') : node;
          if (editor && isTimingElementVisible(editor)) attempt.handle.mark('acknowledged');
        });
    },
    save(id: GridRowId, blocked: boolean, retainedSpecies: boolean) {
      if (!context().allowed || !timingAvailable()) return;
      const at = timingNow();
      if (at === undefined) return;
      gesture = { id, at };
      const attempt = current?.id === id && !current.bound ? current : retainedSpecies && retry === id ? start(id, at) : undefined;
      if (!attempt) return;
      observeSave(attempt, at);
      if (blocked) {
        if (retainedSpecies) retry = id;
        finish(attempt, 'blocked');
      }
    },
    bindSave,
    abandon(id: GridRowId) {
      if (retry === id) retry = undefined;
      if (gesture?.id === id) gesture = undefined;
      if (current?.id === id && !current.dispatched) finish(current, 'cancelled');
    },
    exit(unmount: boolean) {
      generation++;
      loadGeneration++;
      loading = false;
      retry = undefined;
      gesture = undefined;
      for (const attempt of attempts) {
        if (!unmount && attempt.dispatched) {
          attempt.detached = true;
          if (current === attempt) current = undefined;
          if (attempt.awaitingReads) finish(attempt, 'superseded');
        } else {
          finish(attempt, 'cancelled');
        }
      }
    }
  };
}

export function useSpeciesTiming(context: TimingContext) {
  const config = useRef(context);
  useLayoutEffect(() => {
    config.current = context;
  });
  const timing = useMemo(() => createSpeciesTiming(() => config.current), []);
  const scope = useRef(context.scope);
  useLayoutEffect(() => {
    if (scope.current === context.scope) return;
    scope.current = context.scope;
    timing.exit(false);
  }, [context.scope, timing]);
  useLayoutEffect(() => () => timing.exit(true), [timing]);
  return timing;
}

type GridReadSettlement = { data: GridData } | { error: unknown };

interface OwnedGridRead {
  key: string;
  request?: InteractionRequest;
  save: SpeciesSaveTiming;
  claimed: boolean;
  settlement?: GridReadSettlement;
  accepted?: boolean;
  finish: (outcome: ReadResult) => void;
  checkAfterFetch: (settlement: GridReadSettlement) => void;
}

export function useTimedGridRead(key: string | undefined) {
  const { cache, compare } = useSWRConfig();
  const config = useRef({ key, cache, compare });
  const owned = useRef<OwnedGridRead | undefined>(undefined);
  const handoff = useRef<OwnedGridRead | undefined>(undefined);

  useLayoutEffect(() => {
    config.current = { key, cache, compare };
    return () => owned.current?.finish('superseded');
  }, [key, cache, compare]);

  return useMemo(
    () => ({
      invalidate<T>(save: SpeciesSaveTiming | undefined, invalidate: () => Promise<T>): Promise<T> {
        const handle = save?.handle;
        const { key } = config.current;
        if (!save || !handle || save.strategy !== 'paginated') return invalidate();
        if (!key || !save.visible) {
          save.grid('superseded');
          return invalidate();
        }
        const read: OwnedGridRead = {
          key,
          save,
          claimed: false,
          checkAfterFetch(settlement) {
            if (owned.current !== read) return;
            read.settlement = settlement;
            cancelFrame = observeTimingFrame(handle, check);
          },
          finish(outcome) {
            if (owned.current !== read) return;
            owned.current = undefined;
            release();
            cancelFrame?.();
            save.grid(outcome);
          }
        };
        let cancelFrame: (() => void) | undefined;
        const release = handle.addCleanup(() => {
          if (owned.current === read) owned.current = undefined;
          cancelFrame?.();
        });
        owned.current?.finish('superseded');
        owned.current = read;
        handoff.current = read;
        let frames = 0;
        const check = () => {
          if (owned.current !== read) return;
          const entry = config.current.cache.get(key);
          const accepted = read.accepted ? read.settlement : undefined;
          if (!read.save.visible) read.finish('superseded');
          else if (!entry?.isValidating) {
            if (accepted && 'error' in accepted && entry?.error !== undefined && accepted.error === entry.error) read.finish('failed');
            else if (
              accepted &&
              'data' in accepted &&
              Array.isArray(accepted.data?.output) &&
              entry?.data !== undefined &&
              entry.error === undefined &&
              config.current.compare(entry.data, accepted.data)
            ) {
              handle.update({ returnedRowCount: accepted.data.output.length });
              read.finish('completed');
            } else read.finish('superseded');
          } else if (++frames < MAX_CACHE_FRAMES) cancelFrame = observeTimingFrame(handle, check);
          else read.finish('superseded');
        };
        try {
          return invalidate();
        } finally {
          handoff.current = undefined;
          if (!read.claimed) read.finish('superseded');
        }
      },
      fetch(key: string | undefined) {
        const read = owned.current;
        if (!read || read.key !== key) return;
        if (handoff.current === read && !read.claimed) {
          read.claimed = true;
          read.request = read.save.handle?.startRequest('grid');
          return read;
        }
        read.finish('superseded');
      },
      success(data: GridData, key: string) {
        const read = owned.current;
        const settlement = read?.settlement;
        if (read?.key === key && settlement && 'data' in settlement && settlement.data === data) read.accepted = true;
      },
      failure(error: unknown, key: string) {
        const read = owned.current;
        const settlement = read?.settlement;
        if (read?.key === key && settlement && 'error' in settlement && settlement.error === error) read.accepted = true;
      }
    }),
    []
  );
}
