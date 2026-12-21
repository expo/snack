const fs = require('node:fs');
const process = require('node:process');
const { GetEnvVars } = require('env-cmd');
const yaml = require('js-yaml');
const { SecretManagerServiceClient } = require('@google-cloud/secret-manager').v1;

async function getSecretEnv(name) {
  const secretmanagerClient = new SecretManagerServiceClient();
  try {
    const response = await secretmanagerClient.accessSecretVersion({ name });
    return JSON.parse(response[0].payload.data.toString());
  } catch {
    return {};
  }
}

module.exports = (async function () {
  const environment = process.env.REDIS_ENVIRONMENT ?? 'staging';
  if (environment !== 'staging' && environment !== 'production') {
    throw new Error(
      `Unsupported REDIS_ENVIRONMENT "${environment}". Set REDIS_ENVIRONMENT to "staging" or "production".`,
    );
  }
  const baseEnv = await GetEnvVars({ envFile: { filePath: './k8s/base/snackager.env' } });
  const envFile = await GetEnvVars({ envFile: { filePath: `./k8s/${environment}/snackager.env` } });
  const baseSecrets = {
    REDIS_URL: 'redis://localhost:6379/0', // proxied by port-forward-redis
  };
  const externalSecret = yaml.load(
    fs.readFileSync(`./k8s/${environment}/external-secret-env.yaml`, 'utf8'),
  );
  const secretName = externalSecret.spec.dataFrom[0].extract.key;
  const secretVersion = externalSecret.spec.dataFrom[0].extract.version;
  const secretResourceName = `projects/77257980902/secrets/${secretName}/versions/${secretVersion}`;
  const secrets = await getSecretEnv(secretResourceName);
  delete secrets['REDIS_URL']; // this is set above for the proxy

  if (!secrets.EXPO_GIT_TOKEN) {
    console.error(
      'Cannot access secrets, unable to start Snackager. External contributors cannot start Snackager and can ignore this error. snack-proxies will redirect traffic to the Snackager service running on the staging environment.\n',
    );
    throw new Error('Secrets are locked.');
  }

  return {
    development: {
      NODE_ENV: 'development',
      ...baseEnv,
      ...baseSecrets,
      ...envFile,
      ...secrets,
    },
  };
})();
