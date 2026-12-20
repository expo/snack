import raven, { type CaptureOptions } from 'raven';

import config from '../config';

type Context = {
  action: 'build' | 'serve';
  // The requested package, such as `react-native-paper@5.12.5`
  package: string;
  platforms: string[];
  extra?: Record<string, unknown>;
};

const verbs = { build: 'building', serve: 'serving' };

// Report an error the Snackager API did not expect to Sentry. Slack's alerts show the transaction
// under the error, so it names the environment, the package and what failed. The fingerprint gives
// each environment and each kind of failure an issue of its own, so that each one alerts; Sentry's
// default grouping would put every error the builder returns in one issue, since they share a
// stack.
export default function reportError(e: unknown, context: Context): void {
  if (!config.sentry) {
    return;
  }
  const { environment } = config.sentry;
  const error = e instanceof Error ? e : new Error(String(e));
  // raven sends every option as a field of the event, including the transaction its types leave out
  const options: CaptureOptions & { transaction: string } = {
    transaction: `${environment}: ${verbs[context.action]} ${
      context.package
    } for ${context.platforms.join(', ')}`,
    tags: {
      action: context.action,
      package: context.package,
      platforms: context.platforms.join(','),
    },
    extra: context.extra,
    fingerprint: [
      environment,
      context.action,
      error.name,
      // Group messages that differ only in a URL or another number, such as an object's S3 URL, but
      // keep HTTP statuses and exit codes, which tell failures apart
      error.message.replace(/https?:\/\/\S+/g, '<url>').replace(/(?<!HTTP |exit )\b\d+\b/g, '<n>'),
    ],
  };
  raven.captureException(error, options);
}
