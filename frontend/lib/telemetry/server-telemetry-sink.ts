/**
 * Server-side Application Insights sink (#433). Batches ailogger calls made in the Node process and
 * POSTs them as standard telemetry envelopes to the resource's ingestion endpoint.
 *
 * Deliberately not the `applicationinsights` Node SDK: that package loads async-listener, cls-hooked and
 * require-in-the-middle, which patch Node internals, and App Service already runs the codeless agent
 * (sdkVersion ali_node) in this process for request telemetry. This sink patches nothing and adds no
 * dependency. It must never call ailogger: a failed send would log, which would enqueue another send.
 */
import { hostname } from 'node:os';
import type { ServerTelemetrySink, TelemetryProperties, TelemetrySeverityLevel } from './server-telemetry-registry';

export const DEFAULT_INGESTION_ENDPOINT = 'https://dc.services.visualstudio.com/';
export const TRACK_PATH = 'v2.1/track';
export const SERVER_TELEMETRY_FLUSH_INTERVAL_MS = 5_000;
export const SERVER_TELEMETRY_MAX_BATCH_SIZE = 100;
/** Envelopes held while the endpoint is unreachable; older ones are dropped beyond this. */
export const SERVER_TELEMETRY_MAX_BUFFERED = 1_000;
export const SERVER_TELEMETRY_SEND_TIMEOUT_MS = 10_000;
export const SERVER_TELEMETRY_SDK_VERSION = 'forestgeo-server:1';
const DEFAULT_CLOUD_ROLE = 'forestgeo-server';

const ENVELOPE_NAME = {
  exception: 'Microsoft.ApplicationInsights.Exception',
  trace: 'Microsoft.ApplicationInsights.Message',
  event: 'Microsoft.ApplicationInsights.Event',
  metric: 'Microsoft.ApplicationInsights.Metric'
} as const;

const BASE_TYPE = {
  exception: 'ExceptionData',
  trace: 'MessageData',
  event: 'EventData',
  metric: 'MetricData'
} as const;

const DATA_SCHEMA_VERSION = 2;

export interface IngestionTarget {
  instrumentationKey: string;
  trackUrl: string;
}

export interface TelemetryEnvelope {
  name: string;
  time: string;
  iKey: string;
  tags: Record<string, string>;
  data: { baseType: string; baseData: Record<string, unknown> };
}

export interface ServerTelemetrySinkOptions {
  connectionString: string;
  cloudRole?: string;
  cloudRoleInstance?: string;
  fetchImpl?: typeof fetch;
  flushIntervalMs?: number;
  maxBatchSize?: number;
}

/** Parses `InstrumentationKey=…;IngestionEndpoint=…`. Null when there is no instrumentation key. */
export function parseConnectionString(connectionString: string): IngestionTarget | null {
  const fields = new Map<string, string>();
  for (const part of connectionString.split(';')) {
    const separatorIndex = part.indexOf('=');
    if (separatorIndex <= 0) continue;
    fields.set(part.slice(0, separatorIndex).trim().toLowerCase(), part.slice(separatorIndex + 1).trim());
  }
  const instrumentationKey = fields.get('instrumentationkey');
  if (!instrumentationKey) return null;
  const endpoint = fields.get('ingestionendpoint') || DEFAULT_INGESTION_ENDPOINT;
  const endpointWithSlash = endpoint.endsWith('/') ? endpoint : `${endpoint}/`;
  return { instrumentationKey, trackUrl: new URL(TRACK_PATH, endpointWithSlash).toString() };
}

/** Application Insights accepts string property values only. */
export function stringifyProperties(properties: TelemetryProperties): Record<string, string> {
  const stringified: Record<string, string> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (value === undefined) continue;
    if (typeof value === 'string') {
      stringified[key] = value;
      continue;
    }
    try {
      stringified[key] = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
    } catch {
      stringified[key] = String(value);
    }
  }
  return stringified;
}

/** Null when the connection string carries no instrumentation key, so callers can skip registration. */
export function createServerTelemetrySink(options: ServerTelemetrySinkOptions): ServerTelemetrySink | null {
  const target = parseConnectionString(options.connectionString);
  if (!target) return null;

  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBatchSize = options.maxBatchSize ?? SERVER_TELEMETRY_MAX_BATCH_SIZE;
  const tags = {
    'ai.cloud.role': options.cloudRole ?? DEFAULT_CLOUD_ROLE,
    'ai.cloud.roleInstance': options.cloudRoleInstance ?? hostname(),
    'ai.internal.sdkVersion': SERVER_TELEMETRY_SDK_VERSION
  };
  let buffered: TelemetryEnvelope[] = [];
  let inFlight: Promise<void> = Promise.resolve();

  function enqueue(kind: keyof typeof ENVELOPE_NAME, baseData: Record<string, unknown>): void {
    buffered.push({
      name: ENVELOPE_NAME[kind],
      time: new Date().toISOString(),
      iKey: target!.instrumentationKey,
      tags,
      data: { baseType: BASE_TYPE[kind], baseData: { ver: DATA_SCHEMA_VERSION, ...baseData } }
    });
    if (buffered.length > SERVER_TELEMETRY_MAX_BUFFERED) buffered = buffered.slice(buffered.length - SERVER_TELEMETRY_MAX_BUFFERED);
    if (buffered.length >= maxBatchSize) void flush();
  }

  async function send(batch: TelemetryEnvelope[]): Promise<void> {
    try {
      const response = await fetchImpl(target!.trackUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(SERVER_TELEMETRY_SEND_TIMEOUT_MS)
      });
      if (!response.ok) {
        console.warn(`[server-telemetry] ingestion endpoint answered ${response.status}; dropped ${batch.length} envelope(s)`);
      }
    } catch (sendError: unknown) {
      const reason = sendError instanceof Error ? `${sendError.name}: ${sendError.message}` : String(sendError);
      console.warn(`[server-telemetry] could not reach the ingestion endpoint (${reason}); dropped ${batch.length} envelope(s)`);
    }
  }

  function flush(): Promise<void> {
    inFlight = inFlight.then(async () => {
      while (buffered.length > 0) {
        const batch = buffered.slice(0, maxBatchSize);
        buffered = buffered.slice(batch.length);
        await send(batch);
      }
    });
    return inFlight;
  }

  const flushTimer = setInterval(() => void flush(), options.flushIntervalMs ?? SERVER_TELEMETRY_FLUSH_INTERVAL_MS);
  flushTimer.unref();

  return {
    trackException(error, severityLevel, properties) {
      enqueue('exception', {
        exceptions: [{ typeName: error.name, message: error.message, hasFullStack: Boolean(error.stack), stack: error.stack ?? '' }],
        severityLevel,
        properties: stringifyProperties(properties)
      });
    },
    trackTrace(message, severityLevel: TelemetrySeverityLevel, properties) {
      enqueue('trace', { message, severityLevel, properties: stringifyProperties(properties) });
    },
    trackEvent(name, properties) {
      enqueue('event', { name, properties: stringifyProperties(properties) });
    },
    trackMetric(name, value, properties) {
      enqueue('metric', { metrics: [{ name, value, count: 1 }], properties: stringifyProperties(properties) });
    },
    flush,
    stop() {
      clearInterval(flushTimer);
    }
  };
}

const PRODUCTION_NODE_ENV = 'production';

/**
 * The sink for this process, or null outside a production build so a local `next dev` (whose
 * .env.local carries the real connection string) never sends server telemetry to Azure.
 * App Service's own APPLICATIONINSIGHTS_CONNECTION_STRING wins over the build-time browser value;
 * WEBSITE_SITE_NAME matches the cloud role the codeless agent gives request telemetry.
 */
export function createServerTelemetrySinkForProcess(env: NodeJS.ProcessEnv, browserConnectionString: string | undefined): ServerTelemetrySink | null {
  if (env.NODE_ENV !== PRODUCTION_NODE_ENV) return null;
  const connectionString = env.APPLICATIONINSIGHTS_CONNECTION_STRING || browserConnectionString;
  if (!connectionString) return null;
  return createServerTelemetrySink({
    connectionString,
    cloudRole: env.WEBSITE_SITE_NAME || undefined,
    cloudRoleInstance: env.WEBSITE_INSTANCE_ID || undefined
  });
}
