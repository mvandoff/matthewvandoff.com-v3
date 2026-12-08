/**
 * The fetcher's SSM client. The SDK sets no request timeout by default, so a stalled SSM would hold a run
 * until Lambda's 60 s timeout. Every recent run reads the sign-in date from SSM, so each request here gives
 * up after SSM_TIMEOUT_MS instead, whether SSM stalls connecting, before answering or partway through the
 * answer, and the SDK's retries (3 attempts in all) keep a stall under about 10 s. A failed read of the date
 * never fails the run (handler.ts readSignedInAt).
 */

import { SSMClient, type SSMClientConfig } from '@aws-sdk/client-ssm';

/** Each of the timeouts below: GetParameter usually answers in well under a second. */
export const SSM_TIMEOUT_MS = 3_000;

/** `config` is for tests (an endpoint, a region, credentials, attempts); the timeouts always apply. */
export function createSsmClient(config: Omit<SSMClientConfig, 'requestHandler'> = {}): SSMClient {
  return new SSMClient({
    ...config,
    requestHandler: {
      connectionTimeout: SSM_TIMEOUT_MS,
      // Until the response's headers arrive. Without throwOnRequestTimeout, passing it only logs a warning.
      requestTimeout: SSM_TIMEOUT_MS,
      throwOnRequestTimeout: true,
      // The socket idle that long at any point, so a body that stops coming after the headers fails too:
      // requestTimeout is cleared once the headers arrive.
      socketTimeout: SSM_TIMEOUT_MS,
    },
  });
}
