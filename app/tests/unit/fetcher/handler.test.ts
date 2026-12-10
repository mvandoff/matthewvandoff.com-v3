import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHandler, parseSignedInAt } from '../../../fetcher/handler.ts';
import { RECENT_KEY } from '../../../src/lib/music/files.ts';
import { parseMonth, writeMonth, type Play } from '../../../src/lib/music/plays.ts';
import { signInExpiry } from '../../../src/lib/music/spotify.ts';
import pausedJson from '../fixtures/spotify/currently-playing-paused.json';
import playingJson from '../fixtures/spotify/currently-playing-track.json';
import recentJson from '../fixtures/spotify/recently-played.json';

const CLIENT_ID = 'client-id-5f2a9c0e7b1d4a3f';
const CLIENT_SECRET = 'client-secret-8e1b7c6d5a4f3e2d';
const REFRESH_TOKEN = 'refresh-token-AQBz9yX8wV7uT6sR';
const ACCESS_TOKEN = 'access-token-BQDa1b2c3d4e5f6g7h';
/** Months before NOW's expiry window: no warning. */
const SIGNED_IN_AT = '2026-11-20T10:00:00.000Z';
/** The token endpoint's HTTP Basic credentials, as secret as the client secret. */
const BASIC = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
const SECRETS = [CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN, ACCESS_TOKEN, BASIC];
const ALL = SECRETS.join(' ');

const env = {
  BUCKET: 'site-bucket',
  LOG_BUCKET: 'log-bucket',
  CLIENT_ID_PARAM: '/mvd/spotify/client-id',
  CLIENT_SECRET_PARAM: '/mvd/spotify/client-secret',
  REFRESH_TOKEN_PARAM: '/mvd/spotify/refresh-token',
  SIGNED_IN_AT_PARAM: '/mvd/spotify/signed-in-at',
};

const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const CURRENT_PATH = '/v1/me/player/currently-playing';
const RECENT_PATH = '/v1/me/player/recently-played';

/** The fixture page: 8 plays, 4 either side of the 2026-12-01 UTC month boundary, Spoonman newest. */
type Item = (typeof recentJson.items)[number];
const page = (items: Item[] = recentJson.items) => ({ ...recentJson, items });

/** A recently-played item for a made-up track. */
function item(at: string, title: string, artist = 'Audioslave'): Item {
  const base = recentJson.items[0]!;
  return {
    ...base,
    played_at: at,
    track: { ...base.track, name: title, uri: `spotify:track:${title.replace(/\W/g, '')}`, artists: [{ ...base.track.artists[0]!, name: artist }] },
  };
}

/** An S3 client double: objects by bucket and key, every command recorded, and failures that can be switched on. */
function fakeS3(objects: Record<string, string> = {}) {
  const fake = {
    /** By `${bucket}/${key}`. */
    objects,
    gets: [] as string[],
    puts: [] as PutObjectCommand['input'][],
    lists: 0,
    /** Keys listed per page, to test pagination. */
    pageSize: 1000,
    /** ETags by path, a new one for every write. */
    etags: {} as Record<string, string>,
    writes: 0,
    getError: undefined as ((path: string) => Error | undefined) | undefined,
    putError: undefined as ((path: string) => Error | undefined) | undefined,
    /** Called before each put, e.g. to have another writer change the object first. */
    beforePut: undefined as ((path: string) => void) | undefined,
    /** Writes an object as another writer would, with a new ETag. */
    store(path: string, body: string): void {
      fake.objects[path] = body;
      fake.etags[path] = `"etag-${++fake.writes}"`;
    },
    async send(command: unknown): Promise<unknown> {
      if (command instanceof GetObjectCommand) {
        const path = `${command.input.Bucket}/${command.input.Key}`;
        fake.gets.push(path);
        const error = fake.getError?.(path);
        if (error) throw error;
        if (!(path in fake.objects)) throw Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
        fake.etags[path] ??= `"etag-${++fake.writes}"`;
        return { Body: { transformToString: async () => fake.objects[path] }, ETag: fake.etags[path] };
      }
      if (command instanceof PutObjectCommand) {
        const path = `${command.input.Bucket}/${command.input.Key}`;
        fake.beforePut?.(path);
        const error = fake.putError?.(path);
        if (error) throw error;
        const { IfMatch, IfNoneMatch } = command.input;
        const exists = path in fake.objects;
        if ((IfNoneMatch === '*' && exists) || (IfMatch !== undefined && (!exists || fake.etags[path] !== IfMatch))) {
          throw Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
            name: 'PreconditionFailed',
            $metadata: { httpStatusCode: 412 },
          });
        }
        fake.puts.push(command.input);
        fake.store(path, String(command.input.Body));
        return { ETag: fake.etags[path] };
      }
      if (command instanceof ListObjectsV2Command) {
        fake.lists++;
        const { Bucket, Prefix = '', ContinuationToken } = command.input;
        const keys = Object.keys(fake.objects)
          .filter((path) => path.startsWith(`${Bucket}/${Prefix}`))
          .map((path) => path.slice(Bucket!.length + 1))
          .sort();
        const start = ContinuationToken ? Number(ContinuationToken) : 0;
        const end = start + fake.pageSize;
        return {
          Contents: keys.slice(start, end).map((Key) => ({ Key })),
          IsTruncated: end < keys.length,
          NextContinuationToken: end < keys.length ? String(end) : undefined,
        };
      }
      throw new Error('unexpected S3 command');
    },
  };
  return fake;
}

/** An SSM client double holding the four parameters, recording every call. A missing one is ParameterNotFound, as in SSM. */
function fakeSsm() {
  const fake = {
    params: {
      [env.CLIENT_ID_PARAM]: CLIENT_ID,
      [env.CLIENT_SECRET_PARAM]: CLIENT_SECRET,
      [env.REFRESH_TOKEN_PARAM]: REFRESH_TOKEN,
      [env.SIGNED_IN_AT_PARAM]: SIGNED_IN_AT,
    } as Record<string, string>,
    gets: [] as GetParameterCommand['input'][],
    puts: [] as PutParameterCommand['input'][],
    getError: undefined as Error | undefined,
    /** A failure for one parameter only. */
    getErrorFor: undefined as ((name: string) => Error | undefined) | undefined,
    putError: undefined as Error | undefined,
    async send(command: unknown): Promise<unknown> {
      if (command instanceof GetParameterCommand) {
        fake.gets.push(command.input);
        if (fake.getError) throw fake.getError;
        const error = fake.getErrorFor?.(command.input.Name!);
        if (error) throw error;
        if (!(command.input.Name! in fake.params)) throw Object.assign(new Error('ParameterNotFound'), { name: 'ParameterNotFound' });
        return { Parameter: { Value: fake.params[command.input.Name!] } };
      }
      if (command instanceof PutParameterCommand) {
        if (fake.putError) throw fake.putError;
        fake.puts.push(command.input);
        fake.params[command.input.Name!] = command.input.Value!;
        return {};
      }
      throw new Error('unexpected SSM command');
    },
  };
  return fake;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

const noContent = () => new Response(null, { status: 204 });

type Answer = (init: RequestInit | undefined, url: URL) => Response | Promise<Response>;

interface Answers {
  token?: Answer;
  current?: Answer;
  recent?: Answer;
}

const tokenOk = (extra: Record<string, unknown> = {}): Answer => () =>
  jsonResponse({ access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3600, scope: 'user-read-recently-played', ...extra });

/** A Spotify fetch double, answering by endpoint. Answers are functions so every call gets a fresh body. */
function spotifyFetch(answers: Answers = {}) {
  const { token = tokenOk(), current = noContent, recent = () => jsonResponse(page()) } = answers;
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === TOKEN_URL) return token(init, url);
    if (url.pathname === CURRENT_PATH) return current(init, url);
    if (url.pathname === RECENT_PATH) return recent(init, url);
    throw new Error(`unexpected URL ${url.href}`);
  });
}

type FakeFetch = ReturnType<typeof spotifyFetch>;

function calls(fetch: FakeFetch, match: (url: URL) => boolean) {
  return fetch.mock.calls.filter(([input]) => match(new URL(String(input))));
}
const tokenCalls = (fetch: FakeFetch) => calls(fetch, (url) => url.href === TOKEN_URL);
/** SSM reads of the three credentials, leaving out the sign-in date every recent run reads. */
const credentialGets = (ssm: ReturnType<typeof fakeSsm>) => ssm.gets.filter((g) => g.Name !== env.SIGNED_IN_AT_PARAM);
/** The refresh token each token call sent, in order. */
const sentRefreshTokens = (fetch: FakeFetch) => tokenCalls(fetch).map(([, init]) => new URLSearchParams(String(init?.body)).get('refresh_token'));

/** In a minute divisible by 3, when a run asks Spotify whether or not a track is playing. */
const NOW = new Date('2026-12-01T00:18:30Z');

function setup(
  fetch: FakeFetch = spotifyFetch(),
  options: { s3?: ReturnType<typeof fakeS3>; ssm?: ReturnType<typeof fakeSsm>; now?: () => Date } = {},
) {
  const s3 = options.s3 ?? fakeS3();
  const ssm = options.ssm ?? fakeSsm();
  const handler = createHandler({ s3, ssm, fetch, now: options.now ?? (() => NOW), env });
  return { handler, s3, ssm, fetch };
}

const logPath = (month: string) => `${env.LOG_BUCKET}/plays/${month}.jsonl`;
const sitePath = (key: string) => `${env.BUCKET}/${key}`;
const logPuts = (s3: ReturnType<typeof fakeS3>) => s3.puts.filter((p) => p.Bucket === env.LOG_BUCKET && p.Key!.startsWith('plays/'));
/** Until when to wait after a 429, beside the play log. */
const WAIT_PATH = `${env.LOG_BUCKET}/fetcher/wait.json`;
const sitePuts = (s3: ReturnType<typeof fakeS3>) => s3.puts.filter((p) => p.Bucket === env.BUCKET);
const month = (s3: ReturnType<typeof fakeS3>, m: string) => parseMonth(s3.objects[logPath(m)] ?? '');
const recentStored = (s3: ReturnType<typeof fakeS3>) => JSON.parse(s3.objects[sitePath(RECENT_KEY)]!);

/** Everything the handler logged, as one string. */
function logged(spies: ReturnType<typeof vi.spyOn>[]): string {
  return spies.map((spy) => JSON.stringify(spy.mock.calls)).join('\n');
}

/** The structured log lines with this event, parsed. */
function events(spies: ReturnType<typeof vi.spyOn>[], event: string): Record<string, unknown>[] {
  return spies
    .flatMap((spy) => spy.mock.calls.map(([line]: unknown[]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : undefined)))
    .filter((e) => e?.event === event);
}

function silenceLogs() {
  return (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
}

/** SSM throttling a read. */
const rateExceeded = () => Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
/** What the fetcher's SSM client throws when SSM doesn't answer in time (ssm-client.ts). */
const timedOut = () =>
  Object.assign(new Error('@smithy/node-http-handler - [ERROR] a request has exceeded the configured 3000 ms requestTimeout.'), {
    name: 'TimeoutError',
    code: 'ETIMEDOUT',
  });

/** n plays of made-up tracks, a minute apart, ending at `last`. */
function playsEndingAt(last: string, n: number): Play[] {
  const end = Date.parse(last);
  return Array.from({ length: n }, (_, i) => ({
    at: new Date(end - (n - 1 - i) * 60_000).toISOString(),
    title: `Old ${i}`,
    artist: 'Chris Cornell',
  }));
}

afterEach(() => vi.restoreAllMocks());

describe('recent mode', () => {
  it('logs the plays in their months and writes music/recent.json with the playing track first', async () => {
    silenceLogs();
    const { handler, s3, fetch } = setup(spotifyFetch({ current: () => jsonResponse(playingJson) }));

    await handler({ mode: 'recent' });

    // The last 50, with no `after`: a play Spotify reports late is still in the window.
    const [recentCall] = calls(fetch, (url) => url.pathname === RECENT_PATH);
    const recentUrl = new URL(String(recentCall![0]));
    expect(recentUrl.searchParams.get('limit')).toBe('50');
    expect(recentUrl.searchParams.has('after')).toBe(false);
    expect(new Headers(recentCall![1]!.headers).get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);

    expect(month(s3, '2026-11').map((p) => p.at)).toEqual([
      '2026-11-30T23:41:02.091Z',
      '2026-11-30T23:45:18.660Z',
      '2026-11-30T23:52:41.250Z',
      '2026-11-30T23:56:30.000Z',
    ]);
    expect(month(s3, '2026-12')).toHaveLength(4);
    expect(month(s3, '2026-12').at(-1)).toMatchObject({ title: 'Spoonman', artist: 'Soundgarden', uri: 'spotify:track:YAbhGgklP7nBgCzz33Mskf' });
    for (const put of logPuts(s3)) expect(put.ContentType).toBe('application/x-ndjson; charset=utf-8');

    const [put] = sitePuts(s3);
    expect(put).toMatchObject({ Key: RECENT_KEY, ContentType: 'application/json; charset=utf-8', CacheControl: 'public, max-age=30' });
    const file = JSON.parse(String(put!.Body));
    expect(file.fetchedAt).toBe('2026-12-01T00:18:30.000Z');
    expect(file.tracks[0]).toMatchObject({ track: { title: 'Spoonman', artist: 'Soundgarden' }, playing: true, at: null });
    // Spoonman is also the newest play, so it isn't repeated: 1 playing + 7 plays.
    expect(file.tracks).toHaveLength(8);
    expect(file.tracks[1]).toMatchObject({ track: { title: 'Set It Off' }, playing: false, at: '2026-12-01T00:10:01.877Z' });
  });

  it('appends a new play once when two runs see it, and rewrites only the month that gained it', async () => {
    silenceLogs();
    const s3 = fakeS3();
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });
    expect(logPuts(s3)).toHaveLength(2);

    const newPlay = item('2026-12-01T00:18:00.000Z', 'Like a Stone');
    const withNew = () => jsonResponse(page([newPlay, ...recentJson.items]));
    s3.puts.length = 0;
    await setup(spotifyFetch({ recent: withNew }), { s3 }).handler({ mode: 'recent' });
    expect(logPuts(s3).map((p) => p.Key)).toEqual(['plays/2026-12.jsonl']);

    s3.puts.length = 0;
    await setup(spotifyFetch({ recent: withNew }), { s3 }).handler({ mode: 'recent' });
    expect(logPuts(s3)).toEqual([]);

    const december = month(s3, '2026-12');
    expect(december.filter((p) => p.title === 'Like a Stone')).toHaveLength(1);
    expect(december).toHaveLength(5);
    expect(month(s3, '2026-11')).toHaveLength(4);
  });

  it('keeps a play Spotify reports late, with a played_at older than the newest logged play', async () => {
    silenceLogs();
    const s3 = fakeS3();
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });

    // A phone syncs offline listening: the play lands mid-page, older than plays already logged.
    const late = item('2026-12-01T00:02:00.000Z', 'Cochise');
    const [a, b, c, ...rest] = recentJson.items;
    await setup(spotifyFetch({ recent: () => jsonResponse(page([a!, b!, c!, late, ...rest])) }), { s3 }).handler({ mode: 'recent' });

    expect(month(s3, '2026-12').map((p) => p.title)).toContain('Cochise');
    expect(month(s3, '2026-12')).toHaveLength(5);
  });

  it('reads only the months the fetched plays fall in, plus what recent.json needs', async () => {
    silenceLogs();
    // November already holds enough for recent.json, so October isn't read.
    const s3 = fakeS3({
      [logPath('2026-10')]: writeMonth(playsEndingAt('2026-10-31T12:00:00.000Z', 3)),
      [logPath('2026-11')]: writeMonth(playsEndingAt('2026-11-30T20:00:00.000Z', 30)),
    });
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });

    const logGets = s3.gets.filter((path) => path.startsWith(`${env.LOG_BUCKET}/plays/`));
    expect(new Set(logGets)).toEqual(new Set([logPath('2026-11'), logPath('2026-12')]));
  });

  it('builds recent.json from the newest plays in the log, reading the month before when this one has too few', async () => {
    silenceLogs();
    // On 3 December: December holds 2 logged plays, November 30; Spotify's page has one new play.
    const s3 = fakeS3({
      [logPath('2026-11')]: writeMonth(playsEndingAt('2026-11-30T20:00:00.000Z', 30)),
      [logPath('2026-12')]: writeMonth(playsEndingAt('2026-12-02T10:00:00.000Z', 2)),
    });
    const fresh = item('2026-12-03T09:00:00.000Z', 'Show Me How to Live');
    await setup(spotifyFetch({ recent: () => jsonResponse(page([fresh])) }), { s3, now: () => new Date('2026-12-03T09:06:00Z') }).handler({
      mode: 'recent',
    });

    const file = recentStored(s3);
    expect(file.tracks).toHaveLength(25);
    expect(file.tracks[0]).toMatchObject({ track: { title: 'Show Me How to Live' }, at: '2026-12-03T09:00:00.000Z' });
    expect(file.tracks[1]).toMatchObject({ track: { title: 'Old 1' }, at: '2026-12-02T10:00:00.000Z' });
    expect(file.tracks[3]).toMatchObject({ track: { title: 'Old 29' }, at: '2026-11-30T20:00:00.000Z' });
  });

  it('reads only this month, and does not list the log, when this month already holds 25 plays', async () => {
    silenceLogs();
    const s3 = fakeS3({
      [logPath('2026-11')]: writeMonth(playsEndingAt('2026-11-30T20:00:00.000Z', 30)),
      [logPath('2026-12')]: writeMonth(playsEndingAt('2026-12-05T10:00:00.000Z', 30)),
    });
    await setup(spotifyFetch({ recent: () => jsonResponse(page([])) }), { s3, now: () => new Date('2026-12-06T00:00:00Z') }).handler({
      mode: 'recent',
    });

    expect(s3.gets.filter((path) => path.startsWith(`${env.LOG_BUCKET}/plays/`))).toEqual([logPath('2026-12')]);
    expect(s3.lists).toBe(0);
    expect(recentStored(s3).tracks).toHaveLength(25);
  });

  it('walks back past a quiet month and one with no plays, reading no more months than it needs', async () => {
    silenceLogs();
    // On 3 December: December holds 2 plays, November 3, October none at all, September 30, August 10.
    const s3 = fakeS3({
      [logPath('2026-08')]: writeMonth(playsEndingAt('2026-08-31T12:00:00.000Z', 10)),
      [logPath('2026-09')]: writeMonth(playsEndingAt('2026-09-30T12:00:00.000Z', 30)),
      [logPath('2026-11')]: writeMonth(playsEndingAt('2026-11-20T12:00:00.000Z', 3)),
      [logPath('2026-12')]: writeMonth(playsEndingAt('2026-12-02T10:00:00.000Z', 2)),
    });
    const fresh = item('2026-12-03T09:00:00.000Z', 'Show Me How to Live');
    await setup(spotifyFetch({ recent: () => jsonResponse(page([fresh])) }), { s3, now: () => new Date('2026-12-03T09:06:00Z') }).handler({
      mode: 'recent',
    });

    const file = recentStored(s3);
    expect(file.tracks).toHaveLength(25);
    expect(file.tracks.map((t: { at: string }) => t.at.slice(0, 7))).toEqual([
      ...Array<string>(3).fill('2026-12'),
      ...Array<string>(3).fill('2026-11'),
      ...Array<string>(19).fill('2026-09'),
    ]);
    expect(file.tracks[0]).toMatchObject({ track: { title: 'Show Me How to Live' }, at: '2026-12-03T09:00:00.000Z' });
    expect(file.tracks[6]).toMatchObject({ track: { title: 'Old 29' }, at: '2026-09-30T12:00:00.000Z' });
    expect(file.tracks[24]).toMatchObject({ track: { title: 'Old 11' } });
    expect(s3.gets).not.toContain(logPath('2026-08'));
    expect(s3.gets).not.toContain(logPath('2026-10'));
    expect(s3.lists).toBe(1);
  });

  it('lists every play when the whole log holds fewer than 25', async () => {
    silenceLogs();
    const s3 = fakeS3({
      [logPath('2026-09')]: writeMonth(playsEndingAt('2026-09-30T12:00:00.000Z', 4)),
      [logPath('2026-11')]: writeMonth(playsEndingAt('2026-11-20T12:00:00.000Z', 3)),
    });
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });

    // The fixture's 8 plays (4 in November, 4 in December), and the 7 logged before them.
    const file = recentStored(s3);
    expect(file.tracks).toHaveLength(15);
    const at = file.tracks.map((t: { at: string }) => t.at);
    expect(at).toEqual([...at].sort().reverse());
    expect(file.tracks.at(-1)).toMatchObject({ track: { title: 'Old 0' }, at: '2026-09-30T11:57:00.000Z' });
  });

  it('reads the month before January as December of the year before', async () => {
    silenceLogs();
    const s3 = fakeS3({ [logPath('2026-12')]: writeMonth(playsEndingAt('2026-12-31T23:00:00.000Z', 3)) });
    await setup(spotifyFetch({ recent: () => jsonResponse(page([])) }), { s3, now: () => new Date('2027-01-01T00:06:00Z') }).handler({
      mode: 'recent',
    });
    expect(s3.gets.filter((path) => path.startsWith(`${env.LOG_BUCKET}/plays/`))).toEqual([logPath('2027-01'), logPath('2026-12')]);
    expect(recentStored(s3).tracks).toHaveLength(3);
  });

  it('lists only plays when the track is paused', async () => {
    silenceLogs();
    const { handler, s3 } = setup(spotifyFetch({ current: () => jsonResponse(pausedJson) }));
    await handler({ mode: 'recent' });
    const file = recentStored(s3);
    expect(file.tracks.some((t: { playing: boolean }) => t.playing)).toBe(false);
    expect(file.tracks).toHaveLength(8);
  });

  it('writes an empty track list for an account with no plays and nothing playing', async () => {
    silenceLogs();
    const { handler, s3 } = setup(spotifyFetch({ recent: () => jsonResponse(page([])) }));
    await handler({ mode: 'recent' });
    expect(logPuts(s3)).toEqual([]);
    expect(recentStored(s3)).toEqual({ fetchedAt: '2026-12-01T00:18:30.000Z', tracks: [] });
  });

  it('writes nothing on a run with nothing new and nothing playing', async () => {
    silenceLogs();
    const s3 = fakeS3();
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });
    expect(s3.puts).toHaveLength(3);

    s3.puts.length = 0;
    await setup(spotifyFetch(), { s3, now: () => new Date('2026-12-01T00:21:30Z') }).handler({ mode: 'recent' });
    expect(s3.puts).toEqual([]);
  });
});

describe('how often Spotify is asked', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 4, minute, 2, 345));
  const storedRecent = (tracks: unknown) => ({ [sitePath(RECENT_KEY)]: JSON.stringify({ fetchedAt: '2026-12-01T03:59:00.000Z', tracks }) });
  const track = { title: 'Spoonman', artist: 'Soundgarden' };
  const heard = { track, playing: false, at: '2026-12-01T03:50:00.000Z' };

  it.each([
    ['holds no track playing', storedRecent([heard, heard])],
    ['holds no tracks', storedRecent([])],
    ['is missing', {}],
    ['is not JSON', { [sitePath(RECENT_KEY)]: '<html>' }],
    ['is not a tracks file', { [sitePath(RECENT_KEY)]: 'null' }],
  ] as [string, Record<string, string>][])('every third minute when recent.json %s: the other runs succeed, asking and writing nothing', async (_name, objects) => {
    const spies = silenceLogs();
    for (let minute = 0; minute < 60; minute++) {
      spies.forEach((spy) => spy.mockClear());
      const { handler, fetch, s3, ssm } = setup(spotifyFetch(), { s3: fakeS3({ ...objects }), now: () => at(minute) });
      await handler({ mode: 'recent' });

      if (minute % 3 === 0) {
        expect(fetch, `minute ${minute}`).toHaveBeenCalledTimes(3);
        expect(events(spies, 'skipped')).toEqual([]);
      } else {
        expect(fetch, `minute ${minute}`).not.toHaveBeenCalled();
        expect(s3.puts).toEqual([]);
        // The sign-in date, for its warning, but no credentials.
        expect(ssm.gets).toEqual([{ Name: env.SIGNED_IN_AT_PARAM }]);
        expect(events(spies, 'skipped')).toEqual([{ event: 'skipped', reason: 'nothing playing, so Spotify is asked every 3 minutes' }]);
      }
    }
  });

  it('every minute while the last check saw a track playing, and every third again once it has stopped', async () => {
    silenceLogs();
    let now = at(0);
    let playing = true;
    const fetch = spotifyFetch({ current: () => (playing ? jsonResponse(playingJson) : noContent()) });
    const { handler } = setup(fetch, { now: () => now });
    const checks = () => calls(fetch, (url) => url.pathname === RECENT_PATH).length;

    for (let minute = 0; minute <= 4; minute++) {
      now = at(minute);
      await handler({ mode: 'recent' });
      expect(checks()).toBe(minute + 1);
    }

    playing = false;
    const asked: number[] = [];
    for (let minute = 5; minute <= 12; minute++) {
      now = at(minute);
      const before = checks();
      await handler({ mode: 'recent' });
      if (checks() > before) asked.push(minute);
    }
    // Minute 5 is the check that sees it stopped.
    expect(asked).toEqual([5, 6, 9, 12]);
  });

  it('every minute while the checks fail, though nothing is playing, until one works', async () => {
    const spies = silenceLogs();
    let now = at(1);
    let failing = true;
    const fetch = spotifyFetch({ recent: () => (failing ? jsonResponse({}, 500) : jsonResponse(page())) });
    const { handler } = setup(fetch, { now: () => now });
    const checks = () => calls(fetch, (url) => url.pathname === RECENT_PATH).length;

    // A skipped run first: it doesn't count as a failure, so the one after it is skipped too.
    for (const minute of [1, 2]) {
      now = at(minute);
      await handler({ mode: 'recent' });
    }
    expect(checks()).toBe(0);

    for (let minute = 3; minute <= 14; minute++) {
      now = at(minute);
      await expect(handler({ mode: 'recent' }), `minute ${minute}`).rejects.toThrow(/recently-played failed: HTTP 500/);
    }
    expect(checks()).toBe(12);

    failing = false;
    now = at(16);
    await handler({ mode: 'recent' });
    expect(checks()).toBe(13);
    now = at(17);
    await handler({ mode: 'recent' });
    expect(checks()).toBe(13);
    expect(events(spies, 'skipped')).toHaveLength(3);
  });

  it('a failing top run makes no check due', async () => {
    silenceLogs();
    const s3 = fakeS3({ [logPath('2026-11')]: 'damaged' });
    const { handler, fetch } = setup(spotifyFetch(), { s3, now: () => at(1) });
    await expect(handler({ mode: 'top' })).rejects.toThrow(/Play log line 1/);
    await handler({ mode: 'recent' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('only the first track playing counts', async () => {
    silenceLogs();
    const { handler, fetch } = setup(spotifyFetch(), { s3: fakeS3(storedRecent([heard, { track, playing: true, at: null }])), now: () => at(1) });
    await handler({ mode: 'recent' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('after a 429', () => {
  const RETRY_AFTER = 38_300;
  /** When a run at NOW that Spotify answered 429 waits until. */
  const UNTIL = '2026-12-01T10:56:50.000Z';
  const tooMany = (retryAfter: string | undefined = String(RETRY_AFTER), reason = 'QUOTA_EXCEEDED'): Answer => () =>
    jsonResponse({ error: { status: 429, message: 'API rate limit exceeded', reason } }, 429, retryAfter === undefined ? {} : { 'Retry-After': retryAfter });
  const waiting = (until = UNTIL) => new RegExp(`waiting until ${until.replaceAll('.', '\\.')}`);
  const waitPuts = (s3: ReturnType<typeof fakeS3>) => s3.puts.filter((p) => p.Key === 'fetcher/wait.json');
  const waitStored = (s3: ReturnType<typeof fakeS3>) => JSON.parse(s3.objects[WAIT_PATH]!);

  it('no run asks Spotify anything until its Retry-After has passed: they fail, on any instance and in any minute', async () => {
    const spies = silenceLogs();
    const s3 = fakeS3();
    let now = NOW;
    let limited = true;
    const fetch = spotifyFetch({ recent: (init, url) => (limited ? tooMany()(init, url) : jsonResponse(page())) });
    const { handler } = setup(fetch, { s3, now: () => now });
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/recently-played answered HTTP 429/);
    expect(waitStored(s3)).toEqual({ until: UNTIL });
    const asked = fetch.mock.calls.length;
    s3.puts.length = 0;
    limited = false;

    // The next minutes, two of them not due; hours on, when the access token has expired too; and the last moment.
    for (const time of ['2026-12-01T00:19:30Z', '2026-12-01T00:20:30Z', '2026-12-01T00:21:30Z', '2026-12-01T06:00:00Z', '2026-12-01T10:56:49.999Z']) {
      now = new Date(time);
      await expect(handler({ mode: 'recent' }), time).rejects.toThrow(waiting());
      const ssm = fakeSsm();
      await expect(setup(fetch, { s3, ssm, now: () => now }).handler({ mode: 'recent' }), time).rejects.toThrow(waiting());
      expect(ssm.gets).toEqual([{ Name: env.SIGNED_IN_AT_PARAM }]);
    }
    expect(fetch.mock.calls.length).toBe(asked);
    expect(s3.puts).toEqual([]);
    expect(events(spies, 'run failed')).toHaveLength(11);

    // It has passed, in a minute not divisible by 3. A new instance skips it; the one that waited asks.
    now = new Date('2026-12-01T10:56:50Z');
    await setup(fetch, { s3, now: () => now }).handler({ mode: 'recent' });
    expect(fetch.mock.calls.length).toBe(asked);
    await handler({ mode: 'recent' });
    expect(fetch.mock.calls.length).toBeGreaterThan(asked);
    expect(sitePuts(s3)).toHaveLength(1);
  });

  it('a new instance asks in the first minute divisible by 3 once it has passed', async () => {
    silenceLogs();
    const s3 = fakeS3({ [WAIT_PATH]: JSON.stringify({ until: UNTIL }) });
    const { handler, fetch } = setup(spotifyFetch(), { s3, now: () => new Date('2026-12-01T10:57:02Z') });
    await handler({ mode: 'recent' });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sitePuts(s3)).toHaveLength(1);
  });

  it('waits while a track is playing too', async () => {
    silenceLogs();
    const s3 = fakeS3();
    let now = NOW;
    let limited = false;
    const fetch = spotifyFetch({
      current: () => jsonResponse(playingJson),
      recent: (init, url) => (limited ? tooMany()(init, url) : jsonResponse(page())),
    });
    const { handler } = setup(fetch, { s3, now: () => now });
    await handler({ mode: 'recent' });
    limited = true;
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/429/);
    const asked = fetch.mock.calls.length;
    now = new Date('2026-12-01T00:19:30Z');
    await expect(handler({ mode: 'recent' })).rejects.toThrow(waiting());
    expect(fetch.mock.calls.length).toBe(asked);
  });

  it('from the token endpoint, waits too, and logs its error as the reason', async () => {
    const spies = silenceLogs();
    const fetch = spotifyFetch({ token: () => jsonResponse({ error: 'rate_limited', error_description: 'Slow down' }, 429, { 'Retry-After': '600' }) });
    const { handler, s3 } = setup(fetch);
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/token refresh answered HTTP 429/);
    expect(waitStored(s3)).toEqual({ until: '2026-12-01T00:28:30.000Z' });
    expect(events(spies, 'run failed')[0]).toMatchObject({ retryAfter: '600', reason: 'rate_limited' });
    await expect(handler({ mode: 'recent' })).rejects.toThrow(waiting('2026-12-01T00:28:30.000Z'));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('from currently-playing alone, logs the plays first, then fails and waits', async () => {
    const spies = silenceLogs();
    const { handler, s3 } = setup(spotifyFetch({ current: tooMany() }));
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/currently-playing answered HTTP 429/);
    expect(logPuts(s3)).toHaveLength(2);
    expect(sitePuts(s3)).toEqual([]);
    expect(waitStored(s3)).toEqual({ until: UNTIL });
    expect(events(spies, 'too many requests')).toEqual([
      {
        event: 'too many requests',
        currentlyPlaying: { retryAfter: '38300', reason: 'QUOTA_EXCEEDED', error: 'Spotify /me/player/currently-playing answered HTTP 429, retry after 38300s' },
        recentlyPlayed: 'ok',
      },
    ]);
  });

  it('from currently-playing, waits also when recently-played failed for another reason, which the run fails with', async () => {
    const spies = silenceLogs();
    const { handler, s3 } = setup(spotifyFetch({ current: tooMany(), recent: () => jsonResponse({}, 500) }));
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/recently-played failed: HTTP 500/);
    expect(waitStored(s3)).toEqual({ until: UNTIL });
    expect(events(spies, 'too many requests')).toMatchObject([
      { currentlyPlaying: { reason: 'QUOTA_EXCEEDED' }, recentlyPlayed: { error: 'Spotify /me/player/recently-played failed: HTTP 500' } },
    ]);
  });

  it.each([
    ['recently-played', '100', '900'],
    ['currently-playing', '900', '100'],
  ])('from both, logs what each answered and waits for the longer, here %s’s', async (_name, current, recent) => {
    const spies = silenceLogs();
    // currently-playing answers last, so its answer has to be waited for.
    const slow: Answer = async (init, url) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return tooMany(current, 'PLAYING_REASON')(init, url);
    };
    const { handler, s3 } = setup(spotifyFetch({ current: slow, recent: tooMany(recent, 'PLAYED_REASON') }));
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/recently-played answered HTTP 429/);

    expect(events(spies, 'too many requests')).toEqual([
      {
        event: 'too many requests',
        currentlyPlaying: { retryAfter: current, reason: 'PLAYING_REASON', error: `Spotify /me/player/currently-playing answered HTTP 429, retry after ${current}s` },
        recentlyPlayed: { retryAfter: recent, reason: 'PLAYED_REASON', error: `Spotify /me/player/recently-played answered HTTP 429, retry after ${recent}s` },
      },
    ]);
    expect(events(spies, 'run failed')).toMatchObject([{ retryAfter: recent, reason: 'PLAYED_REASON' }]);
    expect(waitPuts(s3)).toHaveLength(1);
    expect(waitStored(s3)).toEqual({ until: '2026-12-01T00:33:30.000Z' });
  });

  it.each([
    ['no Retry-After', undefined],
    ['a date', 'Tue, 01 Dec 2026 10:00:00 GMT'],
    ['a word', 'soon'],
    ['a negative number', '-5'],
  ])('with %s for a Retry-After, saves no wait, and the next run asks again', async (_name, retryAfter) => {
    silenceLogs();
    let now = NOW;
    let limited = true;
    const fetch = spotifyFetch({ recent: (init, url) => (limited ? (retryAfter === undefined ? jsonResponse({}, 429) : tooMany(retryAfter)(init, url)) : jsonResponse(page())) });
    const { handler, s3 } = setup(fetch, { now: () => now });
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/429/);
    expect(s3.puts).toEqual([]);

    limited = false;
    now = new Date('2026-12-01T00:19:30Z');
    await handler({ mode: 'recent' });
    expect(sitePuts(s3)).toHaveLength(1);
  });

  it('waits at most 24 hours', async () => {
    silenceLogs();
    const { handler, s3 } = setup(spotifyFetch({ recent: tooMany('999999999999999999999') }));
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/429/);
    expect(waitStored(s3)).toEqual({ until: '2026-12-02T00:18:30.000Z' });
  });

  it('when saving the wait fails, fails the run with the 429 and logs the other', async () => {
    const spies = silenceLogs();
    const s3 = fakeS3();
    s3.putError = (path) => (path === WAIT_PATH ? new Error('S3 is down') : undefined);
    await expect(setup(spotifyFetch({ recent: tooMany() }), { s3 }).handler({ mode: 'recent' })).rejects.toThrow(/recently-played answered HTTP 429/);
    expect(events(spies, 'wait not saved')).toEqual([{ event: 'wait not saved', until: UNTIL, error: 'S3 is down' }]);
  });

  it('fails a run that can’t read the saved wait, without asking Spotify', async () => {
    silenceLogs();
    const s3 = fakeS3();
    s3.getError = (path) => (path === WAIT_PATH ? Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }) : undefined);
    const { handler, fetch } = setup(spotifyFetch(), { s3 });
    await expect(handler({ mode: 'recent' })).rejects.toThrow('Access Denied');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['', 'not json', 'null', '[]', '{}', '{"until":17}', '{"until":"later"}'])('takes a damaged saved wait, %j, as none', async (body) => {
    silenceLogs();
    const { handler, s3 } = setup(spotifyFetch(), { s3: fakeS3({ [WAIT_PATH]: body }) });
    await handler({ mode: 'recent' });
    expect(sitePuts(s3)).toHaveLength(1);
  });

  it('leaves top runs alone', async () => {
    silenceLogs();
    const s3 = fakeS3({
      [WAIT_PATH]: JSON.stringify({ until: UNTIL }),
      [logPath('2026-11')]: writeMonth(playsEndingAt('2026-11-30T20:00:00.000Z', 3)),
    });
    await setup(spotifyFetch(), { s3, now: () => new Date('2026-12-01T00:19:30Z') }).handler({ mode: 'top' });
    expect(sitePuts(s3)).toHaveLength(12);
    expect(s3.gets).not.toContain(WAIT_PATH);
  });

  it('keeps the credentials cached while it waits', async () => {
    silenceLogs();
    let now = NOW;
    let limited = true;
    const { handler, ssm, fetch } = setup(spotifyFetch({ recent: (init, url) => (limited ? tooMany('60')(init, url) : jsonResponse(page())) }), { now: () => now });
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/429/);
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/waiting/);
    limited = false;
    now = new Date('2026-12-01T00:21:30Z');
    await handler({ mode: 'recent' });
    expect(credentialGets(ssm)).toHaveLength(3);
    expect(tokenCalls(fetch)).toHaveLength(1);
  });
});

describe('plays that count', () => {
  const titles = (s3: ReturnType<typeof fakeS3>) => recentStored(s3).tracks.map((t: { track: { title: string } }) => t.track.title);
  const logGets = (s3: ReturnType<typeof fakeS3>) => s3.gets.filter((path) => path.startsWith(`${env.LOG_BUCKET}/plays/`));
  const withoutLength = ({ lengthMs: _lengthMs, ...play }: Play): Play => play;
  /** A run whose page has no plays, so recent.json comes from the log alone. */
  const quietRun = (s3: ReturnType<typeof fakeS3>, now: string) =>
    setup(spotifyFetch({ recent: () => jsonResponse(page([])) }), { s3, now: () => new Date(now) }).handler({ mode: 'recent' });

  it('logs a skipped song, and leaves it out of recent.json and the top lists', async () => {
    silenceLogs();
    const s3 = fakeS3();
    // The made-up tracks are 246 s long. Cochise is 75 s after the play before it, and Exploder 75 s after Cochise.
    const items = [
      item('2026-12-01T00:12:30.000Z', 'Exploder'),
      item('2026-12-01T00:11:15.000Z', 'Cochise'),
      item('2026-12-01T00:10:00.000Z', 'Like a Stone'),
    ];
    const { handler } = setup(spotifyFetch({ recent: () => jsonResponse(page(items)) }), { s3 });
    await handler({ mode: 'recent' });
    await handler({ mode: 'top' });

    expect(month(s3, '2026-12').map((p) => p.title)).toEqual(['Like a Stone', 'Cochise', 'Exploder']);
    expect(month(s3, '2026-12').every((p) => p.lengthMs === 246_373)).toBe(true);
    expect(titles(s3)).toEqual(['Like a Stone']);
    const tops = sitePuts(s3).filter((p) => p.Key !== RECENT_KEY);
    expect(tops).toHaveLength(12);
    for (const put of tops) expect(String(put.Body)).not.toMatch(/Cochise|Exploder/);
    expect(JSON.parse(s3.objects[sitePath('music/top-tracks-week.json')]!).items).toEqual([{ name: 'Like a Stone', artist: 'Audioslave', plays: 1 }]);
  });

  it('counts plays Spotify gives no length for, as it does those logged without one', async () => {
    silenceLogs();
    const s3 = fakeS3();
    const items = [item('2026-12-01T00:11:00.000Z', 'Cochise'), item('2026-12-01T00:10:00.000Z', 'Like a Stone')].map((i) => {
      const { duration_ms: _duration, ...track } = i.track;
      return { ...i, track } as Item;
    });
    await setup(spotifyFetch({ recent: () => jsonResponse(page(items)) }), { s3 }).handler({ mode: 'recent' });
    expect(month(s3, '2026-12').some((p) => 'lengthMs' in p)).toBe(false);
    expect(titles(s3)).toEqual(['Cochise', 'Like a Stone']);
  });

  it('gives plays logged before lengths were kept theirs, writing only their months, and only once', async () => {
    silenceLogs();
    const s3 = fakeS3();
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });
    const lengths = month(s3, '2026-12').map((p) => p.lengthMs);
    // December as logged before, with a play the page no longer has; November already has its lengths.
    const gone: Play = { at: '2026-12-01T00:00:30.000Z', title: 'Hunger Strike', artist: 'Temple of the Dog' };
    const logged = [...month(s3, '2026-12').map(withoutLength), gone];
    s3.store(logPath('2026-12'), writeMonth(logged));
    s3.puts.length = 0;

    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });
    expect(logPuts(s3).map((p) => p.Key)).toEqual(['plays/2026-12.jsonl']);
    const december = month(s3, '2026-12');
    expect(december.map(withoutLength)).toEqual(parseMonth(writeMonth(logged)));
    expect(december.map((p) => p.lengthMs)).toEqual([lengths[0], undefined, ...lengths.slice(1)]);

    s3.puts.length = 0;
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });
    expect(s3.puts).toEqual([]);
  });

  it('takes a play off recent.json when one Spotify reports late lands just before it', async () => {
    silenceLogs();
    const s3 = fakeS3();
    const items = [item('2026-12-01T00:14:00.000Z', 'Exploder'), item('2026-12-01T00:10:00.000Z', 'Like a Stone')];
    await setup(spotifyFetch({ recent: () => jsonResponse(page(items)) }), { s3 }).handler({ mode: 'recent' });
    expect(titles(s3)).toEqual(['Exploder', 'Like a Stone']);

    const late = item('2026-12-01T00:13:00.000Z', 'Cochise');
    await setup(spotifyFetch({ recent: () => jsonResponse(page([items[0]!, late, items[1]!])) }), { s3 }).handler({ mode: 'recent' });
    expect(titles(s3)).toEqual(['Cochise', 'Like a Stone']);
    expect(month(s3, '2026-12')).toHaveLength(3);
  });

  it('reads the month before for the play before the oldest one shown, which may then not count', async () => {
    silenceLogs();
    // December holds 25 plays, the first at 00:01 of a 4 minute track.
    const [first, ...rest] = playsEndingAt('2026-12-01T00:25:00.000Z', 25);
    const december = writeMonth([{ ...first!, lengthMs: 240_000 }, ...rest]);
    const november = (last: string) => ({ [logPath('2026-11')]: writeMonth(playsEndingAt(last, 3)), [logPath('2026-12')]: december });

    // November's last play is 90 seconds before it: it doesn't count, so November's takes its place.
    const skipped = fakeS3(november('2026-11-30T23:59:30.000Z'));
    await quietRun(skipped, '2026-12-01T01:00:00Z');
    const { tracks } = recentStored(skipped);
    expect(tracks).toHaveLength(25);
    expect(tracks.at(-2).at).toBe('2026-12-01T00:02:00.000Z');
    expect(tracks.at(-1).at).toBe('2026-11-30T23:59:30.000Z');

    // November's last play is an hour before it: it counts.
    const heard = fakeS3(november('2026-11-30T23:00:00.000Z'));
    await quietRun(heard, '2026-12-01T01:00:00Z');
    expect(recentStored(heard).tracks).toHaveLength(25);
    expect(recentStored(heard).tracks.at(-1).at).toBe('2026-12-01T00:01:00.000Z');
  });

  it('reads only this month when its earliest play is not one of those shown', async () => {
    silenceLogs();
    const s3 = fakeS3({
      [logPath('2026-11')]: writeMonth(playsEndingAt('2026-11-30T20:00:00.000Z', 30)),
      [logPath('2026-12')]: writeMonth(playsEndingAt('2026-12-05T10:00:00.000Z', 26)),
    });
    await quietRun(s3, '2026-12-06T00:00:00Z');
    expect(logGets(s3)).toEqual([logPath('2026-12')]);
    expect(s3.lists).toBe(0);
    expect(recentStored(s3).tracks).toHaveLength(25);
  });

  it('walks back until 25 plays count, however many more the months hold', async () => {
    silenceLogs();
    // A minute apart, so a play of a 4 minute track doesn't count: 10 of December's 30, and all but 2 of November's.
    const december = playsEndingAt('2026-12-05T10:00:00.000Z', 30).map((p, i) => (i % 3 === 1 ? { ...p, lengthMs: 240_000 } : p));
    const november = playsEndingAt('2026-11-30T20:00:00.000Z', 30).map((p, i) => (i < 2 ? p : { ...p, lengthMs: 240_000 }));
    const s3 = fakeS3({
      [logPath('2026-09')]: writeMonth(playsEndingAt('2026-09-30T20:00:00.000Z', 5)),
      [logPath('2026-10')]: writeMonth(playsEndingAt('2026-10-31T20:00:00.000Z', 5)),
      [logPath('2026-11')]: writeMonth(november),
      [logPath('2026-12')]: writeMonth(december),
    });
    await quietRun(s3, '2026-12-06T00:00:00Z');
    const months = recentStored(s3).tracks.map((t: { at: string }) => t.at.slice(0, 7));
    expect(months).toEqual([...Array<string>(20).fill('2026-12'), ...Array<string>(2).fill('2026-11'), ...Array<string>(3).fill('2026-10')]);
    expect(logGets(s3)).toEqual([logPath('2026-12'), logPath('2026-11'), logPath('2026-10')]);
  });
});

describe('write only when changed', () => {
  it('does not rewrite an unchanged recent file when only fetchedAt differs', async () => {
    silenceLogs();
    const s3 = fakeS3();
    const playingNow = () => spotifyFetch({ current: () => jsonResponse(playingJson) });
    await setup(playingNow(), { s3 }).handler({ mode: 'recent' });
    expect(sitePuts(s3)).toHaveLength(1);

    await setup(playingNow(), { s3, now: () => new Date('2026-12-01T00:19:30Z') }).handler({ mode: 'recent' });

    expect(s3.gets.filter((path) => path === sitePath(RECENT_KEY))).toHaveLength(2);
    expect(sitePuts(s3)).toHaveLength(1);
  });

  it('rewrites the recent file when its content changed', async () => {
    silenceLogs();
    const s3 = fakeS3();
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });
    // The playing track changes the file even though the log doesn't.
    await setup(spotifyFetch({ current: () => jsonResponse(playingJson) }), { s3 }).handler({ mode: 'recent' });
    expect(sitePuts(s3)).toHaveLength(2);
    expect(recentStored(s3).tracks[0].playing).toBe(true);
  });

  it('throws, and writes nothing, when reading the stored file fails with anything but NoSuchKey', async () => {
    silenceLogs();
    const s3 = fakeS3();
    s3.getError = (path) => (path === sitePath(RECENT_KEY) ? Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }) : undefined);
    await expect(setup(spotifyFetch({ recent: () => jsonResponse(page([])) }), { s3 }).handler({ mode: 'recent' })).rejects.toThrow(
      'Access Denied',
    );
    expect(s3.puts).toEqual([]);
  });

  it('throws when the write fails', async () => {
    silenceLogs();
    const s3 = fakeS3();
    s3.putError = () => new Error('S3 is down');
    await expect(setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' })).rejects.toThrow('S3 is down');
  });
});

describe('conditional month writes', () => {
  it('writes a new month only if it is still absent, and an existing one only at the ETag it was read at', async () => {
    silenceLogs();
    const s3 = fakeS3();
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });
    for (const put of logPuts(s3)) {
      expect(put.IfNoneMatch).toBe('*');
      expect(put.IfMatch).toBeUndefined();
    }

    const etag = s3.etags[logPath('2026-12')];
    s3.puts.length = 0;
    const fresh = item('2026-12-01T00:18:00.000Z', 'Like a Stone');
    await setup(spotifyFetch({ recent: () => jsonResponse(page([fresh, ...recentJson.items])) }), { s3 }).handler({ mode: 'recent' });
    expect(logPuts(s3)).toHaveLength(1);
    expect(logPuts(s3)[0]).toMatchObject({ Key: 'plays/2026-12.jsonl', IfMatch: etag });
    expect(logPuts(s3)[0]!.IfNoneMatch).toBeUndefined();
  });

  it('fails the run on a 412 when another writer changed the month in between, and the next run merges both', async () => {
    silenceLogs();
    const s3 = fakeS3();
    const theirs: Play = { at: '2026-12-01T00:01:00.000Z', title: 'Hunger Strike', artist: 'Temple of the Dog' };
    // Another writer, such as a second warm instance, changes December between the fetcher's read and its write.
    s3.beforePut = (path) => {
      if (path !== logPath('2026-12')) return;
      s3.beforePut = undefined;
      s3.store(path, writeMonth([theirs]));
    };

    await expect(setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' })).rejects.toThrow(
      /plays\/2026-12\.jsonl changed since it was read; the next run merges again/,
    );
    expect(month(s3, '2026-12')).toEqual([theirs]);
    expect(sitePuts(s3)).toEqual([]);

    await setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' });
    expect(month(s3, '2026-12').map((p) => p.title)).toContain('Hunger Strike');
    expect(month(s3, '2026-12')).toHaveLength(5);
  });
});

describe('the play log on failure', () => {
  it('fails the run and writes nothing when reading a month fails with anything but NoSuchKey', async () => {
    silenceLogs();
    const s3 = fakeS3();
    s3.getError = (path) => (path === logPath('2026-12') ? Object.assign(new Error('Slow Down'), { name: 'SlowDown' }) : undefined);
    await expect(setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' })).rejects.toThrow('Slow Down');
    expect(s3.puts).toEqual([]);
  });

  it('fails the run and writes nothing when a month file is damaged, rather than writing it back shorter', async () => {
    silenceLogs();
    const s3 = fakeS3({ [logPath('2026-12')]: '{"at":"2026-12-01T00:00:00.000Z","title":"X","artist":"Y"}\nnot json\n' });
    await expect(setup(spotifyFetch(), { s3 }).handler({ mode: 'recent' })).rejects.toThrow(/plays\/2026-12\.jsonl: Play log line 2/);
    expect(s3.puts).toEqual([]);
  });
});

describe('Spotify failures write nothing and throw', () => {
  const broken = (patch: (t: Record<string, unknown>) => Record<string, unknown>) => () => {
    const [first, ...rest] = recentJson.items;
    return jsonResponse(page([{ ...first!, track: patch(first!.track) } as Item, ...rest]));
  };

  const recentCases: [string, Answer, RegExp][] = [
    ['an error status', () => jsonResponse({ error: { status: 500, message: 'Server error' } }, 500), /recently-played failed: HTTP 500: Server error/],
    ['a body that is not JSON', () => new Response('<html>bad gateway</html>', { status: 200 }), /not JSON/],
    ['a body without items', () => jsonResponse({ cursors: null }), /unexpected recently-played response shape/],
    ['an item with no played_at', () => jsonResponse(page([{ ...recentJson.items[0]!, played_at: 'yesterday' }])), /unexpected recently-played/],
    ['a track with no artists', broken(({ artists: _a, ...t }) => t), /unexpected recently-played/],
    ['a track whose album images are not a list', broken((t) => ({ ...t, album: { name: 'A', images: 'none' } })), /unexpected recently-played/],
    ['a track whose length is not a number', broken((t) => ({ ...t, duration_ms: '4:06' })), /unexpected recently-played/],
    ['a 204', noContent, /unexpected recently-played/],
  ];

  it.each(recentCases)('recently-played: %s', async (_name, answer, message) => {
    silenceLogs();
    const { handler, s3 } = setup(spotifyFetch({ recent: answer }));
    await expect(handler({ mode: 'recent' })).rejects.toThrow(message);
    expect(s3.puts).toEqual([]);
  });

  const currentCases: [string, Answer, RegExp][] = [
    ['an error status', () => jsonResponse({ error: { status: 503, message: 'Service unavailable' } }, 503), /currently-playing failed: HTTP 503/],
    ['a body with no is_playing', () => jsonResponse({ item: null }), /unexpected currently-playing response shape/],
    [
      'a track item with no name',
      () => jsonResponse({ ...playingJson, item: { ...playingJson.item, name: undefined } }),
      /unexpected currently-playing response shape/,
    ],
  ];

  it.each(currentCases)('currently-playing: %s fails the run after logging the plays, leaving recent.json as it was', async (_name, answer, message) => {
    silenceLogs();
    const s3 = fakeS3({ [sitePath(RECENT_KEY)]: '{"fetchedAt":"2026-11-30T00:00:00.000Z","tracks":[]}' });
    const { handler } = setup(spotifyFetch({ current: answer }), { s3 });
    await expect(handler({ mode: 'recent' })).rejects.toThrow(message);
    expect(logPuts(s3).map((p) => p.Key).sort()).toEqual(['plays/2026-11.jsonl', 'plays/2026-12.jsonl']);
    expect(month(s3, '2026-12')).toHaveLength(4);
    expect(sitePuts(s3)).toEqual([]);
  });

  it('currently-playing: a timeout fails the run after logging the plays', async () => {
    silenceLogs();
    const hang: Answer = (init) =>
      new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    vi.useFakeTimers();
    try {
      const { handler, s3 } = setup(spotifyFetch({ current: hang }));
      const result = expect(handler({ mode: 'recent' })).rejects.toThrow(/currently-playing failed: timed out/);
      await vi.advanceTimersByTimeAsync(8_000);
      await result;
      expect(logPuts(s3)).toHaveLength(2);
      expect(sitePuts(s3)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('currently-playing: a 200 with an empty body is nothing playing, like a 204', async () => {
    silenceLogs();
    const { handler, s3 } = setup(spotifyFetch({ current: () => new Response('', { status: 200 }) }));
    await handler({ mode: 'recent' });
    const file = recentStored(s3);
    expect(file.tracks.some((t: { playing: boolean }) => t.playing)).toBe(false);
    expect(file.tracks).toHaveLength(8);
  });

  it('recently-played failing leaves no unhandled rejection from currently-playing failing too', async () => {
    silenceLogs();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { handler, s3 } = setup(
        spotifyFetch({ recent: () => jsonResponse({}, 500), current: () => Promise.reject(new TypeError('fetch failed')) }),
      );
      await expect(handler({ mode: 'recent' })).rejects.toThrow(/recently-played failed: HTTP 500/);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
      expect(s3.puts).toEqual([]);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('a 429 fails the run with its Retry-After in the log line', async () => {
    const spies = silenceLogs();
    const { handler, s3 } = setup(
      spotifyFetch({ recent: () => jsonResponse({ error: { status: 429, message: 'API rate limit exceeded' } }, 429, { 'Retry-After': '17' }) }),
    );

    await expect(handler({ mode: 'recent' })).rejects.toThrow(/429, retry after 17s/);
    expect(logPuts(s3)).toEqual([]);
    expect(sitePuts(s3)).toEqual([]);
    const line = JSON.parse(String(spies[3]!.mock.calls.at(-1)![0]));
    expect(line).toMatchObject({ event: 'run failed', mode: 'recent', retryAfter: '17' });
    expect(line.error).toMatch(/retry after 17s/);
  });

  it('a 429 from the token endpoint carries its Retry-After too', async () => {
    silenceLogs();
    const { handler } = setup(spotifyFetch({ token: () => jsonResponse({}, 429, { 'Retry-After': '5' }) }));
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/token refresh answered HTTP 429, retry after 5s/);
  });

  it('a timeout (aborted fetch) writes nothing and throws', async () => {
    silenceLogs();
    const hang: Answer = (init) =>
      new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    vi.useFakeTimers();
    try {
      const { handler, s3 } = setup(spotifyFetch({ recent: hang }));
      const result = expect(handler({ mode: 'recent' })).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(8_000);
      await result;
      expect(s3.puts).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a timeout while reading the body also counts', async () => {
    silenceLogs();
    const stall: Answer = (init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason));
          },
        }),
        { status: 200 },
      );
    vi.useFakeTimers();
    try {
      const { handler, s3 } = setup(spotifyFetch({ token: stall }));
      const result = expect(handler({ mode: 'recent' })).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(8_000);
      await result;
      expect(s3.puts).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('credentials', () => {
  it('reads the three credentials once with decryption, the sign-in date every run, and refreshes with HTTP Basic and the refresh token', async () => {
    silenceLogs();
    const { handler, ssm, fetch } = setup();

    await handler({ mode: 'recent' });
    await handler({ mode: 'recent' });

    expect(credentialGets(ssm)).toHaveLength(3);
    expect(credentialGets(ssm)).toEqual(
      expect.arrayContaining([env.CLIENT_ID_PARAM, env.CLIENT_SECRET_PARAM, env.REFRESH_TOKEN_PARAM].map((Name) => ({ Name, WithDecryption: true }))),
    );
    expect(ssm.gets.filter((g) => g.Name === env.SIGNED_IN_AT_PARAM)).toEqual([{ Name: env.SIGNED_IN_AT_PARAM }, { Name: env.SIGNED_IN_AT_PARAM }]);
    const [[, init]] = tokenCalls(fetch) as [[unknown, RequestInit]];
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('authorization')).toBe(`Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`);
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({ grant_type: 'refresh_token', refresh_token: REFRESH_TOKEN });
  });

  it('keeps the access token until shortly before it expires, then refreshes', async () => {
    silenceLogs();
    let now = NOW;
    // A track playing, so every minute is due.
    const { handler, fetch } = setup(spotifyFetch({ current: () => jsonResponse(playingJson) }), { now: () => now });

    await handler({ mode: 'recent' });
    now = new Date(NOW.getTime() + 58 * 60_000);
    await handler({ mode: 'recent' });
    expect(tokenCalls(fetch)).toHaveLength(1);

    now = new Date(NOW.getTime() + 59 * 60_000 + 1);
    await handler({ mode: 'recent' });
    expect(tokenCalls(fetch)).toHaveLength(2);
  });

  it('writes a rotated refresh token back to SSM and refreshes with it next time', async () => {
    silenceLogs();
    let now = NOW;
    const fetch = spotifyFetch({ token: tokenOk({ refresh_token: 'refresh-token-rotated-1' }) });
    const { handler, ssm } = setup(fetch, { now: () => now });

    await handler({ mode: 'recent' });
    expect(ssm.puts).toEqual([{ Name: env.REFRESH_TOKEN_PARAM, Value: 'refresh-token-rotated-1', Type: 'SecureString', Overwrite: true }]);

    now = new Date(NOW.getTime() + 2 * 60 * 60_000);
    await handler({ mode: 'recent' });
    const [, second] = tokenCalls(fetch) as [unknown, [unknown, RequestInit]];
    expect(new URLSearchParams(String(second[1].body)).get('refresh_token')).toBe('refresh-token-rotated-1');
    // The same token again is not a rotation.
    expect(ssm.puts).toHaveLength(1);
  });

  it('when writing a rotated token fails, fails the run and tries the write again on the next run', async () => {
    silenceLogs();
    const { handler, ssm } = setup(spotifyFetch({ token: tokenOk({ refresh_token: 'refresh-token-rotated-2' }) }));

    ssm.putError = new Error('ThrottlingException');
    await expect(handler({ mode: 'recent' })).rejects.toThrow('ThrottlingException');

    ssm.putError = undefined;
    await handler({ mode: 'recent' });
    expect(ssm.params[env.REFRESH_TOKEN_PARAM]).toBe('refresh-token-rotated-2');
    // The held token was kept, not replaced by SSM's copy: after the first load, each run read only the
    // refresh token, to check it still held the token traded in before writing over it.
    expect(credentialGets(ssm).slice(3).map((g) => g.Name)).toEqual([env.REFRESH_TOKEN_PARAM, env.REFRESH_TOKEN_PARAM]);
  });

  it.each([
    ['invalid_grant from the token endpoint', { token: () => jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400) }],
    ['invalid_client from the token endpoint', { token: () => jsonResponse({ error: 'invalid_client', error_description: 'Invalid client' }, 401) }],
    ['a 401 from the API', { recent: () => jsonResponse({ error: { status: 401, message: 'The access token expired' } }, 401) }],
    ['a 403 from the API', { recent: () => jsonResponse({ error: { status: 403, message: 'Insufficient client scope' } }, 403) }],
  ] as [string, Answers][])('drops cached credentials after %s and reads them again on the next run', async (name, failing) => {
    silenceLogs();
    let now = NOW;
    let answers: Answers = {};
    const fetch = spotifyFetch({
      token: (init, url) => (answers.token ?? tokenOk())(init, url),
      recent: (init, url) => (answers.recent ?? (() => jsonResponse(page())))(init, url),
    });
    const { handler, ssm } = setup(fetch, { now: () => now });

    await handler({ mode: 'recent' });
    expect(credentialGets(ssm)).toHaveLength(3);

    // For the token endpoint's failures, two hours on, so the held access token has expired.
    if (failing.token) now = new Date(NOW.getTime() + 2 * 60 * 60_000);
    answers = failing;
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/invalid_grant|invalid_client|HTTP 40[13]/);
    if (failing.recent) expect(tokenCalls(fetch)).toHaveLength(1);

    // A new sign-in has stored a new refresh token.
    ssm.params[env.REFRESH_TOKEN_PARAM] = 'refresh-token-after-sign-in';
    answers = {};
    await handler({ mode: 'recent' });
    // After an invalid_grant, one read first to see whether SSM still holds the refused token.
    expect(credentialGets(ssm)).toHaveLength(name.includes('invalid_grant') ? 7 : 6);
    const last = tokenCalls(fetch).at(-1) as [unknown, RequestInit];
    expect(new URLSearchParams(String(last[1].body)).get('refresh_token')).toBe('refresh-token-after-sign-in');
  });

  it('keeps cached credentials after a failure that is not about them', async () => {
    silenceLogs();
    let now = NOW;
    let fail = false;
    const fetch = spotifyFetch({ token: (init, url) => (fail ? jsonResponse({ error: 'server_error' }, 500) : tokenOk()(init, url)) });
    const { handler, ssm } = setup(fetch, { now: () => now });
    await handler({ mode: 'recent' });

    // Two hours on, the access token has expired and the refresh fails for Spotify's own reasons.
    now = new Date(NOW.getTime() + 2 * 60 * 60_000);
    fail = true;
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/HTTP 500 server_error/);
    fail = false;
    await handler({ mode: 'recent' });
    expect(credentialGets(ssm)).toHaveLength(3);
  });

  it('retries after a failed SSM load rather than caching the failure', async () => {
    silenceLogs();
    const { handler, s3, ssm } = setup();

    ssm.getError = new Error('ThrottlingException');
    await expect(handler({ mode: 'recent' })).rejects.toThrow('ThrottlingException');
    expect(s3.puts).toEqual([]);

    ssm.getError = undefined;
    await handler({ mode: 'recent' });
    expect(sitePuts(s3)).toHaveLength(1);
  });

  it('fails when a parameter has no value', async () => {
    silenceLogs();
    const ssm = fakeSsm();
    ssm.params[env.CLIENT_SECRET_PARAM] = '';
    await expect(setup(spotifyFetch(), { ssm }).handler({ mode: 'recent' })).rejects.toThrow(/client-secret has no value/);
  });

  it('fails when a credential parameter is missing', async () => {
    silenceLogs();
    const ssm = fakeSsm();
    delete ssm.params[env.REFRESH_TOKEN_PARAM];
    await expect(setup(spotifyFetch(), { ssm }).handler({ mode: 'recent' })).rejects.toThrow(/ParameterNotFound/);
  });
});

describe('sign-in expiry', () => {
  /** Expires 2026-12-15T09:00Z; the warning starts 3 weeks before, at 2026-11-24T09:00Z. */
  const SIGNED_IN = '2026-06-15T09:00:00.000Z';
  const EXPIRES = '2026-12-15T09:00:00.000Z';

  function ssmSignedInAt(value: string | undefined) {
    const ssm = fakeSsm();
    if (value === undefined) delete ssm.params[env.SIGNED_IN_AT_PARAM];
    else ssm.params[env.SIGNED_IN_AT_PARAM] = value;
    return ssm;
  }

  it('is 6 months after the sign-in, on the month’s last day when that month is shorter', () => {
    expect(signInExpiry(new Date('2026-12-06T18:30:00.000Z')).toISOString()).toBe('2027-06-06T18:30:00.000Z');
    expect(signInExpiry(new Date(SIGNED_IN)).toISOString()).toBe(EXPIRES);
    expect(signInExpiry(new Date('2026-08-31T10:00:00.000Z')).toISOString()).toBe('2027-02-28T10:00:00.000Z');
    expect(signInExpiry(new Date('2027-08-31T10:00:00.000Z')).toISOString()).toBe('2028-02-29T10:00:00.000Z');
  });

  it('warns once each recent run in the last 3 weeks before it, and not before them', async () => {
    const spies = silenceLogs();
    let now = new Date('2026-11-24T08:59:59.999Z');
    const { handler, s3 } = setup(spotifyFetch(), { ssm: ssmSignedInAt(SIGNED_IN), now: () => now });

    await handler({ mode: 'recent' });
    expect(events(spies, 'sign-in expiring')).toEqual([]);

    now = new Date('2026-11-24T09:00:00.000Z');
    await handler({ mode: 'recent' });
    now = new Date('2026-12-15T08:59:00.000Z');
    await handler({ mode: 'recent' });
    await handler({ mode: 'top' });

    // One line a recent run, on console.warn, in exactly this shape, for an alarm to match.
    const line = JSON.stringify({ event: 'sign-in expiring', signedInAt: SIGNED_IN, expiresAt: EXPIRES });
    expect(spies[2]!.mock.calls).toEqual([[line], [line]]);
    expect(sitePuts(s3).length).toBeGreaterThan(0);
  });

  it('warns on a run that skips Spotify, and on one waiting out a 429, too', async () => {
    const spies = silenceLogs();
    let now = new Date('2026-12-01T00:01:00.000Z');
    const { handler, s3, fetch } = setup(spotifyFetch(), { ssm: ssmSignedInAt(SIGNED_IN), now: () => now });
    const line = { event: 'sign-in expiring', signedInAt: SIGNED_IN, expiresAt: EXPIRES };

    await handler({ mode: 'recent' });
    expect(events(spies, 'skipped')).toHaveLength(1);
    expect(events(spies, 'sign-in expiring')).toEqual([line]);

    s3.store(WAIT_PATH, '{"until":"2026-12-01T10:00:00.000Z"}');
    now = new Date('2026-12-01T00:02:00.000Z');
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/waiting until 2026-12-01T10:00:00\.000Z/);
    expect(events(spies, 'sign-in expiring')).toEqual([line, line]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps warning after the expiry date', async () => {
    const spies = silenceLogs();
    const { handler } = setup(spotifyFetch(), { ssm: ssmSignedInAt(SIGNED_IN), now: () => new Date('2026-12-20T00:00:00.000Z') });
    await handler({ mode: 'recent' });
    expect(events(spies, 'sign-in expiring')).toEqual([{ event: 'sign-in expiring', signedInAt: SIGNED_IN, expiresAt: EXPIRES }]);
  });

  it.each([
    ['missing', undefined, 'missing'],
    ['empty', '', 'missing'],
    ['not a timestamp', 'soon', 'not an ISO 8601 timestamp'],
    ['a date new Date reads leniently', 'Dec 6', 'not an ISO 8601 timestamp'],
  ] as [string, string | undefined, string][])('is unknown when the parameter is %s: logged once, and the runs go on', async (_name, value, reason) => {
    const spies = silenceLogs();
    let now = new Date('2026-12-01T00:00:00.000Z');
    const { handler, s3, ssm } = setup(spotifyFetch(), { ssm: ssmSignedInAt(value), now: () => now });

    for (let run = 0; run < 3; run++) {
      await handler({ mode: 'recent' });
      now = new Date(now.getTime() + 3 * 60_000);
    }

    expect(sitePuts(s3).length).toBeGreaterThan(0);
    expect(ssm.gets.filter((g) => g.Name === env.SIGNED_IN_AT_PARAM)).toHaveLength(3);
    expect(events(spies, 'sign-in date unknown')).toEqual([{ event: 'sign-in date unknown', param: env.SIGNED_IN_AT_PARAM, reason }]);
    expect(events(spies, 'sign-in expiring')).toEqual([]);
    expect(events(spies, 'run failed')).toEqual([]);
  });

  it('reads only a full ISO 8601 UTC timestamp, with or without milliseconds', () => {
    expect(parseSignedInAt('2026-12-06T18:30:00.123Z')?.toISOString()).toBe('2026-12-06T18:30:00.123Z');
    expect(parseSignedInAt('2026-12-06T18:30:00Z')?.toISOString()).toBe('2026-12-06T18:30:00.000Z');
    // new Date reads all of these, the first two as 2001 dates; Feb 30 and 24:00 it rolls over.
    for (const value of ['1', 'Dec 6', '2026-12-06', '2026-12-06T18:30Z', '2026-12-06T18:30:00+01:00', '2026-02-30T00:00:00Z', '2026-12-06T24:00:00Z', '+275760-09-13T00:00:00.000Z']) {
      expect(parseSignedInAt(value), value).toBeNull();
    }
  });

  it('stops warning, and switches to the new token, on the run after an early re-sign-in while the old token still works', async () => {
    const spies = silenceLogs();
    let now = new Date('2026-12-01T00:00:00.000Z');
    const { handler, ssm, fetch } = setup(spotifyFetch(), { ssm: ssmSignedInAt(SIGNED_IN), now: () => now });

    await handler({ mode: 'recent' });
    expect(events(spies, 'sign-in expiring')).toHaveLength(1);

    // pnpm spotify:login: the refresh token first, then the date. The held access token is still fresh.
    ssm.params[env.REFRESH_TOKEN_PARAM] = 'refresh-token-after-sign-in';
    ssm.params[env.SIGNED_IN_AT_PARAM] = '2026-12-01T00:00:30.000Z';
    for (let run = 0; run < 3; run++) {
      now = new Date(now.getTime() + 3 * 60_000);
      await handler({ mode: 'recent' });
    }

    expect(events(spies, 'sign-in expiring')).toHaveLength(1);
    expect(events(spies, 'new sign-in')).toEqual([{ event: 'new sign-in', signedInAt: '2026-12-01T00:00:30.000Z' }]);
    expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN, 'refresh-token-after-sign-in']);
    expect(credentialGets(ssm)).toHaveLength(6);
  });

  it('picks up a parameter added after the instance started on the next run', async () => {
    const spies = silenceLogs();
    let now = new Date('2026-12-01T00:00:00.000Z');
    const { handler, ssm } = setup(spotifyFetch(), { ssm: ssmSignedInAt(undefined), now: () => now });

    await handler({ mode: 'recent' });
    expect(events(spies, 'sign-in date unknown')).toHaveLength(1);
    expect(events(spies, 'sign-in expiring')).toEqual([]);

    // Written by hand for the current sign-in.
    ssm.params[env.SIGNED_IN_AT_PARAM] = SIGNED_IN;
    now = new Date(now.getTime() + 3 * 60_000);
    await handler({ mode: 'recent' });
    expect(events(spies, 'sign-in expiring')).toEqual([{ event: 'sign-in expiring', signedInAt: SIGNED_IN, expiresAt: EXPIRES }]);
  });

  it('reads the date again the run after a failed read', async () => {
    const spies = silenceLogs();
    let now = new Date('2026-12-01T00:00:00.000Z');
    const ssm = ssmSignedInAt(SIGNED_IN);
    let throttled = true;
    ssm.getErrorFor = (name) => (throttled && name === env.SIGNED_IN_AT_PARAM ? rateExceeded() : undefined);
    const { handler, s3 } = setup(spotifyFetch(), { ssm, now: () => now });

    await handler({ mode: 'recent' });
    expect(sitePuts(s3)).toHaveLength(1);
    expect(events(spies, 'sign-in date unknown')).toEqual([{ event: 'sign-in date unknown', param: env.SIGNED_IN_AT_PARAM, reason: 'Rate exceeded' }]);
    expect(events(spies, 'sign-in expiring')).toEqual([]);

    throttled = false;
    now = new Date(now.getTime() + 3 * 60_000);
    await handler({ mode: 'recent' });
    expect(events(spies, 'sign-in expiring')).toHaveLength(1);
  });

  it('is unknown, and the run goes on, when SSM doesn’t answer in time (the SSM client’s TimeoutError)', async () => {
    const spies = silenceLogs();
    const ssm = ssmSignedInAt(SIGNED_IN);
    ssm.getErrorFor = (name) => (name === env.SIGNED_IN_AT_PARAM ? timedOut() : undefined);
    const { handler, s3 } = setup(spotifyFetch(), { ssm });

    await handler({ mode: 'recent' });
    expect(sitePuts(s3)).toHaveLength(1);
    expect(events(spies, 'sign-in date unknown')).toEqual([{ event: 'sign-in date unknown', param: env.SIGNED_IN_AT_PARAM, reason: timedOut().message }]);
    expect(events(spies, 'run failed')).toEqual([]);
  });

  it('is unknown, and the run goes on, when the parameter can’t be read', async () => {
    const spies = silenceLogs();
    const ssm = fakeSsm();
    ssm.getErrorFor = (name) => (name === env.SIGNED_IN_AT_PARAM ? Object.assign(new Error('User is not authorized'), { name: 'AccessDeniedException' }) : undefined);
    const { handler, s3 } = setup(spotifyFetch(), { ssm });

    await handler({ mode: 'recent' });
    expect(sitePuts(s3)).toHaveLength(1);
    expect(events(spies, 'sign-in date unknown')).toEqual([{ event: 'sign-in date unknown', param: env.SIGNED_IN_AT_PARAM, reason: 'User is not authorized' }]);
  });

  describe('when it couldn’t be read as the credentials were loaded', () => {
    /** An SSM whose sign-in date, and refresh token, fail to read while their switches are on. */
    function flakySsm() {
      const ssm = ssmSignedInAt(SIGNED_IN);
      const failing = { date: true, token: false };
      ssm.getErrorFor = (name) =>
        (failing.date && name === env.SIGNED_IN_AT_PARAM) || (failing.token && name === env.REFRESH_TOKEN_PARAM) ? rateExceeded() : undefined;
      return { ssm, failing };
    }

    it('adopts the next good read without a reload while SSM holds the same refresh token, and still sees a later sign-in', async () => {
      const spies = silenceLogs();
      let now = new Date('2026-12-01T00:00:00.000Z');
      const { ssm, failing } = flakySsm();
      const { handler, fetch } = setup(spotifyFetch(), { ssm, now: () => now });
      await handler({ mode: 'recent' });

      failing.date = false;
      for (let run = 0; run < 2; run++) {
        now = new Date(now.getTime() + 3 * 60_000);
        await handler({ mode: 'recent' });
      }
      expect(events(spies, 'new sign-in')).toEqual([]);
      expect(events(spies, 'sign-in expiring')).toHaveLength(2);
      expect(tokenCalls(fetch)).toHaveLength(1);
      // The three at load, then the refresh token once, to adopt the date.
      expect(credentialGets(ssm).map((g) => g.Name)).toEqual([env.CLIENT_ID_PARAM, env.CLIENT_SECRET_PARAM, env.REFRESH_TOKEN_PARAM, env.REFRESH_TOKEN_PARAM]);

      // The adopted date is the one a new sign-in is compared with.
      ssm.params[env.REFRESH_TOKEN_PARAM] = 'refresh-token-after-sign-in';
      ssm.params[env.SIGNED_IN_AT_PARAM] = '2026-12-01T00:02:30.000Z';
      now = new Date(now.getTime() + 3 * 60_000);
      await handler({ mode: 'recent' });
      expect(events(spies, 'new sign-in')).toEqual([{ event: 'new sign-in', signedInAt: '2026-12-01T00:02:30.000Z' }]);
      expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN, 'refresh-token-after-sign-in']);
    });

    it('takes another refresh token in SSM as a new sign-in made while the date was unknown', async () => {
      const spies = silenceLogs();
      let now = new Date('2026-12-01T00:00:00.000Z');
      const { ssm, failing } = flakySsm();
      const { handler, fetch } = setup(spotifyFetch(), { ssm, now: () => now });
      await handler({ mode: 'recent' });

      // pnpm spotify:login while the date can't be read, and the held access token is still fresh.
      ssm.params[env.REFRESH_TOKEN_PARAM] = 'refresh-token-after-sign-in';
      ssm.params[env.SIGNED_IN_AT_PARAM] = '2026-12-01T00:00:30.000Z';
      now = new Date(now.getTime() + 3 * 60_000);
      await handler({ mode: 'recent' });
      expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN]);

      failing.date = false;
      now = new Date(now.getTime() + 3 * 60_000);
      await handler({ mode: 'recent' });
      expect(events(spies, 'new sign-in')).toEqual([{ event: 'new sign-in', signedInAt: '2026-12-01T00:00:30.000Z' }]);
      expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN, 'refresh-token-after-sign-in']);
    });

    it('keeps the date unknown, and the cached credentials, while the refresh token can’t be read either', async () => {
      const spies = silenceLogs();
      let now = new Date('2026-12-01T00:00:00.000Z');
      const { ssm, failing } = flakySsm();
      const { handler, fetch, s3 } = setup(spotifyFetch(), { ssm, now: () => now });
      await handler({ mode: 'recent' });

      failing.date = false;
      failing.token = true;
      now = new Date(now.getTime() + 3 * 60_000);
      await handler({ mode: 'recent' });
      failing.token = false;
      for (let run = 0; run < 2; run++) {
        now = new Date(now.getTime() + 3 * 60_000);
        await handler({ mode: 'recent' });
      }

      expect(events(spies, 'run failed')).toEqual([]);
      expect(events(spies, 'new sign-in')).toEqual([]);
      expect(tokenCalls(fetch)).toHaveLength(1);
      // The three at load, the failed check, then the check that adopts the date; nothing on the last run.
      expect(credentialGets(ssm).filter((g) => g.Name === env.REFRESH_TOKEN_PARAM)).toHaveLength(3);
      expect(sitePuts(s3)).toHaveLength(1);
    });
  });

  it('stops warning once a new sign-in is picked up', async () => {
    const spies = silenceLogs();
    let now = new Date('2026-12-01T00:00:00.000Z');
    let refuse = false;
    const fetch = spotifyFetch({
      token: (init, url) => (refuse ? jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400) : tokenOk()(init, url)),
    });
    const { handler, ssm } = setup(fetch, { ssm: ssmSignedInAt(SIGNED_IN), now: () => now });
    await handler({ mode: 'recent' });

    now = new Date('2026-12-01T02:00:00.000Z');
    refuse = true;
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/invalid_grant/);
    // Refused runs warn too: the warning is there while the sign-in is failing.
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/unchanged/);
    expect(events(spies, 'sign-in expiring')).toHaveLength(3);

    ssm.params[env.REFRESH_TOKEN_PARAM] = 'refresh-token-after-sign-in';
    ssm.params[env.SIGNED_IN_AT_PARAM] = '2026-12-01T01:00:00.000Z';
    refuse = false;
    await handler({ mode: 'recent' });
    expect(events(spies, 'sign-in expiring')).toHaveLength(3);
  });
});

describe('a refused refresh token', () => {
  it('is not sent to Spotify again while SSM holds it, and a new one in SSM is used on the next run', async () => {
    const spies = silenceLogs();
    let now = NOW;
    let refuse = false;
    const fetch = spotifyFetch({
      token: (init, url) => (refuse ? jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400) : tokenOk()(init, url)),
    });
    const { handler, ssm, s3 } = setup(fetch, { now: () => now });
    await handler({ mode: 'recent' });

    // Two hours on, the access token has expired, and Spotify refuses the refresh token.
    now = new Date(NOW.getTime() + 2 * 60 * 60_000);
    refuse = true;
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/invalid_grant/);
    expect(tokenCalls(fetch)).toHaveLength(2);

    // While SSM still holds it: the sign-in date and the refresh token from SSM, and nothing sent to Spotify at all.
    const fetched = fetch.mock.calls.length;
    const read = ssm.gets.length;
    const puts = s3.puts.length;
    for (let run = 1; run <= 2; run++) {
      now = new Date(now.getTime() + 3 * 60_000);
      await expect(handler({ mode: 'recent' })).rejects.toThrow(/refused the refresh token in SSM \(invalid_grant\), and it is unchanged: sign in again with pnpm spotify:login/);
      expect(fetch.mock.calls.length).toBe(fetched);
      expect(ssm.gets.slice(read)).toEqual(
        Array.from({ length: run }, () => [{ Name: env.SIGNED_IN_AT_PARAM }, { Name: env.REFRESH_TOKEN_PARAM, WithDecryption: true }]).flat(),
      );
    }
    expect(s3.puts.length).toBe(puts);
    expect(events(spies, 'run failed')).toHaveLength(3);

    // A new sign-in: the next run loads it and trades it.
    ssm.params[env.REFRESH_TOKEN_PARAM] = 'refresh-token-after-sign-in';
    refuse = false;
    await handler({ mode: 'recent' });
    expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN, REFRESH_TOKEN, 'refresh-token-after-sign-in']);

    // And it's cached again: the run after reads only the sign-in date from SSM.
    const loaded = ssm.gets.length;
    await handler({ mode: 'recent' });
    expect(ssm.gets.slice(loaded)).toEqual([{ Name: env.SIGNED_IN_AT_PARAM }]);
  });

  it('fails every run after it, each minute, with nothing playing and nothing more asked of Spotify', async () => {
    const spies = silenceLogs();
    let now = NOW;
    const fetch = spotifyFetch({ token: () => jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400) });
    const { handler } = setup(fetch, { now: () => now });
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/invalid_grant/);

    for (let run = 1; run <= 10; run++) {
      now = new Date(NOW.getTime() + run * 60_000);
      await expect(handler({ mode: 'recent' }), now.toISOString()).rejects.toThrow(/refused the refresh token in SSM/);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(events(spies, 'run failed')).toHaveLength(11);
  });

  it('is tried again after a new sign-in date, even when SSM holds the same token string', async () => {
    silenceLogs();
    let refuse = true;
    const fetch = spotifyFetch({
      token: (init, url) => (refuse ? jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400) : tokenOk()(init, url)),
    });
    const { handler, ssm } = setup(fetch);
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/invalid_grant/);

    // A failed read of the date changes nothing: the token is still the refused one.
    ssm.getErrorFor = (name) => (name === env.SIGNED_IN_AT_PARAM ? new Error('throttled') : undefined);
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/refused the refresh token in SSM/);
    ssm.getErrorFor = undefined;
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/refused the refresh token in SSM/);
    expect(tokenCalls(fetch)).toHaveLength(1);

    // pnpm spotify:login again, and SSM happens to hold the same token string: the new sign-in is tried.
    ssm.params[env.SIGNED_IN_AT_PARAM] = '2026-11-30T23:00:00.000Z';
    refuse = false;
    await handler({ mode: 'recent' });
    expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN, REFRESH_TOKEN]);
  });

  it('is not tried again on the first good read of a date that was unknown when it was refused', async () => {
    const spies = silenceLogs();
    let refuse = true;
    const fetch = spotifyFetch({
      token: (init, url) => (refuse ? jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400) : tokenOk()(init, url)),
    });
    const { handler, ssm } = setup(fetch);
    ssm.getErrorFor = (name) => (name === env.SIGNED_IN_AT_PARAM ? rateExceeded() : undefined);
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/invalid_grant/);

    // The date reads again: SSM still holds the refused token, so it's no new sign-in, and the date is kept.
    ssm.getErrorFor = undefined;
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/refused the refresh token in SSM/);
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/refused the refresh token in SSM/);
    expect(tokenCalls(fetch)).toHaveLength(1);
    expect(events(spies, 'new sign-in')).toEqual([]);

    // So a later sign-in date is still a new sign-in, even with the same token string.
    ssm.params[env.SIGNED_IN_AT_PARAM] = '2026-11-30T23:00:00.000Z';
    refuse = false;
    await handler({ mode: 'recent' });
    expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN, REFRESH_TOKEN]);
  });

  it('is replaced by a new refresh token signed in while the date was unknown', async () => {
    silenceLogs();
    let refuse = true;
    const fetch = spotifyFetch({
      token: (init, url) => (refuse ? jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400) : tokenOk()(init, url)),
    });
    const { handler, ssm } = setup(fetch);
    ssm.getErrorFor = (name) => (name === env.SIGNED_IN_AT_PARAM ? rateExceeded() : undefined);
    await expect(handler({ mode: 'recent' })).rejects.toThrow(/invalid_grant/);

    ssm.params[env.REFRESH_TOKEN_PARAM] = 'refresh-token-after-sign-in';
    ssm.params[env.SIGNED_IN_AT_PARAM] = '2026-12-01T00:10:00.000Z';
    ssm.getErrorFor = undefined;
    refuse = false;
    await handler({ mode: 'recent' });
    expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN, 'refresh-token-after-sign-in']);
  });

  it('is only invalid_grant: after invalid_client, the next run asks Spotify again', async () => {
    silenceLogs();
    let reject = true;
    const fetch = spotifyFetch({
      token: (init, url) => (reject ? jsonResponse({ error: 'invalid_client', error_description: 'Invalid client' }, 401) : tokenOk()(init, url)),
    });
    const { handler } = setup(fetch);

    await expect(handler({ mode: 'recent' })).rejects.toThrow(/invalid_client/);
    reject = false;
    await handler({ mode: 'recent' });
    expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN, REFRESH_TOKEN]);
  });
});

describe('writing a rotated refresh token back', () => {
  it('writes only while SSM still holds the token traded in, read just before the write', async () => {
    silenceLogs();
    const { handler, ssm } = setup(spotifyFetch({ token: tokenOk({ refresh_token: 'refresh-token-rotated-4' }) }));

    await handler({ mode: 'recent' });

    // The three credentials, then the refresh token again before writing over it.
    expect(ssm.gets.at(-1)).toEqual({ Name: env.REFRESH_TOKEN_PARAM, WithDecryption: true });
    expect(credentialGets(ssm)).toHaveLength(4);
    expect(ssm.params[env.REFRESH_TOKEN_PARAM]).toBe('refresh-token-rotated-4');
  });

  it('leaves a new sign-in in SSM alone and uses it, when it came while the token was traded', async () => {
    const spies = silenceLogs();
    let now = NOW;
    const ssm = fakeSsm();
    const fetch = spotifyFetch({
      token: (init, url) => {
        if (new URLSearchParams(String(init?.body)).get('refresh_token') !== REFRESH_TOKEN) return tokenOk()(init, url);
        // pnpm spotify:login stores a new sign-in while Spotify answers the old one with a rotated token.
        ssm.params[env.REFRESH_TOKEN_PARAM] = 'refresh-token-after-sign-in';
        return tokenOk({ refresh_token: 'refresh-token-rotated-old-chain' })(init, url);
      },
    });
    const { handler, s3 } = setup(fetch, { ssm, now: () => now });

    await handler({ mode: 'recent' });
    expect(ssm.puts).toEqual([]);
    expect(ssm.params[env.REFRESH_TOKEN_PARAM]).toBe('refresh-token-after-sign-in');
    // The run went on with the new sign-in.
    expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN, 'refresh-token-after-sign-in']);
    expect(sitePuts(s3)).toHaveLength(1);
    expect(events(spies, 'refresh token not saved')).toEqual([{ event: 'refresh token not saved', reason: 'SSM holds a newer sign-in' }]);

    now = new Date(NOW.getTime() + 2 * 60 * 60_000);
    await handler({ mode: 'recent' });
    expect(sentRefreshTokens(fetch).at(-1)).toBe('refresh-token-after-sign-in');
    expect(ssm.puts).toEqual([]);
  });

  it('leaves a new sign-in in SSM alone and uses it, when it came before a failed write was tried again', async () => {
    silenceLogs();
    const ssm = fakeSsm();
    const fetch = spotifyFetch({
      token: (init, url) =>
        tokenOk(new URLSearchParams(String(init?.body)).get('refresh_token') === REFRESH_TOKEN ? { refresh_token: 'refresh-token-rotated-5' } : {})(init, url),
    });
    const { handler } = setup(fetch, { ssm });

    ssm.putError = new Error('ThrottlingException');
    await expect(handler({ mode: 'recent' })).rejects.toThrow('ThrottlingException');
    ssm.putError = undefined;
    ssm.params[env.REFRESH_TOKEN_PARAM] = 'refresh-token-after-sign-in';

    // The access token from the old sign-in is still fresh, but goes with it.
    await handler({ mode: 'recent' });
    expect(ssm.puts).toEqual([]);
    expect(ssm.params[env.REFRESH_TOKEN_PARAM]).toBe('refresh-token-after-sign-in');
    expect(sentRefreshTokens(fetch)).toEqual([REFRESH_TOKEN, 'refresh-token-after-sign-in']);
  });

  it('doesn’t write again when SSM already holds the rotated token (a write whose answer was lost)', async () => {
    silenceLogs();
    const { handler, ssm, fetch } = setup(spotifyFetch({ token: tokenOk({ refresh_token: 'refresh-token-rotated-6' }) }));

    ssm.putError = new Error('socket hang up');
    await expect(handler({ mode: 'recent' })).rejects.toThrow('socket hang up');
    ssm.putError = undefined;
    ssm.params[env.REFRESH_TOKEN_PARAM] = 'refresh-token-rotated-6';

    await handler({ mode: 'recent' });
    expect(ssm.puts).toEqual([]);
    // Still the instance's credentials and access token: no reload, no second refresh.
    expect(tokenCalls(fetch)).toHaveLength(1);
    expect(credentialGets(ssm)).toHaveLength(5);
  });
});

describe('secrets', () => {
  /** Whether any of the four values appears in the error or the logs. */
  function leaked(error: unknown, spies: ReturnType<typeof vi.spyOn>[]): string[] {
    const e = error as Error;
    const text = `${e?.message}\n${e?.stack}\n${String(e?.cause)}\n${logged(spies)}`;
    return SECRETS.filter((secret) => text.includes(secret));
  }

  it.each([
    // fetch itself throws, quoting what it was sent.
    ['fetch quoting its request', { recent: (init) => Promise.reject(new TypeError(`fetch failed: ${JSON.stringify(init)} ${ALL}`)) }],
    ['fetch quoting the token request, headers included', { token: (init) => Promise.reject(new TypeError(`fetch failed: ${JSON.stringify(init)} ${String(init?.body)}`)) }],
    // Spotify quotes them back in its error bodies.
    ['the token endpoint quoting them', { token: () => jsonResponse({ error: 'invalid_grant', error_description: `Bad token ${ALL}` }, 400) }],
    ['the API quoting them', { current: () => jsonResponse({ error: { status: 400, message: `Bad request ${ALL}` } }, 400) }],
  ] as [string, Answers][])('are never in a log line or a thrown message: %s', async (_name, failing) => {
    const spies = silenceLogs();
    let now = NOW;
    let answers: Answers = {};
    const fetch = spotifyFetch({
      token: (init, url) => (answers.token ?? tokenOk())(init, url),
      current: (init, url) => (answers.current ?? noContent)(init, url),
      recent: (init, url) => (answers.recent ?? (() => jsonResponse(page())))(init, url),
    });
    const { handler } = setup(fetch, { now: () => now });
    // A run that works first, so the handler holds all four values, the access token included.
    await handler({ mode: 'recent' });

    // Two hours on, so the token endpoint is called again too.
    now = new Date(NOW.getTime() + 2 * 60 * 60_000);
    answers = failing;
    const error = await handler({ mode: 'recent' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(leaked(error, spies)).toEqual([]);
    expect(logged(spies)).toContain('[redacted]');
  });

  it('are never in what a 429 logs or saves, nor on the skipped and waiting runs', async () => {
    const spies = silenceLogs();
    let now = NOW;
    let limited = false;
    // Spotify quotes them back in the reason, and even in the Retry-After of one of them.
    const quoting = (retryAfter: string) => () => jsonResponse({ error: { status: 429, message: ALL, reason: `QUOTA ${ALL}` } }, 429, { 'Retry-After': retryAfter });
    const fetch = spotifyFetch({
      current: () => (limited ? quoting(`600 ${ALL}`)() : noContent()),
      recent: () => (limited ? quoting('600')() : jsonResponse(page())),
    });
    const { handler, s3 } = setup(fetch, { now: () => now });
    await handler({ mode: 'recent' });
    now = new Date('2026-12-01T00:19:30Z');
    await handler({ mode: 'recent' });
    expect(events(spies, 'skipped')).toHaveLength(1);

    limited = true;
    now = new Date('2026-12-01T00:21:30Z');
    for (const message of [/429/, /waiting/]) {
      const error = await handler({ mode: 'recent' }).catch((e: unknown) => e);
      expect(String(error)).toMatch(message);
      expect(leaked(error, spies)).toEqual([]);
    }
    expect(events(spies, 'run failed')[0]!.reason).toMatch(/^QUOTA \[redacted\]/);
    expect(s3.objects[WAIT_PATH]).toBe('{"until":"2026-12-01T00:31:30.000Z"}');
  });

  it('are never logged on a success, a rotation or a top run', async () => {
    const spies = silenceLogs();
    const { handler } = setup(spotifyFetch({ current: () => jsonResponse(playingJson), token: tokenOk({ refresh_token: 'refresh-token-rotated-3' }) }));
    await handler({ mode: 'recent' });
    await handler({ mode: 'top' });
    expect(leaked(undefined, spies)).toEqual([]);
    expect(logged(spies)).not.toContain('refresh-token-rotated-3');
  });
});

describe('top mode', () => {
  /** A log over three months, crossing the week, month and year edges from NOW. */
  function logObjects(): Record<string, string> {
    const at = (iso: string, title: string, artist: string, album?: string): Play => ({ at: iso, title, artist, ...(album && { album }) });
    return {
      [logPath('2025-06')]: writeMonth([at('2025-06-01T00:00:00.000Z', 'Hunger Strike', 'Temple of the Dog', 'Temple of the Dog')]),
      [logPath('2026-11')]: writeMonth([
        at('2026-11-10T00:00:00.000Z', 'Black Hole Sun', 'Soundgarden', 'Superunknown'),
        at('2026-11-28T00:00:00.000Z', 'Spoonman', 'Soundgarden', 'Superunknown'),
      ]),
      [logPath('2026-12')]: writeMonth([
        at('2026-12-01T00:10:00.000Z', 'Spoonman', 'Soundgarden', 'Superunknown'),
        at('2026-12-01T00:14:00.000Z', 'Like a Stone', 'Audioslave', 'Audioslave'),
      ]),
      // Not a month file: ignored.
      [`${env.LOG_BUCKET}/plays/README.txt`]: 'not a month',
    };
  }

  it('reads every month of the log, page by page, and writes the 12 top lists with counts from it', async () => {
    silenceLogs();
    const s3 = fakeS3(logObjects());
    s3.pageSize = 2;
    const { handler, fetch, ssm } = setup(spotifyFetch(), { s3 });

    await handler({ mode: 'top' });

    expect(fetch).not.toHaveBeenCalled();
    expect(ssm.gets).toEqual([]);
    expect(s3.lists).toBe(2);
    expect(s3.gets.filter((path) => path.startsWith(`${env.LOG_BUCKET}/plays/`))).toEqual([logPath('2025-06'), logPath('2026-11'), logPath('2026-12')]);
    expect(sitePuts(s3).map((p) => p.Key).sort()).toEqual(
      ['artists', 'tracks', 'albums'].flatMap((kind) => ['week', 'month', 'year', 'all'].map((p) => `music/top-${kind}-${p}.json`)).sort(),
    );
    for (const put of sitePuts(s3)) expect(put).toMatchObject({ CacheControl: 'public, max-age=300', ContentType: 'application/json; charset=utf-8' });

    const file = (key: string) => JSON.parse(s3.objects[sitePath(key)]!);
    expect(file('music/top-artists-week.json')).toEqual({
      fetchedAt: '2026-12-01T00:18:30.000Z',
      kind: 'artists',
      period: 'week',
      items: [
        { name: 'Soundgarden', plays: 2 },
        { name: 'Audioslave', plays: 1 },
      ],
    });
    expect(file('music/top-tracks-month.json').items[0]).toEqual({ name: 'Spoonman', artist: 'Soundgarden', plays: 2 });
    expect(file('music/top-albums-year.json').items[0]).toEqual({ name: 'Superunknown', artist: 'Soundgarden', plays: 3 });
    expect(file('music/top-artists-all.json').items).toHaveLength(3);
  });

  it('writes nothing for an empty log, so the lists that are up stay up, and the run succeeds', async () => {
    const spies = silenceLogs();
    const live = '{"fetchedAt":"2026-11-30T00:00:00.000Z","kind":"artists","period":"week","items":[{"name":"Soundgarden","plays":40}]}';
    const s3 = fakeS3({ [sitePath('music/top-artists-week.json')]: live });
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'top' });
    expect(s3.puts).toEqual([]);
    expect(s3.objects[sitePath('music/top-artists-week.json')]).toBe(live);
    expect(logged(spies)).toContain('empty log, nothing written');
  });

  it('does not rewrite a list that is unchanged', async () => {
    silenceLogs();
    const s3 = fakeS3(logObjects());
    await setup(spotifyFetch(), { s3 }).handler({ mode: 'top' });
    expect(sitePuts(s3)).toHaveLength(12);

    // An hour later nothing crosses an edge, so every list is the same.
    await setup(spotifyFetch(), { s3, now: () => new Date('2026-12-01T01:18:30Z') }).handler({ mode: 'top' });
    expect(sitePuts(s3)).toHaveLength(12);
  });

  it('on a failed write, writes the other lists, then throws', async () => {
    silenceLogs();
    const s3 = fakeS3(logObjects());
    s3.putError = (path) => (path === sitePath('music/top-tracks-all.json') ? new Error('S3 is down') : undefined);

    await expect(setup(spotifyFetch(), { s3 }).handler({ mode: 'top' })).rejects.toThrow(/1 of 12 top lists failed: music\/top-tracks-all.json: S3 is down/);
    expect(sitePuts(s3)).toHaveLength(11);
  });

  it('logs a failed top run as its own event, for the alarm on top runs alone', async () => {
    const spies = silenceLogs();
    const s3 = fakeS3(logObjects());
    s3.getError = (path) => (path === logPath('2026-11') ? Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }) : undefined);
    await expect(setup(spotifyFetch(), { s3 }).handler({ mode: 'top' })).rejects.toThrow('Access Denied');

    // One line on console.error, in exactly this shape: infra/alarms.tf matches the phrase "top run failed".
    expect(spies[3]!.mock.calls).toEqual([[JSON.stringify({ event: 'top run failed', mode: 'top', error: 'Access Denied' })]]);
    expect(events(spies, 'run failed')).toEqual([]);
  });

  it('writes nothing when reading the log fails', async () => {
    silenceLogs();
    const s3 = fakeS3(logObjects());
    s3.getError = (path) => (path === logPath('2026-11') ? Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }) : undefined);
    await expect(setup(spotifyFetch(), { s3 }).handler({ mode: 'top' })).rejects.toThrow('Access Denied');
    expect(s3.puts).toEqual([]);
  });

  it('writes nothing when a month of the log is damaged', async () => {
    silenceLogs();
    const s3 = fakeS3({ ...logObjects(), [logPath('2026-11')]: '{"at":"nope"}\n' });
    await expect(setup(spotifyFetch(), { s3 }).handler({ mode: 'top' })).rejects.toThrow(/2026-11\.jsonl: Play log line 1 is not a play/);
    expect(s3.puts).toEqual([]);
  });
});

describe('modes', () => {
  it.each([[{ mode: 'weekly' }], [{}], [undefined], [null]])('rejects %j without calling anything', async (event) => {
    silenceLogs();
    const { handler, fetch, s3, ssm } = setup();

    await expect(handler(event as never)).rejects.toThrow(/mode/);
    expect(fetch).not.toHaveBeenCalled();
    expect(s3.puts).toEqual([]);
    expect(s3.gets).toEqual([]);
    expect(ssm.gets).toEqual([]);
  });
});
