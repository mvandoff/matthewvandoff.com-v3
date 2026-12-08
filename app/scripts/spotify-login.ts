/**
 * Spotify sign-in for the music fetcher, run again about every 6 months (see below). Asks for the
 * Spotify app's Client ID and Client secret, signs Matthew in through the browser, checks that Spotify
 * answers, and only then stores all three values, and when the sign-in happened, in SSM Parameter
 * Store, where the fetcher Lambda reads them:
 *
 *   /matthewvandoff-com-v3/spotify/client-id       String
 *   /matthewvandoff-com-v3/spotify/client-secret   SecureString
 *   /matthewvandoff-com-v3/spotify/refresh-token   SecureString
 *   /matthewvandoff-com-v3/spotify/signed-in-at    String, ISO 8601
 *
 * Run `pnpm spotify:login` with AWS credentials for the site's account (`aws sso login` first).
 * Spotify's refresh tokens die 6 months after the sign-in, and refreshing doesn't extend them, so
 * run it again before then: the fetcher logs a "sign-in expiring" warning in the last 3 weeks. Run
 * it too whenever the refresh token stops working. It reuses the stored ID and secret unless you
 * pass `--reset`. The Spotify app must list REDIRECT_URI among its Redirect URIs.
 *
 * Nothing secret is printed, and nothing is stored unless the whole sign-in worked.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { signInExpiry } from '../src/lib/music/spotify.ts';

export const PARAMS = {
  clientId: '/matthewvandoff-com-v3/spotify/client-id',
  clientSecret: '/matthewvandoff-com-v3/spotify/client-secret',
  refreshToken: '/matthewvandoff-com-v3/spotify/refresh-token',
  /** Not the refresh token's LastModifiedDate: the fetcher rewrites that parameter when Spotify rotates the token. */
  signedInAt: '/matthewvandoff-com-v3/spotify/signed-in-at',
} as const;

const PORT = 8888;
/** Spotify refuses `localhost`: a loopback redirect has to be the IP. */
export const REDIRECT_URI = `http://127.0.0.1:${PORT}/callback`;
/** What the fetcher reads: the playing track and the last 50 plays. */
export const SCOPES = ['user-read-currently-playing', 'user-read-recently-played'];
const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const RECENT_URL = 'https://api.spotify.com/v1/me/player/recently-played?limit=1';
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

/** The one method of the SSM client we use, so a test can pass a fake. */
interface Sender {
  send(command: any): Promise<any>;
}

export interface Deps {
  ssm: Sender;
  fetch: typeof fetch;
  /** Asks one question on the terminal. `hidden` keeps the answer off the screen. */
  ask: (question: string, hidden: boolean) => Promise<string>;
  openBrowser: (url: string) => void;
  log: (line: string) => void;
  now: () => Date;
  reset: boolean;
}

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readParam(ssm: Sender, name: string): Promise<string | undefined> {
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    const value: unknown = res.Parameter?.Value;
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch (error) {
    if (error instanceof Error && error.name === 'ParameterNotFound') return undefined;
    throw error;
  }
}

async function writeParam(ssm: Sender, name: string, value: string, secure: boolean): Promise<void> {
  await ssm.send(new PutParameterCommand({ Name: name, Value: value, Type: secure ? 'SecureString' : 'String', Overwrite: true }));
}

/** Waits for Spotify to send the browser back to REDIRECT_URI, and resolves to the code it carries. */
function waitForCode(state: string, onListening: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', REDIRECT_URI);
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      const ok = url.searchParams.get('state') === state && !!code && !error;
      res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(ok ? 'Signed in. You can close this tab and go back to the terminal.' : 'Sign-in failed. See the terminal.');
      finish();
      if (ok) resolve(code);
      else if (error) reject(new Error(`Spotify refused the sign-in: ${error}`));
      else reject(new Error('the callback did not match this sign-in (wrong state or no code)'));
    });
    const timer = setTimeout(() => {
      finish();
      reject(new Error('no sign-in within 5 minutes'));
    }, SIGN_IN_TIMEOUT_MS);
    function finish(): void {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
    }
    server.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`could not listen on 127.0.0.1:${PORT}: ${error.message}`));
    });
    server.listen(PORT, '127.0.0.1', onListening);
  });
}

/** One call to Spotify's token endpoint. Errors carry Spotify's own reason and never a secret. */
async function token(deps: Deps, clientId: string, clientSecret: string, form: Record<string, string>): Promise<Obj> {
  const res = await deps.fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(form),
  });
  const body: unknown = await res.json().catch(() => undefined);
  if (!res.ok || !isObj(body)) {
    const reason = isObj(body) ? [body.error, body.error_description].filter((part) => typeof part === 'string').join(': ') : '';
    throw new Error(`Spotify's token endpoint answered HTTP ${res.status}${reason ? ` (${reason})` : ''}`);
  }
  return body;
}

export async function run(deps: Deps): Promise<void> {
  const { ssm, log } = deps;

  let clientId = deps.reset ? undefined : await readParam(ssm, PARAMS.clientId);
  let clientSecret = deps.reset ? undefined : await readParam(ssm, PARAMS.clientSecret);
  if (clientId && clientSecret) {
    log('Using the Client ID and secret already stored. Pass --reset to enter new ones.');
  } else {
    log("From the Spotify app's settings page (developer.spotify.com/dashboard):");
    clientId = (await deps.ask('Client ID: ', false)).trim();
    clientSecret = (await deps.ask('Client secret (hidden): ', true)).trim();
    if (!clientId || !clientSecret) throw new Error('both the Client ID and the Client secret are needed');
  }

  const state = randomBytes(16).toString('hex');
  const authorize = new URL(AUTHORIZE_URL);
  authorize.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    scope: SCOPES.join(' '),
    state,
  }).toString();
  const code = await waitForCode(state, () => {
    log(`Opening Spotify to sign in. If no browser opens, go to:\n  ${authorize.href}`);
    deps.openBrowser(authorize.href);
  });

  const granted = await token(deps, clientId, clientSecret, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI });
  // The 6 months to the refresh token's expiry count from this grant.
  const signedInAt = deps.now();
  const refreshToken = granted.refresh_token;
  if (typeof refreshToken !== 'string' || refreshToken === '') throw new Error('Spotify sent no refresh token');

  // The fetcher only ever has the refresh token, so prove that path: refresh, then read a play.
  const refreshed = await token(deps, clientId, clientSecret, { grant_type: 'refresh_token', refresh_token: refreshToken });
  if (typeof refreshed.access_token !== 'string') throw new Error('Spotify sent no access token for the refresh token');
  const recent = await deps.fetch(RECENT_URL, { headers: { Authorization: `Bearer ${refreshed.access_token}` } });
  if (!recent.ok) throw new Error(`Spotify's recently-played answered HTTP ${recent.status}`);
  const recentBody: unknown = await recent.json();
  const last = isObj(recentBody) && Array.isArray(recentBody.items) && isObj(recentBody.items[0]) ? recentBody.items[0].track : undefined;
  log(isObj(last) && typeof last.name === 'string' ? `Spotify answered. Last played: ${last.name}` : 'Spotify answered, with no recent plays.');

  // Spotify may hand back a new refresh token on a refresh; the newest one is the one to keep.
  const keep = typeof refreshed.refresh_token === 'string' && refreshed.refresh_token !== '' ? refreshed.refresh_token : refreshToken;
  await writeParam(ssm, PARAMS.clientId, clientId, false);
  await writeParam(ssm, PARAMS.clientSecret, clientSecret, true);
  // The refresh token before signed-in-at, on purpose: the fetcher takes a new date as a new sign-in and
  // reloads its credentials once (credentialsForRun in fetcher/handler.ts), so the new token has to be in SSM
  // by then. The other way round, a run between the two writes would reload the old token under the new
  // date and keep using it until Spotify refused it.
  await writeParam(ssm, PARAMS.refreshToken, keep, true);
  await writeParam(ssm, PARAMS.signedInAt, signedInAt.toISOString(), false);
  log(`Stored in Parameter Store:\n  ${Object.values(PARAMS).join('\n  ')}`);
  log(`This sign-in expires on ${signInExpiry(signedInAt).toISOString().slice(0, 10)} (UTC). Run pnpm spotify:login again before then.`);
}

/** Input that arrived after a line's end, kept for the next question (a paste or a pipe can carry both answers). */
let pending = '';

/** Reads one line from the terminal, typed or pasted. A hidden answer is not echoed. */
export function ask(question: string, hidden: boolean): Promise<string> {
  const { stdin, stdout } = process;
  stdout.write(question);
  return new Promise((resolve, reject) => {
    let answer = '';
    const raw = stdin.isTTY;
    if (raw) stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    function done(error?: Error): void {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      if (raw) stdin.setRawMode(false);
      stdin.pause();
      if (raw) stdout.write('\n');
      if (error) reject(error);
      else resolve(answer);
    }
    function onEnd(): void {
      done();
    }
    function onData(chunk: string): void {
      for (let i = 0; i < chunk.length; i++) {
        const char = chunk[i]!;
        if (char === '\r' || char === '\n') {
          // A line end may be \r\n: the \n belongs to this line, not the next answer.
          pending = chunk.slice(i + 1).replace(/^\n/, '');
          return done();
        }
        if (char === '\u0003') return done(new Error('cancelled'));
        if (char === '\u007f' || char === '\b') {
          if (answer && raw && !hidden) stdout.write('\b \b');
          answer = answer.slice(0, -1);
        } else if (char >= ' ') {
          answer += char;
          if (raw && !hidden) stdout.write(char);
        }
      }
    }
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    if (pending) {
      const carried = pending;
      pending = '';
      onData(carried);
    }
  });
}

if (import.meta.main) {
  try {
    await run({
      // The parameters live beside the fetcher's others, in us-east-1 (infra/fetcher.tf).
      ssm: new SSMClient({ region: 'us-east-1' }),
      fetch,
      ask,
      openBrowser: (url) => void execFile('open', [url], () => {}),
      log: (line) => console.log(line),
      now: () => new Date(),
      reset: process.argv.includes('--reset'),
    });
  } catch (error) {
    console.error(`Nothing was stored: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
