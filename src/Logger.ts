import type { KnownLogLevel, LogMethod, LogProvider } from './types.js';

const LOG_MSG_PREFIX = 'Rudder';

/** @internal */
export const LOG_LEVEL_MAP: Readonly<Record<KnownLogLevel, number>> = {
  log: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  none: 5,
};

/**
 * Service to log messages/data to output provider, default is console.
 *
 * @internal
 */
export class Logger {
  minLogLevel: number;
  logProvider: LogProvider;

  constructor(minLogLevel: number = 4) {
    this.minLogLevel = minLogLevel;
    this.logProvider = console;
  }

  log(...data: unknown[]): void {
    this.outputLog('log', data);
  }

  info(...data: unknown[]): void {
    this.outputLog('info', data);
  }

  debug(...data: unknown[]): void {
    this.outputLog('debug', data);
  }

  warn(...data: unknown[]): void {
    this.outputLog('warn', data);
  }

  error(...data: unknown[]): void {
    this.outputLog('error', data);
  }

  outputLog(logMethod: LogMethod, data: unknown[]): void {
    if (this.minLogLevel <= LOG_LEVEL_MAP[logMethod]) {
      this.logProvider[logMethod](...this.formatLogData(logMethod, data));
    }
  }

  /**
   * Formats the console message.
   */
  formatLogData(level: LogMethod, data: unknown[]): unknown[] {
    if (Array.isArray(data) && data.length > 0) {
      // trim whitespaces for original message
      const originalMsg = typeof data[0] === 'string' ? data[0].trim() : '';

      // prepare the final message
      const timestamp = new Date().toISOString();
      const msg = `${timestamp} [${LOG_MSG_PREFIX}] ${level}: ${originalMsg}`;

      const styledLogArgs: unknown[] = [msg];

      // add first it if it was not a string msg
      if (typeof data[0] !== 'string') {
        styledLogArgs.push(data[0]);
      }

      // append rest of the original arguments
      styledLogArgs.push(...data.slice(1));
      return styledLogArgs;
    }

    return data;
  }
}

/** @internal */
export default Logger;
