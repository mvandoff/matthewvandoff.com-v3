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

/**
 * A local endpoint that stalls each request like a stuck SSM: it never answers, or, with `headers`, sends
 * the response's headers and then never the body.
 */
async function stalledEndpoint(headers = false): Promise<{ url: string; requests: () => number }> {
  let requests = 0;
  server = createServer((_req, res) => {
    requests++;
    if (headers) {
      res.writeHead(200, { 'Content-Type': 'application/x-amz-json-1.1' });
      res.flushHeaders();
    }
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests: () => requests };
}

describe('the fetcher’s SSM client', () => {
  it.each([
    // requestTimeout.
    ['a request that gets no answer', false, { name: 'TimeoutError' }],
    // socketTimeout: the SDK destroys the request, and reading the body fails.
    ['a response whose body never comes', true, { message: expect.stringMatching(/^aborted/) }],
  ])(
    'gives up on %s after its timeout rather than waiting for Lambda’s',
    async (_name, headers, failure) => {
      const endpoint = await stalledEndpoint(headers);
      const ssm = createSsmClient({
        endpoint: endpoint.url,
        region: 'eu-west-2',
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
        maxAttempts: 1,
      });

      const started = Date.now();
      const error = await ssm.send(new GetParameterCommand({ Name: '/mvd/spotify/signed-in-at' })).catch((e: unknown) => e);
      const took = Date.now() - started;

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject(failure);
      expect(endpoint.requests()).toBe(1);
      expect(took).toBeGreaterThanOrEqual(SSM_TIMEOUT_MS - 100);
      expect(took).toBeLessThan(SSM_TIMEOUT_MS + 2_000);
      ssm.destroy();
    },
    SSM_TIMEOUT_MS + 10_000,
  );
});
