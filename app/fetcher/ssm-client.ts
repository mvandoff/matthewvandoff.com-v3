/**
 * The fetcher's SSM client. The SDK sets no request timeout by default, so a stalled SSM would hold a run
 * until Lambda's 60 s timeout. Every recent run reads the sign-in date from SSM, so each request here gives
 * up after SSM_TIMEOUT_MS instead, and the SDK's retries (3 attempts in all) keep a stall under about 10 s.
 * A failed read of the date never fails the run (handler.ts readSignedInAt).
 */

import { SSMClient, type SSMClientConfig } from '@aws-sdk/client-ssm';

/** Connecting and the whole request each: GetParameter usually answers in well under a second. */
export const SSM_TIMEOUT_MS = 3_000;

/** `config` is for tests (an endpoint, a region, credentials, attempts); the timeouts always apply. */
export function createSsmClient(config: Omit<SSMClientConfig, 'requestHandler'> = {}): SSMClient {
  return new SSMClient({
    ...config,
    // Without throwOnRequestTimeout, a request past requestTimeout only logs a warning and keeps waiting.
    requestHandler: { connectionTimeout: SSM_TIMEOUT_MS, requestTimeout: SSM_TIMEOUT_MS, throwOnRequestTimeout: true },
  });
}
