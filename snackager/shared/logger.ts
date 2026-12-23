import bunyan from 'bunyan';

// Write a record as JSON with each error, under any field and at any depth, as its name, message,
// stack, cause and own fields: JSON.stringify writes an error's name, message and stack as `{}`,
// because they are not enumerable. Logging never throws: a BigInt is written as a string, and a
// record that still cannot be written is written as its level, severity, time and message with the
// reason.
function safeStringify(record: Record<string, unknown>): string {
  const cycles = bunyan.safeCycles();
  try {
    return JSON.stringify(record, function (this: unknown, key: string, value: unknown) {
      const written: unknown = cycles.call(this, key, value);
      if (written instanceof Error) {
        return describeError(written);
      }
      return typeof written === 'bigint' ? written.toString() : written;
    });
  } catch (e) {
    const fields = ['name', 'hostname', 'pid', 'level', 'severity', 'time', 'v', 'message', 'msg'];
    return JSON.stringify({
      ...Object.fromEntries(
        fields
          .map((field) => [field, record[field]])
          .filter(
            ([, value]) => ['string', 'number'].includes(typeof value) || value instanceof Date,
          ),
      ),
      logError: `The record's other fields could not be written as JSON: ${String(e)}`,
    });
  }
}

// Write at most this many characters of an error's message and of its stack, as the builder does for
// error messages: a failed in-pod build's message, already in the record's text, can pass 170 KB, and
// Cloud Logging rejects entries over 256 KB
const maxErrorText = 8192;

// Describe an error by its own fields, such as a system error's `code` or a package error's
// `retryable`, its name and message, its stack, and the cause or errors it wraps. The stack leaves
// out its opening lines when they repeat the name and message, which a failed build makes long.
function describeError(e: Error): unknown {
  try {
    const name = String(e.name);
    const message = String(e.message);
    const header = message ? `${name}: ${message}` : name;
    const stack =
      typeof e.stack === 'string' && e.stack.startsWith(header + '\n')
        ? e.stack.slice(header.length + 1)
        : e.stack;
    return {
      ...e,
      name,
      message: truncate(message),
      ...(typeof stack === 'string' ? { stack: truncate(stack) } : {}),
      ...(e.cause === undefined ? {} : { cause: e.cause }),
      ...(e instanceof AggregateError ? { errors: e.errors } : {}),
    };
  } catch {
    return '[An error that could not be described]';
  }
}

function truncate(text: string): string {
  return text.length <= maxErrorText
    ? text
    : `${text.slice(0, maxErrorText)}… (${text.length - maxErrorText} more characters)`;
}

type LogFormat = 'text' | 'bunyan' | 'google';

// Google Cloud Logging takes an entry's severity from its `severity` field and does not read bunyan's
// `level`: https://docs.cloud.google.com/logging/docs/structured-logging
const googleSeverities: Record<number, string> = {
  [bunyan.INFO]: 'INFO',
  [bunyan.WARN]: 'WARNING',
  [bunyan.ERROR]: 'ERROR',
  [bunyan.FATAL]: 'CRITICAL',
};

let logFormat: LogFormat = 'google';
let logLevel = 0;

class LogStream {
  write(record: any): boolean {
    const { msg: originalMessage, pkg, ...recordToWrite } = record;
    let msg = originalMessage;
    let { level } = record;

    // prepend the package name & version to the message
    if (msg === 'request finish') {
      msg = `--> ${record.req.method} ${record.req.url} ${record.res.statusCode} ${Math.round(
        record.duration,
      )}ms`;
      if (record.res.statusCode >= 500) {
        level = bunyan.ERROR;
      }
    } else if (pkg) {
      msg = `${pkg.name}@${pkg.version || ''} ${msg}`;
      recordToWrite.pkg = {
        ...pkg,
      };
      delete recordToWrite.pkg.devDependencies;
      delete recordToWrite.pkg.dist;
    }

    // bunyan cli prefers "msg", google prefers "message"
    if (logFormat === 'google') {
      recordToWrite.message = msg;
      recordToWrite.severity = googleSeverities[level];
    } else {
      recordToWrite.msg = msg;
    }

    if (level >= logLevel) {
      const output =
        (logFormat === 'text'
          ? `${bunyan.nameFromLevel[level].toUpperCase()}: ${msg}`
          : safeStringify(recordToWrite)) + '\n';
      if (level <= bunyan.INFO && process.env.SNACKAGER_BUNDLER !== '1') {
        process.stdout.write(output);
      } else {
        process.stderr.write(output);
      }
    }
    return true;
  }
}

export default bunyan.createLogger({
  name: 'snackager',
  streams: [
    {
      type: 'raw',
      // @ts-expect-error TODO: check if we can make the logstream compatible with a writable stream
      stream: new LogStream(),
    },
  ],
});

export function setLogFormat(format: LogFormat): void {
  logFormat = format;
}

export function setLogLevel(level: number = 0): void {
  logLevel = level;
}
