import { describe, expect, it } from 'vitest';
import {
  countedPlays,
  groupByMonth,
  mergePlays,
  parseMonth,
  playMonth,
  playsKey,
  topList,
  topLists,
  TOP_LIMIT,
  writeMonth,
  type Play,
} from '../../src/lib/music/plays.ts';
import { playsFromRecentlyPlayed, type SpotifyRecentlyPlayed } from '../../src/lib/music/spotify.ts';
import recentJson from './fixtures/spotify/recently-played.json';

const recent = playsFromRecentlyPlayed(recentJson as SpotifyRecentlyPlayed);

describe('month files', () => {
  it('keys a play by its UTC month', () => {
    expect(playsKey('2026-12-06T15:04:05.123Z')).toBe('plays/2026-12.jsonl');
    expect(playMonth('2026-01-01T00:00:00.000Z')).toBe('2026-01');
  });

  it('puts plays either side of a UTC month boundary in their own month files', () => {
    expect(playsKey('2026-11-30T23:59:59.999Z')).toBe('plays/2026-11.jsonl');
    expect(playsKey('2026-12-01T00:00:00.000Z')).toBe('plays/2026-12.jsonl');
    // 01:30 on 1 December in UTC+2 is still November in UTC.
    expect(playsKey('2026-12-01T01:30:00+02:00')).toBe('plays/2026-11.jsonl');
  });

  it('groups a page of plays crossing the boundary into the months that gained plays', () => {
    const months = groupByMonth(recent);
    expect([...months.keys()]).toEqual(['plays/2026-11.jsonl', 'plays/2026-12.jsonl']);
    expect(months.get('plays/2026-11.jsonl')!.map((p) => p.at)).toEqual([
      '2026-11-30T23:41:02.091Z',
      '2026-11-30T23:45:18.660Z',
      '2026-11-30T23:52:41.250Z',
      '2026-11-30T23:56:30.000Z',
    ]);
    expect(months.get('plays/2026-12.jsonl')!.map((p) => p.at)).toEqual([
      '2026-12-01T00:00:00.000Z',
      '2026-12-01T00:05:37.003Z',
      '2026-12-01T00:10:01.877Z',
      '2026-12-01T00:14:05.412Z',
    ]);
  });

  it('throws on a timestamp it cannot read', () => {
    expect(() => playsKey('yesterday')).toThrow('Not a timestamp');
  });
});

describe('parsing and writing a month', () => {
  it('writes one play per line, oldest first, with a newline after each, and reads it back', () => {
    const text = writeMonth([...recent].reverse());
    const lines = text.split('\n');
    expect(lines).toHaveLength(9);
    expect(lines.at(-1)).toBe('');
    expect(JSON.parse(lines[0]).at).toBe('2026-11-30T23:41:02.091Z');
    expect(parseMonth(text)).toEqual(recent);
  });

  it('writes fields in a fixed order and drops unknown ones, so the same plays always give the same text', () => {
    const shuffled = { uri: 'spotify:track:x', artist: 'Audioslave', extra: 1, title: 'Set It Off', at: '2026-12-01T00:00:00.000Z' };
    expect(writeMonth([shuffled as Play])).toBe(
      '{"at":"2026-12-01T00:00:00.000Z","title":"Set It Off","artist":"Audioslave","uri":"spotify:track:x"}\n',
    );
  });

  it('writes a length when the play has one, and reads a line written without one', () => {
    const play: Play = { at: '2026-12-01T00:00:00.000Z', title: 'A', artist: 'B', uri: 'spotify:track:x', lengthMs: 184_000 };
    const line = '{"at":"2026-12-01T00:00:00.000Z","title":"A","artist":"B","uri":"spotify:track:x","lengthMs":184000}\n';
    expect(writeMonth([play])).toBe(line);
    expect(parseMonth(line)).toEqual([play]);
    const { lengthMs: _lengthMs, ...older } = play;
    expect(parseMonth(writeMonth([older]))).toEqual([older]);
  });

  it('writes an empty month as empty text, and reads empty text and blank lines as nothing', () => {
    expect(writeMonth([])).toBe('');
    expect(parseMonth('')).toEqual([]);
    expect(parseMonth('\n{"at":"2026-12-01T00:00:00.000Z","title":"A","artist":"B"}\n\n')).toHaveLength(1);
  });

  it('throws on a damaged line rather than reading the month as shorter than it is', () => {
    expect(() => parseMonth('{"at":"2026-12-01T00:00:00.000Z","title":"A","artist":"B"}\n{"at":')).toThrow('line 2 is not JSON');
    expect(() => parseMonth('{"title":"A","artist":"B"}')).toThrow('line 1 is not a play');
    expect(() => parseMonth('{"at":"2026-12-01T00:00:00.000Z","title":"A","artist":"B","lengthMs":"3:04"}')).toThrow('line 1 is not a play');
  });
});

describe('merging plays into a month', () => {
  const november = groupByMonth(recent).get('plays/2026-11.jsonl')!;

  it('adds new plays by at, oldest first, and counts them', () => {
    const { plays, added } = mergePlays(november.slice(0, 2), november.slice(1));
    expect(added).toBe(2);
    expect(plays).toEqual(november);
  });

  it('leaves the month unchanged when the same plays are merged twice', () => {
    const once = mergePlays([], november);
    const twice = mergePlays(once.plays, november);
    expect(once.added).toBe(4);
    expect(twice.added).toBe(0);
    expect(writeMonth(twice.plays)).toBe(writeMonth(once.plays));
    expect(parseMonth(writeMonth(twice.plays))).toEqual(november);
  });

  it('treats plays with the same at as one play, keeping the one already logged', () => {
    const logged = november[0];
    const sameTime = { ...logged, title: 'Something Else', at: '2026-11-30T18:41:02.091-05:00' };
    const { plays, added } = mergePlays([logged], [sameTime]);
    expect(added).toBe(0);
    expect(plays).toEqual([logged]);
  });

  it('drops a duplicate within the plays being added', () => {
    expect(mergePlays([], [november[0], november[0]])).toEqual({ plays: [november[0]], added: 1, lengths: 0 });
  });

  it('gives a logged play without a length the one it is merged with, changes nothing else, and does it once', () => {
    const { lengthMs: _lengthMs, ...older } = november[0]!;
    const respelled = { ...november[0]!, title: 'Something Else' };
    const once = mergePlays([older], [respelled]);
    expect(once).toEqual({ plays: [{ ...older, lengthMs: november[0]!.lengthMs }], added: 0, lengths: 1 });
    expect(older).not.toHaveProperty('lengthMs');
    expect(mergePlays(once.plays, [respelled])).toEqual({ ...once, lengths: 0 });
  });

  it('leaves a logged length alone, and a play without one when there is none to give', () => {
    const { lengthMs: _lengthMs, ...older } = november[0]!;
    expect(mergePlays([november[0]!], [{ ...november[0]!, lengthMs: 1 }, older])).toEqual({ plays: [november[0]], added: 0, lengths: 0 });
    expect(mergePlays([older], [older])).toEqual({ plays: [older], added: 0, lengths: 0 });
  });
});

describe('plays that count', () => {
  const START = Date.parse('2026-12-01T12:00:00.000Z');
  /** A play this many seconds after START, of a track this many seconds long (undefined: not known). */
  const play = (seconds: number, title: string, length?: number): Play => ({
    at: new Date(START + seconds * 1000).toISOString(),
    title,
    artist: 'Audioslave',
    ...(length !== undefined && { lengthMs: length * 1000 }),
  });
  const counted = (...plays: Play[]) => countedPlays(plays).map((p) => p.title);

  it('counts a play from half its track after the play before, and not a millisecond sooner', () => {
    expect(counted(play(0, 'A'), play(100, 'B', 200))).toEqual(['A', 'B']);
    expect(counted(play(0, 'A'), play(99.999, 'B', 200))).toEqual(['A']);
  });

  it('counts a track longer than 8 minutes from 4 minutes', () => {
    expect(counted(play(0, 'A'), play(240, 'B', 1200))).toEqual(['A', 'B']);
    expect(counted(play(0, 'A'), play(239.999, 'B', 1200))).toEqual(['A']);
  });

  it('never counts a track of 30 seconds or less, not even as the first play', () => {
    expect(counted(play(0, 'A'), play(600, 'B', 30))).toEqual(['A']);
    expect(counted(play(0, 'A'), play(600, 'B', 30.001))).toEqual(['A', 'B']);
    expect(counted(play(0, 'A', 30))).toEqual([]);
  });

  it('counts a play of no known length, and the first play, with none before it', () => {
    expect(counted(play(0, 'A', 200), play(1, 'B'))).toEqual(['A', 'B']);
  });

  it('measures from the play before, whether or not that one counted', () => {
    // C comes 150 s after A, the last to count, but only 75 s after B.
    expect(counted(play(0, 'A', 200), play(75, 'B', 200), play(150, 'C', 200))).toEqual(['A']);
  });

  it('measures across a month boundary', () => {
    const november: Play = { at: '2026-11-30T23:59:30.000Z', title: 'A', artist: 'Audioslave' };
    const december: Play = { at: '2026-12-01T00:00:30.000Z', title: 'B', artist: 'Audioslave', lengthMs: 200_000 };
    expect(counted(november, december)).toEqual(['A']);
  });

  it('stops counting a play when one reported late turns out to come just before it', () => {
    const logged = [play(0, 'A', 200), play(200, 'C', 200)];
    expect(counted(...logged)).toEqual(['A', 'C']);
    expect(counted(...logged, play(150, 'B', 200))).toEqual(['A', 'B']);
  });

  it('takes plays in any order, gives them oldest first, and leaves the list it was given alone', () => {
    const plays = [play(200, 'C', 200), play(0, 'A', 200), play(50, 'B', 200)];
    expect(counted(...plays)).toEqual(['A', 'C']);
    expect(plays.map((p) => p.title)).toEqual(['C', 'A', 'B']);
    expect(countedPlays([])).toEqual([]);
  });
});

describe('top lists', () => {
  const now = new Date('2026-12-01T12:00:00.000Z');
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  const play = (ago: number, title: string, artist: string, album?: string): Play => ({
    at: new Date(now.getTime() - ago).toISOString(),
    title,
    artist,
    ...(album && { album }),
  });
  const plays: Play[] = [
    play(1 * HOUR, 'Spoonman', 'Soundgarden', 'Superunknown'),
    play(2 * HOUR, 'Spoonman', 'Soundgarden', 'Superunknown'),
    play(3 * HOUR, 'Set It Off', 'Audioslave', 'Audioslave'),
    play(7 * DAY, 'Set It Off', 'Audioslave', 'Audioslave'), // the week's edge: in
    play(7 * DAY + 1, 'What You Are', 'Audioslave', 'Audioslave'), // just past it: month on
    play(30 * DAY, 'Vilde Øjne', 'SOLEIMA', 'Hærværk/Mesterværk'), // the month's edge: in
    play(30 * DAY + 1, 'Vilde Øjne', 'SOLEIMA', 'Hærværk/Mesterværk'), // just past it: year on
    play(365 * DAY, 'Right Back To It', 'Waxahatchee', 'Tigers Blood'), // the year's edge: in
    play(365 * DAY + 1, 'Right Back To It', 'Waxahatchee', 'Tigers Blood'), // just past it: all only
    play(400 * DAY, 'Right Back To It', 'Waxahatchee', 'Tigers Blood'),
  ];
  const items = (kind: 'artists' | 'tracks' | 'albums', period: 'week' | 'month' | 'year' | 'all') =>
    topList(plays, kind, period, now).items;

  it('counts artists for the week, month, year and all time, the 7, 30 and 365 day edges included', () => {
    // Soundgarden and Audioslave tie on 2 in the week; Soundgarden played last.
    expect(items('artists', 'week')).toEqual([
      { name: 'Soundgarden', plays: 2 },
      { name: 'Audioslave', plays: 2 },
    ]);
    expect(items('artists', 'month')).toEqual([
      { name: 'Audioslave', plays: 3 },
      { name: 'Soundgarden', plays: 2 },
      { name: 'SOLEIMA', plays: 1 },
    ]);
    expect(items('artists', 'year')).toEqual([
      { name: 'Audioslave', plays: 3 },
      { name: 'Soundgarden', plays: 2 },
      { name: 'SOLEIMA', plays: 2 },
      { name: 'Waxahatchee', plays: 1 },
    ]);
    // Audioslave and Waxahatchee tie on 3; Audioslave played last.
    expect(items('artists', 'all')).toEqual([
      { name: 'Audioslave', plays: 3 },
      { name: 'Waxahatchee', plays: 3 },
      { name: 'Soundgarden', plays: 2 },
      { name: 'SOLEIMA', plays: 2 },
    ]);
  });

  it('counts tracks by artist and title for each period', () => {
    expect(items('tracks', 'week')).toEqual([
      { name: 'Spoonman', artist: 'Soundgarden', plays: 2 },
      { name: 'Set It Off', artist: 'Audioslave', plays: 2 },
    ]);
    expect(items('tracks', 'month')).toEqual([
      { name: 'Spoonman', artist: 'Soundgarden', plays: 2 },
      { name: 'Set It Off', artist: 'Audioslave', plays: 2 },
      { name: 'What You Are', artist: 'Audioslave', plays: 1 },
      { name: 'Vilde Øjne', artist: 'SOLEIMA', plays: 1 },
    ]);
    expect(items('tracks', 'year')).toEqual([
      { name: 'Spoonman', artist: 'Soundgarden', plays: 2 },
      { name: 'Set It Off', artist: 'Audioslave', plays: 2 },
      { name: 'Vilde Øjne', artist: 'SOLEIMA', plays: 2 },
      { name: 'What You Are', artist: 'Audioslave', plays: 1 },
      { name: 'Right Back To It', artist: 'Waxahatchee', plays: 1 },
    ]);
    expect(items('tracks', 'all')).toEqual([
      { name: 'Right Back To It', artist: 'Waxahatchee', plays: 3 },
      { name: 'Spoonman', artist: 'Soundgarden', plays: 2 },
      { name: 'Set It Off', artist: 'Audioslave', plays: 2 },
      { name: 'Vilde Øjne', artist: 'SOLEIMA', plays: 2 },
      { name: 'What You Are', artist: 'Audioslave', plays: 1 },
    ]);
  });

  it('counts albums by artist and album for each period', () => {
    expect(items('albums', 'week')).toEqual([
      { name: 'Superunknown', artist: 'Soundgarden', plays: 2 },
      { name: 'Audioslave', artist: 'Audioslave', plays: 2 },
    ]);
    expect(items('albums', 'month')).toEqual([
      { name: 'Audioslave', artist: 'Audioslave', plays: 3 },
      { name: 'Superunknown', artist: 'Soundgarden', plays: 2 },
      { name: 'Hærværk/Mesterværk', artist: 'SOLEIMA', plays: 1 },
    ]);
    expect(items('albums', 'year')).toEqual([
      { name: 'Audioslave', artist: 'Audioslave', plays: 3 },
      { name: 'Superunknown', artist: 'Soundgarden', plays: 2 },
      { name: 'Hærværk/Mesterværk', artist: 'SOLEIMA', plays: 2 },
      { name: 'Tigers Blood', artist: 'Waxahatchee', plays: 1 },
    ]);
    expect(items('albums', 'all')).toEqual([
      { name: 'Audioslave', artist: 'Audioslave', plays: 3 },
      { name: 'Tigers Blood', artist: 'Waxahatchee', plays: 3 },
      { name: 'Superunknown', artist: 'Soundgarden', plays: 2 },
      { name: 'Hærværk/Mesterværk', artist: 'SOLEIMA', plays: 2 },
    ]);
  });

  it('makes all 12 files, each kind for each period, stamped with now', () => {
    const files = topLists(plays, now);
    expect(files.map((f) => `${f.kind}-${f.period}`)).toEqual([
      'artists-week',
      'artists-month',
      'artists-year',
      'artists-all',
      'tracks-week',
      'tracks-month',
      'tracks-year',
      'tracks-all',
      'albums-week',
      'albums-month',
      'albums-year',
      'albums-all',
    ]);
    expect(files.every((f) => f.fetchedAt === '2026-12-01T12:00:00.000Z')).toBe(true);
    expect(files[0]).toEqual(topList(plays, 'artists', 'week', now));
  });

  it('leaves the plays that do not count out of every file, judged by the play before even when it is past the edge', () => {
    const edge = [
      play(7 * DAY + 30_000, 'Set It Off', 'Audioslave', 'Audioslave'), // just past the week's edge
      { ...play(7 * DAY - 30_000, 'Spoonman', 'Soundgarden', 'Superunknown'), lengthMs: 246_000 }, // a minute later: skipped
      play(1 * HOUR, 'What You Are', 'Audioslave', 'Audioslave'),
    ];
    const files = topLists(edge, now);
    expect(JSON.stringify(files)).not.toMatch(/Spoonman|Soundgarden|Superunknown/);
    expect(files[0]!.items).toEqual([{ name: 'Audioslave', plays: 1 }]);
    expect(files.find((f) => f.kind === 'artists' && f.period === 'all')!.items).toEqual([{ name: 'Audioslave', plays: 2 }]);
  });

  it('groups names case-insensitively, shown as the most recent play spells them', () => {
    const mixed = [
      play(3 * HOUR, 'periódico de ayer', 'HÉCTOR LAVOE', 'la voz'),
      play(2 * HOUR, 'Periódico de Ayer', 'Héctor Lavoe', 'La Voz'),
      play(1 * HOUR, 'PERIÓDICO DE AYER', 'héctor lavoe', 'LA VOZ'),
      play(4 * HOUR, 'Set It Off', 'Audioslave', 'Audioslave'),
      play(5 * HOUR, 'Set It Off', 'Audioslave', 'Audioslave'),
    ];
    expect(topList(mixed, 'artists', 'week', now).items).toEqual([
      { name: 'héctor lavoe', plays: 3 },
      { name: 'Audioslave', plays: 2 },
    ]);
    expect(topList(mixed, 'tracks', 'week', now).items[0]).toEqual({ name: 'PERIÓDICO DE AYER', artist: 'héctor lavoe', plays: 3 });
    expect(topList(mixed, 'albums', 'week', now).items[0]).toEqual({ name: 'LA VOZ', artist: 'héctor lavoe', plays: 3 });
  });

  it('breaks ties by the most recent play, whatever order the plays come in', () => {
    const tied = [
      play(1 * DAY, 'B', 'Older'),
      play(2 * HOUR, 'A', 'Newer'),
      play(3 * DAY, 'B', 'Older'),
      play(5 * DAY, 'A', 'Newer'),
    ];
    const names = (list: Play[]) => topList(list, 'artists', 'week', now).items.map((i) => i.name);
    expect(names(tied)).toEqual(['Newer', 'Older']);
    expect(names([...tied].reverse())).toEqual(['Newer', 'Older']);
  });

  it('keeps tracks of the same title by different artists apart, and leaves plays with no album out of the album list', () => {
    const list = [play(HOUR, 'Intro', 'The xx'), play(2 * HOUR, 'Intro', 'M83', 'Hurry Up, We\'re Dreaming')];
    expect(topList(list, 'tracks', 'week', now).items).toHaveLength(2);
    expect(topList(list, 'albums', 'week', now).items).toEqual([{ name: 'Hurry Up, We\'re Dreaming', artist: 'M83', plays: 1 }]);
  });

  it('keeps the 25 most played', () => {
    expect(TOP_LIMIT).toBe(25);
    const many = Array.from({ length: 30 }, (_, i) =>
      Array.from({ length: 30 - i }, (_, j) => play((i * 30 + j + 1) * 60_000, 'Song', `Artist ${i}`)),
    ).flat();
    const list = topList(many, 'artists', 'all', now).items;
    expect(list).toHaveLength(25);
    expect(list[0]).toEqual({ name: 'Artist 0', plays: 30 });
    expect(list.at(-1)).toEqual({ name: 'Artist 24', plays: 6 });
  });

  it('gives empty lists for an empty log', () => {
    expect(topLists([], now).every((f) => f.items.length === 0)).toBe(true);
  });
});
