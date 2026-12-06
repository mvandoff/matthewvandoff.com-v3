/**
 * The fetcher Lambda's logic: read Spotify, keep the play log, write the music files to S3.
 * One function for both schedules; the event says which (see ADRs 0002 and 0003):
 *
 *   recent  read the playing track and the last 50 plays, add new plays to the log, write music/recent.json
 *   top     read the whole log and write the 12 top lists
 *
 * The log is plays/YYYY-MM.jsonl in its own private bucket (src/lib/music/plays.ts). All I/O comes in
 * through createHandler so tests can fake it. Nothing here may import from Astro or the site.
 */

import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { RECENT_KEY, topKey, type TopFile } from '../src/lib/music/files.ts';
import { groupByMonth, mergePlays, parseMonth, playMonth, topLists, writeMonth, type Play } from '../src/lib/music/plays.ts';
import {
  playsFromRecentlyPlayed,
  recentFile,
  RECENT_LIMIT,
  type SpotifyCurrentlyPlaying,
  type SpotifyRecentlyPlayed,
} from '../src/lib/music/spotify.ts';

/** The one method of the AWS clients we use, so tests can pass fakes. */
interface Sender {
  send(command: any): Promise<any>;
}

export interface Deps {
  s3: Sender;
  ssm: Sender;
  fetch: typeof fetch;
  now: () => Date;
  env: {
    /** The site bucket, where the music files go. */
    BUCKET: string;
    /** The private bucket holding the play log. */
    LOG_BUCKET: string;
    CLIENT_ID_PARAM: string;
    CLIENT_SECRET_PARAM: string;
    REFRESH_TOKEN_PARAM: string;
  };
}

export interface FetcherEvent {
  mode?: string;
}

const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API_URL = 'https://api.spotify.com/v1';
const TIMEOUT_MS = 8_000;
/** An access token is used until this long before Spotify says it expires. */
const TOKEN_MARGIN_MS = 60_000;
/** The most recently-played gives. Each run asks for all of them, so a play Spotify reports late is still kept. */
const RECENT_FETCH_LIMIT = 50;
const TOP_CONCURRENCY = 3;
const RECENT_CACHE = 'public, max-age=30';
const TOP_CACHE = 'public, max-age=300';
const LOG_PREFIX = 'plays/';
const LOG_KEY = /^plays\/\d{4}-\d{2}\.jsonl$/;

interface Credentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Set when Spotify rotated the refresh token and writing it back to SSM hasn't worked yet. */
  unsaved?: boolean;
}

interface AccessToken {
  value: string;
  expiresAt: number;
}

/**
 * A failure that means the credentials themselves are bad: the token endpoint refused them, or the
 * API answered 401 or 403. The cached credentials are dropped so the next run reads SSM again.
 */
class AuthError extends Error {
  override name = 'AuthError';
}

/** A failed Spotify call. `retryAfter` is a 429's Retry-After header, in seconds, as Spotify sent it. */
class SpotifyError extends Error {
  override name = 'SpotifyError';
  readonly retryAfter: string | undefined;
  constructor(message: string, retryAfter: string | undefined) {
    super(message);
    this.retryAfter = retryAfter;
  }
}

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/** Absent, null, or valid. */
function optional(value: unknown, valid: (v: unknown) => boolean): boolean {
  return value === undefined || value === null || valid(value);
}

const isSize = (value: unknown) => optional(value, (v) => typeof v === 'number');
const isImages = (value: unknown) => Array.isArray(value) && value.every((i) => isObj(i) && isString(i.url) && isSize(i.width) && isSize(i.height));
const isAlbum = (value: unknown) => isObj(value) && optional(value.name, isString) && optional(value.images, isImages);

/** Whether a track object has the shape spotify.ts reads. */
function isTrackShape(t: Obj): boolean {
  return (
    isString(t.name) &&
    optional(t.uri, isString) &&
    Array.isArray(t.artists) &&
    t.artists.every((a) => isObj(a) && isString(a.name)) &&
    optional(t.album, isAlbum)
  );
}

/** A played item: absent, or an object with a type, and when that type is track, a track's shape. */
function isItemShape(item: unknown): boolean {
  return optional(item, (i) => isObj(i) && isString(i.type) && (i.type !== 'track' || isTrackShape(i)));
}

/** Throws a clear error, rather than letting the mapping fail with a TypeError, when the body isn't what it reads. */
function validateCurrentlyPlaying(body: unknown): asserts body is SpotifyCurrentlyPlaying {
  const ok = isObj(body) && typeof body.is_playing === 'boolean' && isString(body.currently_playing_type) && isItemShape(body.item);
  if (!ok) throw new Error('unexpected currently-playing response shape');
}

function validateRecentlyPlayed(body: unknown): asserts body is SpotifyRecentlyPlayed {
  const ok =
    isObj(body) &&
    Array.isArray(body.items) &&
    body.items.every((i) => isObj(i) && isString(i.played_at) && !Number.isNaN(Date.parse(i.played_at)) && isItemShape(i.track));
  if (!ok) throw new Error('unexpected recently-played response shape');
}

/** The HTTP Basic credentials of the token endpoint: as secret as the client secret itself. */
function basic(clientId: string, clientSecret: string): string {
  return Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
}

/** A conditional write refused because the object changed since it was read. */
function isPreconditionFailed(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  return error.name === 'PreconditionFailed' || status === 412;
}

/** With s3:ListBucket a missing key is NoSuchKey. Anything else (AccessDenied, throttling) is a real failure. */
function isNoSuchKey(error: unknown): boolean {
  return error instanceof Error && error.name === 'NoSuchKey';
}

function monthKey(at: string): string {
  return `${LOG_PREFIX}${playMonth(at)}.jsonl`;
}

/** The key of the month before `now`'s month. */
function previousMonthKey(now: Date): string {
  return monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString());
}

export function createHandler(deps: Deps) {
  const { s3, ssm, env } = deps;
  let credentials: Credentials | undefined;
  let accessToken: AccessToken | undefined;
  /** Every secret this instance has held, for redaction. Kept after the cache is dropped. */
  const secrets = new Set<string>();

  function remember(...values: string[]): void {
    for (const value of values) if (value) secrets.add(value);
  }

  /** The secrets travel in headers and bodies, never in URLs, but no message may carry one even so. */
  function redact(text: string): string {
    let out = text;
    for (const secret of secrets) out = out.replaceAll(secret, '[redacted]');
    return out;
  }

  function errorMessage(error: unknown): string {
    return redact(error instanceof Error ? error.message : String(error));
  }

  function log(event: string, fields: Record<string, unknown> = {}): void {
    console.log(JSON.stringify({ event, ...fields }));
  }

  function logError(event: string, error: unknown, fields: Record<string, unknown> = {}): void {
    const retryAfter = error instanceof SpotifyError && error.retryAfter !== undefined ? { retryAfter: error.retryAfter } : {};
    console.error(JSON.stringify({ event, ...fields, ...retryAfter, error: errorMessage(error) }));
  }

  async function getParameter(name: string): Promise<string> {
    const res = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    const value: unknown = res.Parameter?.Value;
    if (!isString(value) || value === '') throw new Error(`SSM parameter ${name} has no value`);
    return value;
  }

  /** Cached for the life of the instance, but only once all three loaded, so a failed load is retried next run. */
  async function loadCredentials(): Promise<Credentials> {
    if (credentials) return credentials;
    const [clientId, clientSecret, refreshToken] = await Promise.all([
      getParameter(env.CLIENT_ID_PARAM),
      getParameter(env.CLIENT_SECRET_PARAM),
      getParameter(env.REFRESH_TOKEN_PARAM),
    ]);
    remember(clientId, clientSecret, refreshToken, basic(clientId, clientSecret));
    credentials = { clientId, clientSecret, refreshToken };
    return credentials;
  }

  /** Writes a refresh token Spotify rotated back to SSM. Until that works, every run tries again. */
  async function saveRefreshToken(creds: Credentials): Promise<void> {
    if (!creds.unsaved) return;
    await ssm.send(new PutParameterCommand({ Name: env.REFRESH_TOKEN_PARAM, Value: creds.refreshToken, Type: 'SecureString', Overwrite: true }));
    creds.unsaved = false;
    log('refresh token saved');
  }

  /**
   * One HTTP call under the 8s timeout, which covers reading the body too. Resolves to the response
   * and its parsed body: undefined for an empty body or one that isn't JSON.
   */
  async function call(url: string, init: RequestInit): Promise<{ res: Response; body: unknown; empty: boolean }> {
    // Not AbortSignal.timeout: the timer has to cover reading the body, and fake timers can't drive that one.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timed out')), TIMEOUT_MS);
    try {
      const res = await deps.fetch(url, { ...init, signal: controller.signal });
      const text = await res.text();
      let body: unknown;
      try {
        body = text === '' ? undefined : JSON.parse(text);
      } catch {
        body = undefined;
      }
      return { res, body, empty: text.trim() === '' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** A 429's error, carrying its Retry-After into the message and the log line. The next run is a minute away. */
  function tooMany(what: string, res: Response): SpotifyError {
    const retryAfter = res.headers.get('retry-after') ?? undefined;
    return new SpotifyError(`${what} answered HTTP 429${retryAfter !== undefined ? `, retry after ${retryAfter}s` : ''}`, retryAfter);
  }

  /** Trades the refresh token for an access token, or reuses the one held until shortly before it expires. */
  async function getAccessToken(): Promise<string> {
    const creds = await loadCredentials();
    await saveRefreshToken(creds);
    if (accessToken && deps.now().getTime() < accessToken.expiresAt - TOKEN_MARGIN_MS) return accessToken.value;

    const what = 'Spotify token refresh';
    let res: Response;
    let body: unknown;
    try {
      ({ res, body } = await call(TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic(creds.clientId, creds.clientSecret)}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: creds.refreshToken }).toString(),
      }));
    } catch (error) {
      throw new Error(`${what} failed: ${errorMessage(error)}`);
    }
    if (res.status === 429) throw tooMany(what, res);
    if (!res.ok) {
      // The token endpoint reports errors as {error, error_description}.
      const code = isObj(body) && isString(body.error) ? body.error : undefined;
      const description = isObj(body) && isString(body.error_description) ? `: ${body.error_description}` : '';
      const message = `${what} failed: HTTP ${res.status}${code ? ` ${code}${description}` : ''}`;
      if (res.status === 401 || code === 'invalid_grant' || code === 'invalid_client') throw new AuthError(message);
      throw new Error(message);
    }
    if (!isObj(body) || !isString(body.access_token) || body.access_token === '' || typeof body.expires_in !== 'number') {
      throw new Error(`${what} failed: unexpected response shape`);
    }
    remember(body.access_token);
    accessToken = { value: body.access_token, expiresAt: deps.now().getTime() + body.expires_in * 1000 };

    // Spotify may send a new refresh token with a refresh, and the old one may then stop working.
    if (isString(body.refresh_token) && body.refresh_token !== '' && body.refresh_token !== creds.refreshToken) {
      remember(body.refresh_token);
      creds.refreshToken = body.refresh_token;
      creds.unsaved = true;
      await saveRefreshToken(creds);
    }
    return accessToken.value;
  }

  /** One GET of the Web API. Resolves to the parsed body, or null for a success with no body (204, or an empty 200). */
  async function spotify(token: string, path: string): Promise<unknown> {
    const what = `Spotify ${path.split('?')[0]}`;
    let res: Response;
    let body: unknown;
    let empty: boolean;
    try {
      ({ res, body, empty } = await call(`${API_URL}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }));
    } catch (error) {
      throw new Error(`${what} failed: ${errorMessage(error)}`);
    }
    if (res.ok && (res.status === 204 || empty)) return null;
    if (res.status === 429) throw tooMany(what, res);
    if (!res.ok) {
      // The Web API reports errors as {error: {status, message}}.
      const detail = isObj(body) && isObj(body.error) && isString(body.error.message) ? `: ${body.error.message}` : '';
      const message = `${what} failed: HTTP ${res.status}${detail}`;
      // 403 too: a sign-in missing a scope, fixed by signing in again, which the next run should pick up.
      if (res.status === 401 || res.status === 403) throw new AuthError(message);
      throw new Error(message);
    }
    if (body === undefined) throw new Error(`${what} failed: response was not JSON`);
    return body;
  }

  /** The stored file's content without fetchedAt, or undefined when there is none (or it isn't ours to compare). */
  async function readStored(key: string): Promise<string | undefined> {
    let text: string;
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: env.BUCKET, Key: key }));
      text = await res.Body.transformToString();
    } catch (error) {
      if (isNoSuchKey(error)) return undefined;
      throw error;
    }
    try {
      return withoutFetchedAt(JSON.parse(text));
    } catch {
      return undefined;
    }
  }

  function withoutFetchedAt(file: unknown): string {
    const { fetchedAt: _fetchedAt, ...rest } = file as Obj;
    return JSON.stringify(rest);
  }

  /** Writes `file` unless the stored content already matches it, ignoring fetchedAt. */
  async function publish(key: string, file: { fetchedAt: string }, cacheControl: string): Promise<void> {
    if ((await readStored(key)) === withoutFetchedAt(file)) {
      log('unchanged', { key });
      return;
    }
    await s3.send(
      new PutObjectCommand({
        Bucket: env.BUCKET,
        Key: key,
        Body: JSON.stringify(file),
        ContentType: 'application/json; charset=utf-8',
        CacheControl: cacheControl,
      }),
    );
    log('wrote', { key });
  }

  /**
   * A month of the log, with the ETag it was read at (undefined when the month has no object yet,
   * which is an empty month). Any other failure throws.
   */
  async function readMonth(key: string): Promise<{ plays: Play[]; etag: string | undefined }> {
    let text: string;
    let etag: string | undefined;
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: env.LOG_BUCKET, Key: key }));
      text = await res.Body.transformToString();
      etag = isString(res.ETag) ? res.ETag : undefined;
    } catch (error) {
      if (isNoSuchKey(error)) return { plays: [], etag: undefined };
      throw error;
    }
    try {
      return { plays: parseMonth(text), etag };
    } catch (error) {
      throw new Error(`${key}: ${errorMessage(error)}`);
    }
  }

  /**
   * Writes a month only if it is still as it was read: the same ETag, or still absent. Anything else
   * (the backfill script writing the same month meanwhile) fails the run, and the next run merges again.
   */
  async function writeMonthFile(key: string, plays: Play[], etag: string | undefined): Promise<void> {
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: env.LOG_BUCKET,
          Key: key,
          Body: writeMonth(plays),
          ContentType: 'application/x-ndjson; charset=utf-8',
          ...(etag !== undefined ? { IfMatch: etag } : { IfNoneMatch: '*' }),
        }),
      );
    } catch (error) {
      if (isPreconditionFailed(error)) throw new Error(`${key} changed since it was read; the next run merges again`);
      throw error;
    }
  }

  async function recent(token: string): Promise<void> {
    // Both calls start together, but the log waits only on recently-played: when currently-playing
    // fails, the plays are still logged, and only recent.json waits for a later run.
    const current = spotify(token, '/me/player/currently-playing');
    current.catch(() => {}); // Awaited below; this keeps an early failure of the log from leaving it unhandled.
    const page = await spotify(token, `/me/player/recently-played?limit=${RECENT_FETCH_LIMIT}`);
    validateRecentlyPlayed(page);
    const fetched = playsFromRecentlyPlayed(page);

    // Merge the fetched plays into their months, reading every month before writing any, so a failed read
    // writes nothing. mergePlays dedupes by `at`: a play two runs both see is logged once, and one Spotify
    // reports late, with an earlier played_at, is still added.
    const months = new Map<string, Play[]>();
    const changed: { key: string; added: number; etag: string | undefined }[] = [];
    for (const [key, plays] of groupByMonth(fetched)) {
      const stored = await readMonth(key);
      const merged = mergePlays(stored.plays, plays);
      months.set(key, merged.plays);
      if (merged.added > 0) changed.push({ key, added: merged.added, etag: stored.etag });
    }
    for (const { key, added, etag } of changed) {
      await writeMonthFile(key, months.get(key)!, etag);
      log('logged', { key, added });
    }

    // Nothing playing is a 204, or a success with no body.
    const playing = await current;
    if (playing !== null) validateCurrentlyPlaying(playing);

    // The newest plays: this month's, and the month before's when this one holds too few.
    const now = deps.now();
    const month = async (key: string) => months.get(key) ?? (await readMonth(key)).plays;
    let newest = await month(monthKey(now.toISOString()));
    if (newest.length < RECENT_LIMIT) newest = [...(await month(previousMonthKey(now))), ...newest];

    await publish(RECENT_KEY, recentFile(playing, newest.slice(-RECENT_LIMIT), now), RECENT_CACHE);
  }

  /** Every month's key in the log, oldest first. */
  async function listMonths(): Promise<string[]> {
    const keys: string[] = [];
    let next: string | undefined;
    do {
      const res = await s3.send(new ListObjectsV2Command({ Bucket: env.LOG_BUCKET, Prefix: LOG_PREFIX, ContinuationToken: next }));
      for (const object of res.Contents ?? []) if (isString(object.Key) && LOG_KEY.test(object.Key)) keys.push(object.Key);
      next = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (next);
    return keys.sort();
  }

  /**
   * The 12 top lists from the whole log. A failed read of the log fails the run before anything is
   * written. After that, one bad list must not hold the others back, and 12 writes can't be atomic
   * anyway, so each list that works is published, each failure is logged, and the run throws at the end.
   */
  async function top(): Promise<void> {
    // Month by month, each parsed as it arrives, so the run holds parsed plays but never every month's text.
    const plays: Play[] = [];
    const keys = await listMonths();
    if (keys.length === 0) {
      // Before the first play is logged, the lists that are up stay up rather than becoming empty.
      log('empty log, nothing written');
      return;
    }
    for (const key of keys) for (const play of (await readMonth(key)).plays) plays.push(play);
    log('read log', { months: keys.length, plays: plays.length });

    const queue: TopFile[] = topLists(plays, deps.now());
    const total = queue.length;
    const failures: string[] = [];
    async function worker(): Promise<void> {
      for (let file = queue.shift(); file; file = queue.shift()) {
        const key = topKey(file.kind, file.period);
        try {
          await publish(key, file, TOP_CACHE);
        } catch (error) {
          logError('failed', error, { key });
          failures.push(`${key}: ${errorMessage(error)}`);
        }
      }
    }
    await Promise.all(Array.from({ length: TOP_CONCURRENCY }, worker));
    if (failures.length > 0) throw new Error(`${failures.length} of ${total} top lists failed: ${failures.join('; ')}`);
  }

  return async function handler(event: FetcherEvent | null | undefined): Promise<void> {
    const mode = event?.mode;
    try {
      if (mode !== 'recent' && mode !== 'top') throw new Error(`unknown mode ${JSON.stringify(mode)}, expected "recent" or "top"`);
      if (mode === 'recent') await recent(await getAccessToken());
      else await top();
    } catch (error) {
      if (error instanceof AuthError) {
        // Bad credentials: drop them, so the next run reads SSM again (a new sign-in may have replaced them).
        credentials = undefined;
        accessToken = undefined;
      }
      logError('run failed', error, { mode });
      // Rethrown so the invocation counts as an error in CloudWatch, with any secret scrubbed from the message.
      throw error instanceof Error && error.message === errorMessage(error) ? error : new Error(errorMessage(error));
    }
  };
}
