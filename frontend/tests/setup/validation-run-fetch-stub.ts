import { expect, vi } from 'vitest';
import type { useAppStore } from '@/config/store/appstore';
import { VALIDATION_RUN_NOT_ACTIVE_CODE, type ValidationRunScope } from '@/config/validation-runner-utils';

export interface RecordedCall {
  method: string;
  path: string;
  search: string;
  body: Record<string, unknown> | null;
  /** Date.now() when the request was sent; the fake clock when fake timers are on. */
  sentAt: number;
  signal: AbortSignal | null;
  /** True once the caller cancelled a body that never finishes (`bodyNeverFinishes`) instead of reading it. */
  bodyCancelled: boolean;
}

export interface StubReply {
  status: number;
  json?: unknown;
  text?: string;
  /** The headers arrive and the body never finishes; reading it fails with the signal's reason once the request is aborted, as fetch does. */
  bodyNeverFinishes?: true;
}

export type StubHandler = (call: RecordedCall) => StubReply | 'hold';

export interface HeldRequest {
  call: RecordedCall;
  reply(reply: StubReply): void;
  fail(error: Error): void;
}

export interface ValidationFetchStub {
  calls: RecordedCall[];
  held: HeldRequest[];
  /** The newest registration for a route wins, so a case can change one route part-way through. */
  on(method: string, path: string | RegExp, handler: StubHandler | StubReply): void;
  callsTo(method: string, path: string | RegExp): RecordedCall[];
  heldTo(method: string, path: string | RegExp): HeldRequest[];
  describeCalls(): string;
  /**
   * Fake timers only. Runs everything that is already due, without moving the clock, until no new request has been
   * issued for SETTLED_AFTER_QUIET_TURNS turns in a row (reading a Response body can take more than one turn).
   */
  settle(): Promise<void>;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const STUB_ORIGIN = 'http://localhost';
const SETTLED_AFTER_QUIET_TURNS = 3;
const SETTLE_TURN_LIMIT = 500;

export class StubNeverSettledError extends Error {
  constructor(calls: number) {
    super(`requests were still being issued after ${SETTLE_TURN_LIMIT} turns (${calls} calls so far): the code under test is looping`);
    this.name = 'StubNeverSettledError';
  }
}

function stalledBody(call: RecordedCall): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      call.signal?.addEventListener('abort', () => controller.error(call.signal?.reason), { once: true });
    },
    cancel() {
      call.bodyCancelled = true;
    }
  });
}

function toResponse(reply: StubReply, call: RecordedCall): Response {
  if (reply.bodyNeverFinishes) return new Response(stalledBody(call), { status: reply.status, headers: JSON_HEADERS });
  if (reply.text !== undefined) return new Response(reply.text, { status: reply.status });
  return new Response(JSON.stringify(reply.json ?? {}), { status: reply.status, headers: JSON_HEADERS });
}

/**
 * Replaces global fetch. A held request settles only when the case replies to it, fails it, or its signal aborts,
 * in which case it rejects with the signal's reason, as fetch does.
 */
export function installValidationFetchStub(): ValidationFetchStub {
  const calls: RecordedCall[] = [];
  const held: HeldRequest[] = [];
  const routes: Array<{ method: string; path: string | RegExp; handler: StubHandler | StubReply }> = [];
  const matches = (call: RecordedCall, method: string, path: string | RegExp) =>
    call.method === method && (typeof path === 'string' ? call.path === path : path.test(call.path));

  vi.stubGlobal('fetch', (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), STUB_ORIGIN);
    const call: RecordedCall = {
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      search: url.search,
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
      sentAt: Date.now(),
      signal: init.signal ?? null,
      bodyCancelled: false
    };
    calls.push(call);

    const route = [...routes].reverse().find(candidate => matches(call, candidate.method, candidate.path));
    if (!route) return Promise.reject(new TypeError(`no stubbed route for ${call.method} ${call.path}`));
    if (call.signal?.aborted) return Promise.reject(call.signal.reason);

    const outcome = typeof route.handler === 'function' ? route.handler(call) : route.handler;
    if (outcome !== 'hold') return Promise.resolve(toResponse(outcome, call));

    return new Promise<Response>((resolve, reject) => {
      const rejectWithAbortReason = () => reject(call.signal?.reason);
      call.signal?.addEventListener('abort', rejectWithAbortReason, { once: true });
      const release = () => call.signal?.removeEventListener('abort', rejectWithAbortReason);
      held.push({
        call,
        reply: reply => {
          release();
          resolve(toResponse(reply, call));
        },
        fail: error => {
          release();
          reject(error);
        }
      });
    });
  });

  return {
    calls,
    held,
    on: (method, path, handler) => {
      routes.push({ method, path, handler });
    },
    callsTo: (method, path) => calls.filter(call => matches(call, method, path)),
    heldTo: (method, path) => held.filter(request => matches(request.call, method, path)),
    describeCalls: () =>
      calls.map(call => `${call.method} ${call.path}${call.search} ${call.body ? JSON.stringify(call.body) : ''} @${call.sentAt}`).join('\n'),
    settle: async () => {
      let quietTurns = 0;
      for (let turn = 0; quietTurns < SETTLED_AFTER_QUIET_TURNS; turn++) {
        if (turn === SETTLE_TURN_LIMIT) throw new StubNeverSettledError(calls.length);
        const callsBefore = calls.length;
        await vi.advanceTimersByTimeAsync(0);
        quietTurns = calls.length === callsBefore ? quietTurns + 1 : 0;
      }
    }
  };
}

export const STEP_PASSED_STREAM = `${JSON.stringify({ type: 'result', data: true })}\n`;

export function validationListOf(procedureNames: readonly string[]) {
  return {
    coreValidations: Object.fromEntries(procedureNames.map((name, index) => [name, { id: index + 1, description: name, definition: 'select 1' }]))
  };
}

export interface StubbedRunRow {
  RunID: number;
  Status: 'running' | 'completed' | 'failed' | 'cancelled';
  IsAlive: boolean;
  TotalSteps: number;
  CompletedSteps: number;
  CurrentStep: string | null;
  ErrorMessages: string[] | null;
}

/** The `run` object GET /api/validations/run answers with; a running, alive run by default. */
export function runRow(overrides: Partial<StubbedRunRow> & Pick<StubbedRunRow, 'RunID'>): StubbedRunRow {
  return { Status: 'running', IsAlive: true, TotalSteps: 12, CompletedSteps: 0, CurrentStep: null, ErrorMessages: null, ...overrides };
}

export const SCOPE: ValidationRunScope = { schema: 'forestgeo_testing', plotID: 1, censusID: 1 };
export const STEPS = ['ValidateAlpha', 'ValidateBeta', 'ValidateGamma'] as const;
export const RUN_PATH = '/api/validations/run';
export const LIST_PATH = '/api/validations/validationlist';
export const MARKING_PATH = '/api/validations/updatepassedvalidations';
export const PROCEDURE_PATH = /^\/api\/validations\/procedures\//;
export const REFRESH_PATH = /^\/api\/refreshviews\//;
export const stepPath = (name: string) => `/api/validations/procedures/${name}`;

export const HTTP_OK = 200;
export const HTTP_BAD_REQUEST = 400;
export const HTTP_CONFLICT = 409;
export const HTTP_SERVER_ERROR = 500;
export const OK = { status: HTTP_OK, json: { success: true } };
export const NOT_ACTIVE = { status: HTTP_CONFLICT, json: { error: 'Validation run is not active', code: VALIDATION_RUN_NOT_ACTIVE_CODE } };
export const SERVER_ERROR = { status: HTTP_SERVER_ERROR, json: { error: 'Internal server error' } };
export const STEP_PASSED = { status: HTTP_OK, text: STEP_PASSED_STREAM };
export const createdRun = (runID: number): StubReply => ({ status: HTTP_OK, json: { runID, conflict: false } });
export const FETCH_FAILURE = () => new TypeError('Failed to fetch');
export const FIRST_CREATED_RUN_ID = 41;

export function stubHealthyServerOn(stub: ValidationFetchStub, steps: readonly string[] = STEPS): void {
  stub.on('GET', LIST_PATH, { status: HTTP_OK, json: validationListOf(steps) });
  stub.on('POST', RUN_PATH, createdRun(FIRST_CREATED_RUN_ID));
  stub.on('PATCH', RUN_PATH, OK);
  stub.on('GET', RUN_PATH, { status: HTTP_OK, json: { run: null } });
  for (const name of steps) stub.on('POST', stepPath(name), STEP_PASSED);
  stub.on('POST', MARKING_PATH, { status: HTTP_OK, json: {} });
  stub.on('POST', REFRESH_PATH, { status: HTTP_OK, json: {} });
}

export function viewOf(tabStore: typeof useAppStore) {
  const { validationScope, validationDrivenByThisTab, validationRunID, validationStatus, validationNotStartedReason, validationHasPendingRequest } =
    tabStore.getState();
  const snapshot = { validationScope, validationDrivenByThisTab, validationRunID, validationStatus, validationNotStartedReason, validationHasPendingRequest };
  console.log(`[view] ${JSON.stringify(snapshot)}`);
  return snapshot;
}

export function expectNothingDispatchedIn(stub: ValidationFetchStub): void {
  const heartbeats = stub.callsTo('PATCH', RUN_PATH).filter(call => call.body?.heartbeat === true);
  const terminalPatches = stub.callsTo('PATCH', RUN_PATH).filter(call => call.body?.status === 'completed' || call.body?.status === 'failed');
  expect(stub.callsTo('POST', PROCEDURE_PATH), 'no validation step was dispatched').toEqual([]);
  expect(stub.callsTo('POST', MARKING_PATH), 'no rows were marked validated').toEqual([]);
  expect(stub.callsTo('POST', REFRESH_PATH), 'no view was refreshed').toEqual([]);
  expect(heartbeats, 'no heartbeat was sent').toEqual([]);
  expect(terminalPatches, 'no run was finished').toEqual([]);
}
