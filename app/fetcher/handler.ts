/**
 * The fetcher Lambda's logic: read Spotify, keep the play log, write the music files to S3.
 * One function for both schedules; the event says which (see ADRs 0002 and 0003):
 *
 *   recent  read the playing track and the last 50 plays, add new plays to the log, write music/recent.json
 *   top     read the whole log and write the 12 top lists
 *
 * A recent run comes every minute but doesn't always ask Spotify, which cuts off an app that asks too often:
 * while nothing is playing and nothing is failing it asks every third minute, and after a 429 not until the
 * Retry-After has passed.
 *
 * The log is plays/YYYY-MM.jsonl in its own private bucket (src/lib/music/plays.ts). All I/O comes in
 * through createHandler so tests can fake it. Nothing here may import from Astro or the site.
 */

import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { RECENT_KEY, topKey, type TopFile } from '../src/lib/music/files.ts';
import { countedPlays, groupByMonth, mergePlays, parseMonth, playMonth, topLists, writeMonth, type Play } from '../src/lib/music/plays.ts';
import {
  playsFromRecentlyPlayed,
  recentFile,
  RECENT_LIMIT,
  signInExpiry,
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
    /** The private bucket holding the play log, and until when to wait after a 429. */
    LOG_BUCKET: string;
    CLIENT_ID_PARAM: string;
    CLIENT_SECRET_PARAM: string;
    REFRESH_TOKEN_PARAM: string;
    /** When pnpm spotify:login last signed in, ISO 8601. The refresh token dies 6 months after it. */
    SIGNED_IN_AT_PARAM: string;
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
/** While nothing is playing, and the last check worked, Spotify is asked only in the UTC minutes divisible by this. */
const IDLE_MINUTES = 3;
/** In the log's bucket: {"until": ISO 8601}, when the last 429's Retry-After passes. Not deleted once it has. */
const WAIT_KEY = 'fetcher/wait.json';
/** The longest a 429 keeps us from asking again, whatever its Retry-After. */
const MAX_WAIT_MS = 24 * 60 * 60_000;
/** Each recent run warns from this long before the sign-in expires. */
const EXPIRY_WARNING_MS = 21 * 24 * 60 * 60_000;

interface Credentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /**
   * Set when Spotify rotated the refresh token and writing it back to SSM hasn't happened yet: the token
   * it replaced, which SSM must still hold for the write to go ahead.
   */
  replaces?: string;
  /** The sign-in date stored in SSM when these were loaded (see StoredSignIn). */
  signedInAt: StoredSignIn;
}

/** The sign-in date as read from SSM: `raw` as stored (undefined when absent), `at` null when it isn't a timestamp. */
interface SignIn {
  raw: string | undefined;
  at: Date | null;
}

/** A sign-in date that couldn't be read: not the same as none stored. */
const UNKNOWN = Symbol('sign-in date unknown');

/**
 * A sign-in date as kept beside credentials: the value as stored, undefined when none is stored, UNKNOWN
 * when the read failed. A later good read of an UNKNOWN date is adopted silently only while SSM still
 * holds the same refresh token, so a sign-in during the failed reads isn't missed.
 */
type StoredSignIn = string | undefined | typeof UNKNOWN;

/** What a read of the sign-in date leaves to keep: UNKNOWN when the read failed. */
function storedSignIn(signIn: SignIn | undefined): StoredSignIn {
  return signIn === undefined ? UNKNOWN : signIn.raw;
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

/**
 * Spotify answered 429. `retryAfter` is its Retry-After header, in seconds, and `reason` what its body says
 * went wrong, both as Spotify sent them.
 */
class TooManyRequestsError extends Error {
  override name = 'TooManyRequestsError';
  readonly retryAfter: string | undefined;
  readonly reason: string | undefined;
  constructor(message: string, retryAfter: string | undefined, reason: string | undefined) {
    super(message);
    this.retryAfter = retryAfter;
    this.reason = reason;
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
    optional(t.album, isAlbum) &&
    optional(t.duration_ms, (v) => typeof v === 'number')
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

/** What pnpm spotify:login writes, toISOString's shape, with or without the milliseconds. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/**
 * A stored sign-in date, or null unless it is a full ISO 8601 UTC timestamp naming a real moment: not
 * new Date's lenient forms ("1", "Dec 6"), and not a Feb 30 or 24:00 that it would roll over.
 */
export function parseSignedInAt(value: string): Date | null {
  if (!ISO_TIMESTAMP.test(value)) return null;
  const at = new Date(value);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 19) === value.slice(0, 19) ? at : null;
}

/** Whether SSM answered that the parameter doesn't exist. */
function isParameterNotFound(error: unknown): boolean {
  return error instanceof Error && error.name === 'ParameterNotFound';
}

function monthKey(at: string): string {
  return `${LOG_PREFIX}${playMonth(at)}.jsonl`;
}

/** Whether a stored recent.json has a track playing, which is always its first. */
function showsPlaying(recentJson: Obj | undefined): boolean {
  const first: unknown = Array.isArray(recentJson?.tracks) ? recentJson.tracks[0] : undefined;
  return isObj(first) && first.playing === true;
}

export function createHandler(deps: Deps) {
  const { s3, ssm, env } = deps;
  let credentials: Credentials | undefined;
  let accessToken: AccessToken | undefined;
  /**
   * A refresh token Spotify refused with invalid_grant, and the sign-in date of the credentials it came with.
   * While SSM still holds it and the sign-in date is unchanged, runs fail without asking Spotify again.
   */
  let refused: { token: string; signedInAt: StoredSignIn } | undefined;
  /**
   * Whether the last recent run, leaving out skipped ones, failed. The next run is then due, so a failure that
   * lasts fails every minute, often enough for the errors alarm. In memory: a new instance finds out for itself.
   */
  let lastCheckFailed = false;
  /** Why the sign-in date was last unknown, so the same reason is logged once rather than every run. */
  let signInUnknownReason: string | undefined;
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

  function warn(event: string, fields: Record<string, unknown> = {}): void {
    console.warn(JSON.stringify({ event, ...fields }));
  }

  /** What a log line says of an error: its message, and a 429's Retry-After and reason when it gave them. */
  function errorFields(error: unknown): Record<string, string> {
    const { retryAfter, reason } = error instanceof TooManyRequestsError ? error : {};
    return {
      ...(retryAfter !== undefined && { retryAfter: redact(retryAfter) }),
      ...(reason !== undefined && { reason: redact(reason) }),
      error: errorMessage(error),
    };
  }

  function logError(event: string, error: unknown, fields: Record<string, unknown> = {}): void {
    console.error(JSON.stringify({ event, ...fields, ...errorFields(error) }));
  }

  async function getParameter(name: string): Promise<string> {
    const res = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    const value: unknown = res.Parameter?.Value;
    if (!isString(value) || value === '') throw new Error(`SSM parameter ${name} has no value`);
    return value;
  }

  /**
   * This run's sign-in date, read from SSM every recent run (one cheap GetParameter): the warning uses it,
   * and a change in it is how a warm instance learns of a new sign-in. `raw` is the stored value, undefined
   * when there is none; `at` is null when it's unknown. Undefined when the read itself failed. Never throws:
   * an unknown date is logged (once per reason, again only after a good read) and never fails the run.
   */
  async function readSignedInAt(): Promise<SignIn | undefined> {
    let result: SignIn | undefined;
    let reason: string | undefined;
    try {
      const res = await ssm.send(new GetParameterCommand({ Name: env.SIGNED_IN_AT_PARAM }));
      const value: unknown = res.Parameter?.Value;
      const raw = isString(value) && value !== '' ? value : undefined;
      result = { raw, at: raw === undefined ? null : parseSignedInAt(raw) };
      if (raw === undefined) reason = 'missing';
      else if (result.at === null) reason = 'not an ISO 8601 timestamp';
    } catch (error) {
      if (isParameterNotFound(error)) {
        result = { raw: undefined, at: null };
        reason = 'missing';
      } else {
        reason = errorMessage(error);
      }
    }
    if (reason !== undefined && reason !== signInUnknownReason) warn('sign-in date unknown', { param: env.SIGNED_IN_AT_PARAM, reason });
    signInUnknownReason = reason;
    return result;
  }

  /** Reads the three credentials, cached only once all three loaded, so a failed load is retried next run. */
  async function loadCredentials(signIn: SignIn | undefined): Promise<Credentials> {
    const [clientId, clientSecret, refreshToken] = await Promise.all([
      getParameter(env.CLIENT_ID_PARAM),
      getParameter(env.CLIENT_SECRET_PARAM),
      getParameter(env.REFRESH_TOKEN_PARAM),
    ]);
    remember(clientId, clientSecret, refreshToken, basic(clientId, clientSecret));
    credentials = { clientId, clientSecret, refreshToken, signedInAt: storedSignIn(signIn) };
    return credentials;
  }

  /** Drops the cached credentials and access token, so the next credentialsForRun loads SSM's. */
  function dropCredentials(): void {
    credentials = undefined;
    accessToken = undefined;
  }

  /**
   * Writes a rotated refresh token back to SSM, but only over the token it replaced. SSM has no conditional
   * write, so it is read first. Anything else there means a new sign-in (pnpm spotify:login) replaced the
   * token since this instance loaded it, and the new sign-in wins: nothing is written, and the cached
   * credentials and access token are dropped so SSM's are loaded. Resolves to whether `creds` still stand.
   * A failed write throws, keeping `replaces`, so the next run tries again.
   */
  async function saveRefreshToken(creds: Credentials): Promise<boolean> {
    const stored = await getParameter(env.REFRESH_TOKEN_PARAM);
    if (stored === creds.replaces) {
      await ssm.send(new PutParameterCommand({ Name: env.REFRESH_TOKEN_PARAM, Value: creds.refreshToken, Type: 'SecureString', Overwrite: true }));
      log('refresh token saved');
    } else if (stored !== creds.refreshToken) {
      dropCredentials();
      log('refresh token not saved', { reason: 'SSM holds a newer sign-in' });
      return false;
    }
    creds.replaces = undefined;
    return true;
  }

  /**
   * The credentials this run trades for an access token: the one place that decides which refresh token
   * that is. `signIn` is the sign-in date as this run read it:
   *
   * - After Spotify refused a refresh token, SSM's is read: while it is still the refused one, the run fails
   *   without asking Spotify again (no token request). Any other value is a new sign-in, loaded. So is a
   *   sign-in date other than the refused token's, without reading the token: a new sign-in is always tried.
   *   When the refused token's date was unknown, SSM's token decides, and a good read's date is kept.
   * - A rotated token not yet written back is written now, if SSM still holds the token it replaced; if SSM
   *   holds another, that one is loaded instead (saveRefreshToken).
   * - A sign-in date other than the one the cached credentials were loaded with means a new sign-in, even
   *   while the old token still works: the cache is dropped and SSM's credentials are loaded. A failed read
   *   of the date changes nothing. When the date was unknown at load, the first good read is adopted without
   *   a reload while SSM still holds the cached refresh token; another token there is a new sign-in.
   * - Otherwise the cached credentials, or the three from SSM.
   */
  async function credentialsForRun(signIn: SignIn | undefined): Promise<Credentials> {
    if (refused !== undefined) {
      const resignedIn = signIn !== undefined && refused.signedInAt !== UNKNOWN && signIn.raw !== refused.signedInAt;
      if (!resignedIn && (await getParameter(env.REFRESH_TOKEN_PARAM)) === refused.token) {
        if (signIn !== undefined) refused.signedInAt = signIn.raw;
        throw new AuthError('Spotify refused the refresh token in SSM (invalid_grant), and it is unchanged: sign in again with pnpm spotify:login');
      }
      refused = undefined;
    }
    if (credentials?.replaces !== undefined) await saveRefreshToken(credentials);
    const cached = credentials;
    if (cached && signIn && signIn.raw !== cached.signedInAt) {
      let newSignIn = true;
      if (cached.signedInAt === UNKNOWN) {
        // Loaded under a failed read: SSM's refresh token says whether a sign-in came meanwhile. A failed read
        // of it decides nothing: the date stays unknown and the next run asks again.
        const stored = await getParameter(env.REFRESH_TOKEN_PARAM).catch(() => undefined);
        if (stored === cached.refreshToken) cached.signedInAt = signIn.raw;
        newSignIn = stored !== undefined && stored !== cached.refreshToken;
      }
      if (newSignIn) {
        log('new sign-in', { signedInAt: signIn.raw ?? null });
        dropCredentials();
      }
    }
    return credentials ?? (await loadCredentials(signIn));
  }

  /**
   * In the last weeks before the sign-in's refresh token expires, and after, each recent run logs one warning
   * an alarm can match, whether or not it asks Spotify: a break in the lines would clear the alarm. It uses the
   * date this run read, so it stops on the first run after pnpm spotify:login signs in again. Nothing when the
   * date is unknown.
   */
  function warnIfExpiring(signIn: SignIn | undefined): void {
    if (!signIn?.at) return;
    const expiresAt = signInExpiry(signIn.at);
    if (deps.now().getTime() < expiresAt.getTime() - EXPIRY_WARNING_MS) return;
    warn('sign-in expiring', { signedInAt: signIn.at.toISOString(), expiresAt: expiresAt.toISOString() });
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

  /**
   * A 429's error, carrying its Retry-After into the message and the log line, and the body's reason into the
   * log line. No run asks Spotify again until the Retry-After has passed (saveWait).
   */
  function tooMany(what: string, res: Response, body: unknown): TooManyRequestsError {
    const retryAfter = res.headers.get('retry-after') ?? undefined;
    // The Web API reports errors as {error: {status, message, reason}}, the token endpoint as {error, error_description}.
    const error = isObj(body) ? body.error : undefined;
    const reason = isObj(error) ? error.reason : error;
    const message = `${what} answered HTTP 429${retryAfter !== undefined ? `, retry after ${retryAfter}s` : ''}`;
    return new TooManyRequestsError(message, retryAfter, isString(reason) ? reason : undefined);
  }

  /** Until when Spotify asked us, with a 429, not to ask again, or undefined when that has passed or it hasn't. */
  async function waitingUntil(): Promise<Date | undefined> {
    const until = (await readJson(env.LOG_BUCKET, WAIT_KEY))?.until;
    const at = new Date(isString(until) ? until : NaN);
    // False for an invalid date: a damaged file is no wait.
    return at.getTime() > deps.now().getTime() ? at : undefined;
  }

  /**
   * Saves until when to wait: the longest Retry-After of the run's 429s among `errors`. In S3 rather than in
   * memory, so it outlives the instance. Without a Retry-After in seconds there is none to save, and the next
   * run asks again. Never throws, so the run fails with the 429 itself.
   */
  async function saveWait(errors: unknown[]): Promise<void> {
    const seconds = errors.flatMap((e) => (e instanceof TooManyRequestsError && /^\d+$/.test(e.retryAfter ?? '') ? [Number(e.retryAfter)] : []));
    if (seconds.length === 0) return;
    const until = new Date(deps.now().getTime() + Math.min(Math.max(...seconds) * 1000, MAX_WAIT_MS)).toISOString();
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: env.LOG_BUCKET,
          Key: WAIT_KEY,
          Body: JSON.stringify({ until }),
          ContentType: 'application/json; charset=utf-8',
        }),
      );
      log('wait saved', { until });
    } catch (error) {
      logError('wait not saved', error, { until });
    }
  }

  /**
   * Trades the refresh token for an access token, or reuses the one held until shortly before it expires.
   * `retry` is false on the one second try after a new sign-in won the write-back of a rotated token.
   */
  async function getAccessToken(signIn: SignIn | undefined, retry = true): Promise<string> {
    const creds = await credentialsForRun(signIn);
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
    if (res.status === 429) {
      const error = tooMany(what, res, body);
      await saveWait([error]);
      throw error;
    }
    if (!res.ok) {
      // The token endpoint reports errors as {error, error_description}.
      const code = isObj(body) && isString(body.error) ? body.error : undefined;
      const description = isObj(body) && isString(body.error_description) ? `: ${body.error_description}` : '';
      const message = `${what} failed: HTTP ${res.status}${code ? ` ${code}${description}` : ''}`;
      // Spotify says not to retry an invalid_grant (an expired or revoked token), but to sign in again.
      if (code === 'invalid_grant') refused = { token: creds.refreshToken, signedInAt: creds.signedInAt };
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
      creds.replaces = creds.refreshToken;
      creds.refreshToken = body.refresh_token;
      if (!(await saveRefreshToken(creds))) {
        // A new sign-in replaced the traded-in token meanwhile: start again with its credentials.
        if (!retry) throw new Error('the refresh token in SSM changed twice during one run');
        return getAccessToken(await readSignedInAt(), false);
      }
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
    if (res.status === 429) throw tooMany(what, res, body);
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

  /** A stored JSON object, or undefined when there is none, or what's there isn't one. Any other failure throws. */
  async function readJson(bucket: string, key: string): Promise<Obj | undefined> {
    let text: string;
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      text = await res.Body.transformToString();
    } catch (error) {
      if (isNoSuchKey(error)) return undefined;
      throw error;
    }
    try {
      const value: unknown = JSON.parse(text);
      return isObj(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  function withoutFetchedAt(file: object): string {
    const { fetchedAt: _fetchedAt, ...rest } = file as Obj;
    return JSON.stringify(rest);
  }

  /** Writes `file` unless `stored`, what the site has at `key`, already matches it, ignoring fetchedAt. */
  async function publish(key: string, file: { fetchedAt: string }, stored: Obj | undefined, cacheControl: string): Promise<void> {
    if (stored && withoutFetchedAt(stored) === withoutFetchedAt(file)) {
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
   * (another writer changing the month meanwhile, such as a second warm instance running a recent run at
   * the same time) fails the run, and the next run merges again.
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

  /**
   * One recent run. Each reads the sign-in date, for the warning, and whether it has to wait out a 429: while it
   * does, it fails, so the errors alarm says the music is stale. Otherwise it asks Spotify when that's due: every
   * minute while the last check failed or saw a track playing, and every IDLE_MINUTES by the clock otherwise.
   */
  async function recent(): Promise<void> {
    const signIn = await readSignedInAt();
    warnIfExpiring(signIn);

    const until = await waitingUntil();
    if (until) throw new Error(`waiting until ${until.toISOString()} to ask Spotify again: it answered HTTP 429`);

    const stored = await readJson(env.BUCKET, RECENT_KEY);
    const due = lastCheckFailed || showsPlaying(stored) || deps.now().getUTCMinutes() % IDLE_MINUTES === 0;
    if (!due) {
      log('skipped', { reason: `nothing playing, so Spotify is asked every ${IDLE_MINUTES} minutes` });
      return;
    }

    const token = await getAccessToken(signIn);
    const current = spotify(token, '/me/player/currently-playing');
    const played = spotify(token, `/me/player/recently-played?limit=${RECENT_FETCH_LIMIT}`);
    current.catch(() => {}); // update awaits it late or, when it fails early, not at all; this keeps it from being unhandled.
    try {
      await update(current, played, stored);
    } catch (error) {
      await afterFailure(current, played);
      throw error;
    }
    lastCheckFailed = false;
  }

  /**
   * After a failed run: when either endpoint answered 429, logs what both answered, to learn whether they share
   * a quota, which Spotify doesn't say, and saves the wait. Recently-played's failure hides currently-playing's
   * otherwise, as it's awaited first.
   */
  async function afterFailure(current: Promise<unknown>, played: Promise<unknown>): Promise<void> {
    const [currentResult, playedResult] = await Promise.allSettled([current, played]);
    const errors = [currentResult, playedResult].flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
    if (!errors.some((e) => e instanceof TooManyRequestsError)) return;
    const answer = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' ? errorFields(r.reason) : 'ok');
    warn('too many requests', { currentlyPlaying: answer(currentResult), recentlyPlayed: answer(playedResult) });
    await saveWait(errors);
  }

  /** Adds the plays Spotify gave to the log and writes recent.json, which `stored` is as it was. */
  async function update(current: Promise<unknown>, played: Promise<unknown>, stored: Obj | undefined): Promise<void> {
    // Both calls have started, but the log waits only on recently-played: when currently-playing
    // fails, the plays are still logged, and only recent.json waits for a later run.
    const page = await played;
    validateRecentlyPlayed(page);
    const fetched = playsFromRecentlyPlayed(page);

    // Merge the fetched plays into their months, reading every month before writing any, so a failed read
    // writes nothing. mergePlays dedupes by `at`: a play two runs both see is logged once, and one Spotify
    // reports late, with an earlier played_at, is still added. The log keeps every play, whether or not it counts.
    const months = new Map<string, Play[]>();
    const changed: { key: string; added: number; lengths: number; etag: string | undefined }[] = [];
    for (const [key, plays] of groupByMonth(fetched)) {
      const stored = await readMonth(key);
      const merged = mergePlays(stored.plays, plays);
      months.set(key, merged.plays);
      const { added, lengths } = merged;
      if (added > 0 || lengths > 0) changed.push({ key, added, lengths, etag: stored.etag });
    }
    for (const { key, added, lengths, etag } of changed) {
      await writeMonthFile(key, months.get(key)!, etag);
      log('logged', { key, added, lengths });
    }

    // Nothing playing is a 204, or a success with no body.
    const playing = await current;
    if (playing !== null) validateCurrentlyPlaying(playing);

    // The newest plays that count: this month's, then those of each month before it in the log, newest first,
    // until there are enough or the log runs out. The earliest play loaded may not count after all, as the play
    // before it isn't loaded, so while it would be shown there aren't enough. Most runs read only this month; the
    // log is listed only when it holds too few, so a quiet month or one with no plays at all is passed over.
    const now = deps.now();
    const month = async (key: string) => months.get(key) ?? (await readMonth(key)).plays;
    const thisMonth = monthKey(now.toISOString());
    let loaded = await month(thisMonth);
    let counted = countedPlays(loaded);
    const enough = () => counted.length >= RECENT_LIMIT && counted.at(-RECENT_LIMIT) !== loaded[0];
    if (!enough()) {
      const earlier = (await listMonths()).filter((key) => key < thisMonth).reverse();
      for (const key of earlier) {
        if (enough()) break;
        loaded = [...(await month(key)), ...loaded];
        counted = countedPlays(loaded);
      }
    }

    await publish(RECENT_KEY, recentFile(playing, counted.slice(-RECENT_LIMIT), now), stored, RECENT_CACHE);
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
          await publish(key, file, await readJson(env.BUCKET, key), TOP_CACHE);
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
      if (mode === 'recent') await recent();
      else await top();
    } catch (error) {
      if (mode === 'recent') lastCheckFailed = true;
      if (error instanceof AuthError) {
        // Bad credentials: drop them, so the next run reads SSM again (a new sign-in may have replaced them).
        // After an invalid_grant, credentialsForRun first checks whether SSM still holds the refused token.
        dropCredentials();
      }
      // A top run has its own event, so an alarm can match its failures alone (infra/alarms.tf): they come
      // every 6 hours, too seldom for the errors alarm, which recent runs' failures trip.
      logError(mode === 'top' ? 'top run failed' : 'run failed', error, { mode });
      // Rethrown so the invocation counts as an error in CloudWatch, with any secret scrubbed from the message.
      throw error instanceof Error && error.message === errorMessage(error) ? error : new Error(errorMessage(error));
    }
  };
}
