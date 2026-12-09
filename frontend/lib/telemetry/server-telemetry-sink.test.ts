// @vitest-environment node
/**
 * The server sink against a real local HTTP server standing in for the App Insights ingestion
 * endpoint (#433). Each test reads back what actually went over the wire.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerTelemetrySink } from './server-telemetry-registry';
import {
  createServerTelemetrySink,
  createServerTelemetrySinkForProcess,
  DEFAULT_INGESTION_ENDPOINT,
  parseConnectionString,
  SERVER_TELEMETRY_SDK_VERSION,
  type TelemetryEnvelope,
  TRACK_PATH
} from './server-telemetry-sink';

const INSTRUMENTATION_KEY = '00000000-1111-2222-3333-444444444444';
const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;
// Long enough that only an explicit flush() or a full batch sends anything during a test.
const NEVER_DURING_TEST_MS = 60_000;
const SEVERITY_WARNING = 2;
const SEVERITY_ERROR = 3;

// setup.ts (tests/mocks/auth-mocks.ts) replaces the global fetch with a queue mock and keeps no
// original, so the sink is handed this real HTTP transport instead.
const httpFetch = ((input: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((resolve, reject) => {
    const request = httpRequest(String(input), { method: init?.method, headers: init?.headers as Record<string, string> }, response => {
      response.resume();
      response.on('end', () => resolve(new Response(null, { status: response.statusCode })));
    });
    request.on('error', reject);
    init?.signal?.addEventListener('abort', () => request.destroy(new Error('aborted')));
    request.end(init?.body as string);
  })) as typeof fetch;

interface ReceivedRequest {
  method: string | undefined;
  url: string | undefined;
  contentType: string | undefined;
  envelopes: TelemetryEnvelope[];
}

describe('server telemetry sink', () => {
  let server: Server;
  let received: ReceivedRequest[];
  let responseStatus: number;
  let connectionString: string;
  let sink: ServerTelemetrySink | null;

  beforeEach(async () => {
    received = [];
    responseStatus = HTTP_OK;
    sink = null;
    server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk as Buffer));
      request.on('end', () => {
        received.push({
          method: request.method,
          url: request.url,
          contentType: request.headers['content-type'],
          envelopes: JSON.parse(Buffer.concat(chunks).toString('utf8')) as TelemetryEnvelope[]
        });
        response.writeHead(responseStatus).end();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    connectionString = `InstrumentationKey=${INSTRUMENTATION_KEY};IngestionEndpoint=http://127.0.0.1:${port}/;LiveEndpoint=http://127.0.0.1:${port}/live`;
  });

  afterEach(async () => {
    sink?.stop();
    vi.restoreAllMocks();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  function makeSink(maxBatchSize?: number): ServerTelemetrySink {
    sink = createServerTelemetrySink({
      connectionString,
      cloudRole: 'forestgeo-development',
      cloudRoleInstance: 'instance-a',
      fetchImpl: httpFetch,
      flushIntervalMs: NEVER_DURING_TEST_MS,
      maxBatchSize
    });
    if (!sink) throw new Error('expected a sink for a connection string with an instrumentation key');
    return sink;
  }

  it('posts an exception, a trace and an event as App Insights envelopes in one batch on flush', async () => {
    const activeSink = makeSink();
    const failure = new TypeError('pool exhausted');

    activeSink.trackException(failure, SEVERITY_ERROR, { schema: 'forestgeo_testing', attempt: 2, detail: { plotID: 7 } });
    activeSink.trackTrace('upload.sweeper.startup_failed', SEVERITY_WARNING, { errorMessage: 'ECONNREFUSED' });
    activeSink.trackEvent('ctfs-sql export generated', { measurementCount: 156 });
    expect(received, 'nothing is sent before a flush').toEqual([]);
    await activeSink.flush();

    console.log('[#433 sink] received:', JSON.stringify(received, null, 2));
    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request.method).toBe('POST');
    expect(request.url).toBe(`/${TRACK_PATH}`);
    expect(request.contentType).toBe('application/json');
    expect(request.envelopes.map(envelope => envelope.name)).toEqual([
      'Microsoft.ApplicationInsights.Exception',
      'Microsoft.ApplicationInsights.Message',
      'Microsoft.ApplicationInsights.Event'
    ]);
    for (const envelope of request.envelopes) {
      expect(envelope.iKey).toBe(INSTRUMENTATION_KEY);
      expect(envelope.tags).toEqual({
        'ai.cloud.role': 'forestgeo-development',
        'ai.cloud.roleInstance': 'instance-a',
        'ai.internal.sdkVersion': SERVER_TELEMETRY_SDK_VERSION
      });
      expect(Number.isNaN(Date.parse(envelope.time)), `envelope time ${envelope.time}`).toBe(false);
    }

    const [exceptionEnvelope, traceEnvelope, eventEnvelope] = request.envelopes;
    expect(exceptionEnvelope.data.baseType).toBe('ExceptionData');
    expect(exceptionEnvelope.data.baseData).toEqual({
      ver: 2,
      exceptions: [{ typeName: 'TypeError', message: 'pool exhausted', hasFullStack: true, stack: failure.stack }],
      severityLevel: SEVERITY_ERROR,
      properties: { schema: 'forestgeo_testing', attempt: '2', detail: '{"plotID":7}' }
    });
    expect(traceEnvelope.data).toEqual({
      baseType: 'MessageData',
      baseData: { ver: 2, message: 'upload.sweeper.startup_failed', severityLevel: SEVERITY_WARNING, properties: { errorMessage: 'ECONNREFUSED' } }
    });
    expect(eventEnvelope.data).toEqual({
      baseType: 'EventData',
      baseData: { ver: 2, name: 'ctfs-sql export generated', properties: { measurementCount: '156' } }
    });
  });

  it('sends a full batch as soon as it reaches maxBatchSize, without waiting for the timer', async () => {
    const BATCH_SIZE = 3;
    const activeSink = makeSink(BATCH_SIZE);

    activeSink.trackTrace('one', SEVERITY_WARNING, {});
    activeSink.trackTrace('two', SEVERITY_WARNING, {});
    expect(received).toEqual([]);
    activeSink.trackTrace('three', SEVERITY_WARNING, {});
    await vi.waitFor(() => expect(received).toHaveLength(1));

    console.log(
      '[#433 batch] messages:',
      received[0].envelopes.map(envelope => envelope.data.baseData.message)
    );
    expect(received[0].envelopes.map(envelope => envelope.data.baseData.message)).toEqual(['one', 'two', 'three']);
  });

  it('splits a large buffer into maxBatchSize requests on flush', async () => {
    const BATCH_SIZE = 2;
    const TRACE_COUNT = 5;
    const activeSink = makeSink(BATCH_SIZE);
    for (let index = 0; index < TRACE_COUNT; index++) activeSink.trackTrace(`trace ${index}`, SEVERITY_WARNING, {});
    await activeSink.flush();

    const sizes = received.map(request => request.envelopes.length);
    console.log('[#433 split] batch sizes:', sizes);
    expect(
      sizes.reduce((total, size) => total + size, 0),
      'every trace is sent exactly once'
    ).toBe(TRACE_COUNT);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(BATCH_SIZE);
  });

  it('drops the batch with a console warning, and does not throw, when the endpoint refuses it', async () => {
    responseStatus = HTTP_SERVICE_UNAVAILABLE;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const activeSink = makeSink();
    activeSink.trackTrace('lost', SEVERITY_WARNING, {});

    await expect(activeSink.flush()).resolves.toBeUndefined();
    await activeSink.flush();

    console.log('[#433 refused] warnings:', warn.mock.calls);
    expect(received, 'one attempt, no retry loop').toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(`[server-telemetry] ingestion endpoint answered ${HTTP_SERVICE_UNAVAILABLE}; dropped 1 envelope(s)`);
  });

  it('reports an unreachable endpoint with a console warning instead of throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const closedServer = createServer();
    await new Promise<void>(resolve => closedServer.listen(0, '127.0.0.1', resolve));
    const { port: closedPort } = closedServer.address() as AddressInfo;
    await new Promise<void>(resolve => closedServer.close(() => resolve()));
    sink = createServerTelemetrySink({
      connectionString: `InstrumentationKey=${INSTRUMENTATION_KEY};IngestionEndpoint=http://127.0.0.1:${closedPort}/`,
      fetchImpl: httpFetch,
      flushIntervalMs: NEVER_DURING_TEST_MS
    });

    sink!.trackTrace('unreachable', SEVERITY_WARNING, {});
    await expect(sink!.flush()).resolves.toBeUndefined();

    console.log('[#433 unreachable] warnings:', warn.mock.calls);
    expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
      expect.stringMatching(/^\[server-telemetry\] could not reach the ingestion endpoint \(Error: connect ECONNREFUSED .*\); dropped 1 envelope\(s\)$/)
    ]);
  });
});

describe('parseConnectionString', () => {
  it('reads the key and builds the track URL whether or not the endpoint ends in a slash', () => {
    expect(parseConnectionString(`InstrumentationKey=${INSTRUMENTATION_KEY};IngestionEndpoint=https://eastus-8.in.applicationinsights.azure.com/`)).toEqual({
      instrumentationKey: INSTRUMENTATION_KEY,
      trackUrl: `https://eastus-8.in.applicationinsights.azure.com/${TRACK_PATH}`
    });
    expect(
      parseConnectionString(`instrumentationkey=${INSTRUMENTATION_KEY};ingestionendpoint=https://eastus-8.in.applicationinsights.azure.com`)?.trackUrl
    ).toBe(`https://eastus-8.in.applicationinsights.azure.com/${TRACK_PATH}`);
  });

  it('falls back to the global ingestion endpoint when none is given', () => {
    expect(parseConnectionString(`InstrumentationKey=${INSTRUMENTATION_KEY}`)?.trackUrl).toBe(`${DEFAULT_INGESTION_ENDPOINT}${TRACK_PATH}`);
  });

  it('returns null, so no sink is created, when there is no instrumentation key', () => {
    expect(parseConnectionString('IngestionEndpoint=https://example.invalid/')).toBeNull();
    expect(parseConnectionString('')).toBeNull();
    expect(createServerTelemetrySink({ connectionString: 'IngestionEndpoint=https://example.invalid/' })).toBeNull();
  });
});

describe('createServerTelemetrySinkForProcess', () => {
  const CONNECTION_STRING = `InstrumentationKey=${INSTRUMENTATION_KEY};IngestionEndpoint=https://example.invalid/`;

  it.each([
    { label: 'a development server', env: { NODE_ENV: 'development', APPLICATIONINSIGHTS_CONNECTION_STRING: CONNECTION_STRING }, browser: CONNECTION_STRING },
    { label: 'a test run', env: { NODE_ENV: 'test' }, browser: CONNECTION_STRING },
    { label: 'production without any connection string', env: { NODE_ENV: 'production' }, browser: undefined }
  ])('creates no sink for $label', ({ env, browser }) => {
    const created = createServerTelemetrySinkForProcess(env as unknown as NodeJS.ProcessEnv, browser);
    created?.stop();
    expect(created).toBeNull();
  });

  it('creates a sink in production from either the App Service setting or the build-time browser value', () => {
    for (const [env, browser] of [
      [{ NODE_ENV: 'production', APPLICATIONINSIGHTS_CONNECTION_STRING: CONNECTION_STRING }, undefined],
      [{ NODE_ENV: 'production' }, CONNECTION_STRING]
    ] as const) {
      const created = createServerTelemetrySinkForProcess(env as unknown as NodeJS.ProcessEnv, browser);
      created?.stop();
      expect(created, JSON.stringify({ env, browser })).not.toBeNull();
    }
  });
});
