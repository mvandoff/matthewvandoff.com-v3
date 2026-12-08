import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { afterEach, describe, expect, it } from 'vitest';
import { createSsmClient, SSM_TIMEOUT_MS } from '../../../fetcher/ssm-client.ts';

let server: Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
  server = undefined;
});

/** A local endpoint that takes each request and never answers it, like a stalled SSM. */
async function stalledEndpoint(): Promise<{ url: string; requests: () => number }> {
  let requests = 0;
  server = createServer(() => {
    requests++;
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests: () => requests };
}

describe('the fetcher’s SSM client', () => {
  it(
    'gives up on a stalled request after its timeout rather than waiting for Lambda’s',
    async () => {
      const endpoint = await stalledEndpoint();
      const ssm = createSsmClient({
        endpoint: endpoint.url,
        region: 'eu-west-2',
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
        maxAttempts: 1,
      });

      const started = Date.now();
      const error = await ssm.send(new GetParameterCommand({ Name: '/mvd/spotify/signed-in-at' })).catch((e: unknown) => e);
      const took = Date.now() - started;

      expect(error).toMatchObject({ name: 'TimeoutError' });
      expect(endpoint.requests()).toBe(1);
      expect(took).toBeGreaterThanOrEqual(SSM_TIMEOUT_MS - 100);
      expect(took).toBeLessThan(SSM_TIMEOUT_MS + 2_000);
      ssm.destroy();
    },
    SSM_TIMEOUT_MS + 10_000,
  );
});
