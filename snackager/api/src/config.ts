import { registry, tmpdir } from '../../shared/settings';

type Config = {
  port: number;
  registry: string;
  tmpdir: string;
  url: string;
  redis: {
    url: string;
  };
  aws: {
    access_key: string;
    secret_key: string;
  };
  s3: {
    bucket: string;
    imports_bucket: string;
    region: string;
  };
  cloudfront: { url: string };
  api: { url: string };
  git: { access_token: string };
  sentry?: { dsn: string; environment: string };
};

function env(varName: string, testValue?: string, variables = process.env): string {
  const envVar = variables[varName];
  if (!envVar) {
    if (variables.NODE_ENV === 'test' || /cli\.[jt]s$/.test(process.argv[1] ?? '')) {
      return testValue ?? 'noop';
    }
    throw new Error(`environment variable ${varName} isn't specified`);
  }
  return envVar;
}

const config: Config = {
  registry,
  port: parseInt(process.env.PORT ?? '3012', 10),
  tmpdir,
  url: env('IMPORT_SERVER_URL'),
  redis: {
    url: env('REDIS_URL'),
  },
  aws: {
    access_key: env('AWS_ACCESS_KEY_ID'),
    secret_key: env('AWS_SECRET_ACCESS_KEY'),
  },
  s3: {
    bucket: env('S3_BUCKET'),
    imports_bucket: env('IMPORTS_S3_BUCKET'),
    region: env('S3_REGION'),
  },
  cloudfront: {
    url: env('CLOUDFRONT_URL'),
  },
  api: {
    url: env('API_SERVER_URL', 'https://api.expo.test'),
  },
  git: {
    // Access token for the "git" Expo account, which owns imported Snacks
    access_token: env('EXPO_GIT_TOKEN', 'test-git-token'),
  },
};

config.sentry = sentryConfig(process.env);

// Report to Sentry from each tier, which names its issues and alerts: `development` wherever
// NODE_ENV says so, such as `yarn start`, and on the cluster the namespace's `SENTRY_ENVIRONMENT`
// from its snackager.env. Development reports only when it has a DSN.
export function sentryConfig(variables: NodeJS.ProcessEnv): Config['sentry'] {
  if (variables.DISABLE_INSTRUMENTATION) {
    return undefined;
  }
  if (variables.NODE_ENV === 'development') {
    return variables.SENTRY_DSN
      ? { dsn: variables.SENTRY_DSN, environment: 'development' }
      : undefined;
  }
  if (variables.NODE_ENV === 'production') {
    return {
      dsn: env('SENTRY_DSN', undefined, variables),
      environment: env('SENTRY_ENVIRONMENT', undefined, variables),
    };
  }
  return undefined;
}

export default config;
