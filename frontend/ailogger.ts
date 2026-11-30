// ailogger.ts
import { ApplicationInsights } from '@microsoft/applicationinsights-web';
import { getAppInsights } from './applicationinsights';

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
const levelToSeverityCode: Record<LogLevel, number> = {
  [LogLevel.DEBUG]: 0,
  [LogLevel.INFO]: 1,
  [LogLevel.WARN]: 2,
  [LogLevel.ERROR]: 3,
  [LogLevel.CRITICAL]: 4
};

/**
 * Core logger that emits to Application Insights and also falls back to console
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
    const mergedContext = { ...context, stack: error?.stack, name: error?.name };
    if (this.ai) {
      try {
        this.ai.trackException(
          {
            exception: error ?? new Error(message),
            severityLevel: levelToSeverityCode[LogLevel.ERROR]
          },
          this.normalizeProps(mergedContext)
        );
      } catch (aiError) {
        console.warn('[ailogger] Failed to track exception to Application Insights:', aiError);
      }
    }
    this.trackTrace(LogLevel.ERROR, message, mergedContext);
  }

  critical(message: string, error?: Error, context?: LogContext) {
    const mergedContext = { ...context, stack: error?.stack, name: error?.name };
    if (this.ai) {
      try {
        this.ai.trackException(
          {
            exception: error ?? new Error(message),
            severityLevel: levelToSeverityCode[LogLevel.CRITICAL]
          },
          this.normalizeProps(mergedContext)
        );
      } catch (aiError) {
        console.warn('[ailogger] Failed to track critical exception to Application Insights:', aiError);
      }
    }
    this.trackTrace(LogLevel.CRITICAL, message, mergedContext);
  }

  event(name: string, properties?: LogContext) {
    if (this.ai) {
      try {
        this.ai.trackEvent({ name }, this.normalizeProps(properties));
      } catch (aiError) {
        console.warn('[ailogger] Failed to track event to Application Insights:', aiError);
      }
    }
    console.log(`[EVENT] ${name}`, this.normalizeProps(properties));
  }

  metric(name: string, value: number, properties?: LogContext) {
    if (this.ai) {
      try {
        this.ai.trackMetric({ name, average: value }, this.normalizeProps(properties));
      } catch (aiError) {
        console.warn('[ailogger] Failed to track metric to Application Insights:', aiError);
      }
    }
    console.log(`[METRIC] ${name}=${value}`, this.normalizeProps(properties));
  }

  private normalizeProps(props?: LogContext) {
    return {
      ...props,
      timestamp: new Date().toISOString(),
      logger: 'client' // you can customize per environment
    };
  }

  private trackTrace(level: LogLevel, message: string, context?: LogContext) {
    const normalized = this.normalizeProps(context);
    if (this.ai) {
      try {
        this.ai.trackTrace(
          {
            message,
            severityLevel: levelToSeverityCode[level]
          },
          normalized
        );
      } catch (aiError) {
        console.warn('[ailogger] Failed to track trace to Application Insights:', aiError);
      }
    }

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
