/**
 * The play log: every track Matthew played, kept by the fetcher in its own private S3 bucket,
 * one object per calendar month (UTC), plays/YYYY-MM.jsonl, one play per line, oldest first.
 * The top lists are computed from it.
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
}

/** Entries in each top list. */
export const TOP_LIMIT = 25;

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

/** Plays grouped by the S3 key of their month, so a run rewrites only the months that gained plays. */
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
    typeof v.artist === 'string'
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
 * there is left as it was. `added` counts the plays that were new, so a caller can skip writing a
 * month that gained none.
 */
export function mergePlays(month: Play[], plays: Play[]): { plays: Play[]; added: number } {
  const byTime = new Map<number, Play>();
  for (const play of month) if (!byTime.has(ms(play))) byTime.set(ms(play), play);
  let added = 0;
  for (const play of plays) {
    if (byTime.has(ms(play))) continue;
    byTime.set(ms(play), play);
    added++;
  }
  return { plays: [...byTime.values()].sort((a, b) => ms(a) - ms(b)), added };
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
 * One top list from the log: the TOP_LIMIT most played artists, tracks or albums of the period,
 * most played first, ties by the most recent play. A period of n days holds the plays at most
 * n days before `now`, the edge included; `all` holds every play.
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

/** Every top list, each kind for each period: the 12 files the top run writes. */
export function topLists(plays: Play[], now: Date): TopFile[] {
  return TOP_KINDS.flatMap((kind) => PERIODS.map((period) => topList(plays, kind, period, now)));
}
