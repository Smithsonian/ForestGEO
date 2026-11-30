/**
 * Where ailogger finds the server-side Application Insights sink (#433). Free of Node imports so
 * ailogger, which also runs in the browser, can read it. instrumentation-node registers the sink once
 * per process; it lives on globalThis because Next.js can evaluate instrumentation and route
 * bundles as separate module instances, and dev-mode HMR re-evaluates modules.
 */

/** Application Insights SeverityLevel: Verbose 0, Information 1, Warning 2, Error 3, Critical 4. */
export type TelemetrySeverityLevel = 0 | 1 | 2 | 3 | 4;

export type TelemetryProperties = Record<string, unknown>;

export interface ServerTelemetrySink {
  trackException(error: Error, severityLevel: TelemetrySeverityLevel, properties: TelemetryProperties): void;
  trackTrace(message: string, severityLevel: TelemetrySeverityLevel, properties: TelemetryProperties): void;
  trackEvent(name: string, properties: TelemetryProperties): void;
  trackMetric(name: string, value: number, properties: TelemetryProperties): void;
  flush(): Promise<void>;
  stop(): void;
}

const SERVER_TELEMETRY_SINK_SENTINEL = Symbol.for('forestgeo.serverTelemetrySink');

type ServerTelemetryGlobal = typeof globalThis & { [SERVER_TELEMETRY_SINK_SENTINEL]?: ServerTelemetrySink };

export function getServerTelemetrySink(): ServerTelemetrySink | null {
  return (globalThis as ServerTelemetryGlobal)[SERVER_TELEMETRY_SINK_SENTINEL] ?? null;
}

/** Replaces (and stops) any sink a previous evaluation registered, so a reload never leaves two flush timers. */
export function registerServerTelemetrySink(sink: ServerTelemetrySink | null): void {
  const telemetryGlobal = globalThis as ServerTelemetryGlobal;
  telemetryGlobal[SERVER_TELEMETRY_SINK_SENTINEL]?.stop();
  if (sink) {
    telemetryGlobal[SERVER_TELEMETRY_SINK_SENTINEL] = sink;
  } else {
    delete telemetryGlobal[SERVER_TELEMETRY_SINK_SENTINEL];
  }
}
