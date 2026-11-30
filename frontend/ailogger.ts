// ailogger.ts
import { ApplicationInsights } from '@microsoft/applicationinsights-web';
import { getAppInsights } from './applicationinsights';
import { getServerTelemetrySink, type ServerTelemetrySink, type TelemetrySeverityLevel } from './lib/telemetry/server-telemetry-registry';

export enum LogLevel {
  DEBUG = 'debug',
  INFO = 'info',
  WARN = 'warn',
  ERROR = 'error',
  CRITICAL = 'critical'
}

export interface LogContext {
  [key: string]: any;
}

// Application Insights SeverityLevel: Verbose 0, Information 1, Warning 2, Error 3, Critical 4.
const levelToSeverityCode: Record<LogLevel, TelemetrySeverityLevel> = {
  [LogLevel.DEBUG]: 0,
  [LogLevel.INFO]: 1,
  [LogLevel.WARN]: 2,
  [LogLevel.ERROR]: 3,
  [LogLevel.CRITICAL]: 4
};

/**
 * Core logger that emits to Application Insights and also falls back to console.
 * In the browser it uses the web SDK; in the Node server process it uses the sink
 * instrumentation-node registers (#433), because the web SDK never runs there.
 */
class Logger {
  // Resolved lazily on every access: this module is imported at page-chunk
  // load, which races the Providers useEffect that calls initializeAppInsights.
  // Capturing the instance once in a constructor left `ai` permanently null
  // whenever the logger module loaded first, silently dropping all telemetry.
  private get ai(): ApplicationInsights | null {
    try {
      return getAppInsights();
    } catch (error) {
      console.warn('[ailogger] Failed to get Application Insights instance:', error);
      return null;
    }
  }

  private get serverSink(): ServerTelemetrySink | null {
    return typeof window === 'undefined' ? getServerTelemetrySink() : null;
  }

  debug(message: string, context?: LogContext) {
    this.trackTrace(LogLevel.DEBUG, message, context);
  }

  info(message: string, context?: LogContext) {
    this.trackTrace(LogLevel.INFO, message, context);
  }

  warn(message: string, context?: LogContext) {
    this.trackTrace(LogLevel.WARN, message, context);
  }

  error(message: string, error?: Error, context?: LogContext) {
    this.trackException(LogLevel.ERROR, message, error, context);
  }

  critical(message: string, error?: Error, context?: LogContext) {
    this.trackException(LogLevel.CRITICAL, message, error, context);
  }

  event(name: string, properties?: LogContext) {
    const normalized = this.normalizeProps(properties);
    this.sendToAppInsights(
      'event',
      ai => ai.trackEvent({ name }, normalized),
      sink => sink.trackEvent(name, normalized)
    );
    console.log(`[EVENT] ${name}`, normalized);
  }

  metric(name: string, value: number, properties?: LogContext) {
    const normalized = this.normalizeProps(properties);
    this.sendToAppInsights(
      'metric',
      ai => ai.trackMetric({ name, average: value }, normalized),
      sink => sink.trackMetric(name, value, normalized)
    );
    console.log(`[METRIC] ${name}=${value}`, normalized);
  }

  private trackException(level: LogLevel.ERROR | LogLevel.CRITICAL, message: string, error: Error | undefined, context: LogContext | undefined) {
    const mergedContext = { ...context, stack: error?.stack, name: error?.name };
    const exception = error ?? new Error(message);
    const severityLevel = levelToSeverityCode[level];
    const normalized = this.normalizeProps(mergedContext);
    this.sendToAppInsights(
      `${level} exception`,
      ai => ai.trackException({ exception, severityLevel }, normalized),
      sink => sink.trackException(exception, severityLevel, normalized)
    );
    this.trackTrace(level, message, mergedContext);
  }

  /** The browser SDK when it is up, otherwise the server sink; a telemetry failure never escapes the logger. */
  private sendToAppInsights(what: string, sendInBrowser: (ai: ApplicationInsights) => void, sendFromServer: (sink: ServerTelemetrySink) => void) {
    try {
      const ai = this.ai;
      if (ai) {
        sendInBrowser(ai);
        return;
      }
      const sink = this.serverSink;
      if (sink) sendFromServer(sink);
    } catch (aiError) {
      console.warn(`[ailogger] Failed to track ${what} to Application Insights:`, aiError);
    }
  }

  private normalizeProps(props?: LogContext) {
    return {
      ...props,
      timestamp: new Date().toISOString(),
      logger: typeof window === 'undefined' ? 'server' : 'client'
    };
  }

  private trackTrace(level: LogLevel, message: string, context?: LogContext) {
    const normalized = this.normalizeProps(context);
    const severityLevel = levelToSeverityCode[level];
    this.sendToAppInsights(
      'trace',
      ai => ai.trackTrace({ message, severityLevel }, normalized),
      sink => sink.trackTrace(message, severityLevel, normalized)
    );

    // Fallback to console (respecting level)
    // Ensure console logging never throws errors
    try {
      switch (level) {
        case LogLevel.DEBUG:
          console.debug(`[DEBUG] ${message}`, normalized);
          break;
        case LogLevel.INFO:
          console.info(`[INFO] ${message}`, normalized);
          break;
        case LogLevel.WARN:
          console.warn(`[WARN] ${message}`, normalized);
          break;
        case LogLevel.ERROR:
        case LogLevel.CRITICAL:
          console.error(`[${level.toUpperCase()}] ${message}`, normalized);
          break;
      }
    } catch (consoleError) {
      // Last resort - if even console fails, try basic console.log
      try {
        console.log(`[${level.toUpperCase()}] ${message}`);
      } catch {
        // Silently fail if all logging mechanisms fail
      }
    }
  }
}

const ailogger = new Logger();
export default ailogger;
