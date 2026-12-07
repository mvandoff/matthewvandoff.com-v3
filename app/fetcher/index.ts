/**
 * Lambda entry point: wires the real AWS clients into the handler. Bundled to dist-fetcher/index.mjs by
 * `pnpm fetcher:build`. Configured through BUCKET (the site bucket), LOG_BUCKET (the play log) and the
 * names of the four Spotify parameters in SSM; the region comes from Lambda.
 */

import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import { createHandler } from './handler.ts';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export const handler = createHandler({
  s3: new S3Client({}),
  ssm: new SSMClient({}),
  fetch,
  now: () => new Date(),
  env: {
    BUCKET: requireEnv('BUCKET'),
    LOG_BUCKET: requireEnv('LOG_BUCKET'),
    CLIENT_ID_PARAM: requireEnv('CLIENT_ID_PARAM'),
    CLIENT_SECRET_PARAM: requireEnv('CLIENT_SECRET_PARAM'),
    REFRESH_TOKEN_PARAM: requireEnv('REFRESH_TOKEN_PARAM'),
    SIGNED_IN_AT_PARAM: requireEnv('SIGNED_IN_AT_PARAM'),
  },
});
