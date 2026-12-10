/**
 * The play log: every track Matthew played, kept by the fetcher in its own private S3 bucket,
 * one object per calendar month (UTC), plays/YYYY-MM.jsonl, one play per line, oldest first.
 * It holds every play, skipped songs too: countedPlays picks the ones that count, which recent.json and
 * the top lists are computed from.
 *
 * Pure: no I/O and no imports beyond files.ts, so the site and a Lambda can both bundle it by
 * relative path.
 */

import type { ArtJson, Period, TopFile, TopItemJson, TopKind } from './files.ts';
import { PERIODS, TOP_KINDS } from './files.ts';

/** One play of a track. Its identity is `at`: two plays with the same `at` are one play. */
export interface Play {
  /** When it was played (ISO 8601, to the millisecond): Spotify's played_at. */
  at: string;
  title: string;
  /** The track's first artist. */
  artist: string;
  /** Absent when the track has no album name. */
  album?: string;
  /** Absent when the album has no images. */
  art?: ArtJson;
  /** The track's Spotify URI. Absent for plays that come without one. */
  uri?: string;
  /** The track's length in milliseconds. Absent when Spotify gave none, and on plays logged before it was kept. */
  lengthMs?: number;
}

/** Entries in each top list. */
export const TOP_LIMIT = 25;

/** A track this long or shorter never counts as played. */
const SHORT_TRACK_MS = 30_000;
/** Listening this long counts as a play, however long the track. */
const LONG_LISTEN_MS = 4 * 60_000;

/** The days each period looks back from now. `all` has no limit. */
export const PERIOD_DAYS: Record<Exclude<Period, 'all'>, number> = { week: 7, month: 30, year: 365 };

const DAY_MS = 24 * 60 * 60 * 1000;

/** Milliseconds since the epoch of a play's `at`, which is how plays are compared and ordered. */
function ms(play: Play): number {
  return Date.parse(play.at);
}

/** The month a play belongs to, YYYY-MM in UTC, whatever offset its `at` was written with. */
export function playMonth(at: string): string {
  const time = Date.parse(at);
  if (Number.isNaN(time)) throw new Error(`Not a timestamp: ${JSON.stringify(at)}`);
  return new Date(time).toISOString().slice(0, 7);
}

/** S3 key of the month file a play belongs to, e.g. plays/2026-12.jsonl. */
export function playsKey(at: string): string {
  return `plays/${playMonth(at)}.jsonl`;
}

/** Plays grouped by the S3 key of their month, so a run rewrites only the months that changed. */
export function groupByMonth(plays: Play[]): Map<string, Play[]> {
  const months = new Map<string, Play[]>();
  for (const play of plays) {
    const key = playsKey(play.at);
    const month = months.get(key);
    if (month) month.push(play);
    else months.set(key, [play]);
  }
  return months;
}

function isPlay(value: unknown): value is Play {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.at === 'string' &&
    !Number.isNaN(Date.parse(v.at)) &&
    typeof v.title === 'string' &&
    typeof v.artist === 'string' &&
    (v.lengthMs === undefined || typeof v.lengthMs === 'number')
  );
}

/**
 * A month's .jsonl to its plays. Blank lines are skipped. A line that isn't a play throws, so a
 * damaged month is never read as shorter than it is and then written back over.
 */
export function parseMonth(text: string): Play[] {
  const plays: Play[] = [];
  text.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`Play log line ${i + 1} is not JSON`);
    }
    if (!isPlay(value)) throw new Error(`Play log line ${i + 1} is not a play`);
    plays.push(value);
  });
  return plays;
}

/** A play with its fields in a fixed order and nothing else, so the same plays always write the same text. */
function tidy(play: Play): Play {
  return {
    at: play.at,
    title: play.title,
    artist: play.artist,
    ...(play.album !== undefined && { album: play.album }),
    ...(play.art !== undefined && { art: { thumb: play.art.thumb, full: play.art.full } }),
    ...(play.uri !== undefined && { uri: play.uri }),
    ...(play.lengthMs !== undefined && { lengthMs: play.lengthMs }),
  };
}

/** A month's plays to its .jsonl: oldest first, one play per line, each line ending in a newline. */
export function writeMonth(plays: Play[]): string {
  return [...plays]
    .sort((a, b) => ms(a) - ms(b))
    .map((play) => `${JSON.stringify(tidy(play))}\n`)
    .join('');
}

/**
 * Adds plays to a month, oldest first, by `at` with no duplicates: a play whose `at` is already
 * there is left as it was, but for its track's length, which it gains if it had none. `added` counts
 * the plays that were new and `lengths` the lengths gained, so a caller can skip writing a month that
 * gained neither.
 */
export function mergePlays(month: Play[], plays: Play[]): { plays: Play[]; added: number; lengths: number } {
  const byTime = new Map<number, Play>();
  for (const play of month) if (!byTime.has(ms(play))) byTime.set(ms(play), play);
  let added = 0;
  let lengths = 0;
  for (const play of plays) {
    const logged = byTime.get(ms(play));
    if (!logged) {
      byTime.set(ms(play), play);
      added++;
    } else if (logged.lengthMs === undefined && play.lengthMs !== undefined) {
      byTime.set(ms(play), { ...logged, lengthMs: play.lengthMs });
      lengths++;
    }
  }
  return { plays: [...byTime.values()].sort((a, b) => ms(a) - ms(b)), added, lengths };
}

/**
 * The plays that count, oldest first, from plays in any order: last.fm's rule, a track longer than 30 seconds
 * heard for half its length or 4 minutes, whichever is less. Spotify doesn't say how long a play was heard, so
 * the time since the play before it, counted or not, stands in: it can't have been heard for longer (ADR 0003).
 * Where that can't be told, for a track of unknown length or the first play, the play counts.
 */
export function countedPlays(plays: Play[]): Play[] {
  const sorted = [...plays].sort((a, b) => ms(a) - ms(b));
  return sorted.filter((play, i) => {
    if (play.lengthMs === undefined) return true;
    if (play.lengthMs <= SHORT_TRACK_MS) return false;
    const before = sorted[i - 1];
    return before === undefined || ms(play) - ms(before) >= Math.min(play.lengthMs / 2, LONG_LISTEN_MS);
  });
}

/** Compared case-insensitively, so "Héctor Lavoe" and "HÉCTOR LAVOE" are one artist. */
function fold(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/** What groups a play in a top list, or undefined when the play has no place in it (an album list and no album). */
function groupKey(play: Play, kind: TopKind): string | undefined {
  switch (kind) {
    case 'artists':
      return fold(play.artist);
    case 'tracks':
      return `${fold(play.artist)}\u0000${fold(play.title)}`;
    case 'albums':
      return play.album === undefined ? undefined : `${fold(play.artist)}\u0000${fold(play.album)}`;
  }
}

/** A group's entry as shown, spelled as its most recent play has it. */
function item(play: Play, kind: TopKind, plays: number): TopItemJson {
  switch (kind) {
    case 'artists':
      return { name: play.artist, plays };
    case 'tracks':
      return { name: play.title, artist: play.artist, plays };
    case 'albums':
      return { name: play.album!, artist: play.artist, plays };
  }
}

/**
 * One top list from the plays that count: the TOP_LIMIT most played artists, tracks or albums of the period,
 * most played first, ties by the most recent play. A period of n days holds the plays at most
 * n days before `now`, the edge included; `all` holds them all.
 */
export function topList(plays: Play[], kind: TopKind, period: Period, now: Date): TopFile {
  const from = period === 'all' ? -Infinity : now.getTime() - PERIOD_DAYS[period] * DAY_MS;
  const groups = new Map<string, { latest: Play; count: number }>();
  for (const play of plays) {
    if (ms(play) < from) continue;
    const key = groupKey(play, kind);
    if (key === undefined) continue;
    const group = groups.get(key);
    if (!group) groups.set(key, { latest: play, count: 1 });
    else {
      group.count++;
      if (ms(play) > ms(group.latest)) group.latest = play;
    }
  }
  const items = [...groups.values()]
    .sort((a, b) => b.count - a.count || ms(b.latest) - ms(a.latest))
    .slice(0, TOP_LIMIT)
    .map((g) => item(g.latest, kind, g.count));
  return { fetchedAt: now.toISOString(), kind, period, items };
}

/** Every top list from the whole log, each kind for each period: the 12 files the top run writes. */
export function topLists(plays: Play[], now: Date): TopFile[] {
  const counted = countedPlays(plays);
  return TOP_KINDS.flatMap((kind) => PERIODS.map((period) => topList(counted, kind, period, now)));
}
