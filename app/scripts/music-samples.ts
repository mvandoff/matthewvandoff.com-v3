/**
 * Builds sample music files (the JSON the fetcher writes to S3) from the Spotify
 * fixtures, through the real functions in src/lib/music/spotify.ts and plays.ts, so
 * they are exactly the real file format. Used by the files-source tests, the e2e
 * "real data" test and `astro dev` (see astro.config.mjs). They are never in public/,
 * so they never ship.
 *
 * Run `pnpm music:samples` after changing the mapping, the top lists or the fixtures,
 * then commit tests/fixtures/music/ (a unit test fails when they are out of date).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { RECENT_KEY, topKey } from '../src/lib/music/files.ts';
import { countedPlays, topLists } from '../src/lib/music/plays.ts';
import {
  playsFromRecentlyPlayed,
  recentFile,
  type SpotifyCurrentlyPlaying,
  type SpotifyRecentlyPlayed,
} from '../src/lib/music/spotify.ts';
import currentlyPlaying from '../tests/unit/fixtures/spotify/currently-playing-track.json' with { type: 'json' };
import recentlyPlayed from '../tests/unit/fixtures/spotify/recently-played.json' with { type: 'json' };

/**
 * Fixed, so the files only change when the functions or fixtures do: a few minutes
 * after the fixtures' newest play (2026-12-01T00:14:05Z), with Spoonman still playing.
 */
export const SAMPLE_FETCHED_AT = new Date('2026-12-01T00:20:00Z');

/**
 * All 13 files by S3 key, music/recent.json first. The play log is the fixture's eight
 * plays, which all count and are all within the last week, so every period of a kind
 * holds the same list; the playing track is first in recent.json.
 */
export function buildSamples(): Record<string, unknown> {
  const plays = playsFromRecentlyPlayed(recentlyPlayed as SpotifyRecentlyPlayed);
  const files: Record<string, unknown> = {
    [RECENT_KEY]: recentFile(currentlyPlaying as SpotifyCurrentlyPlaying, countedPlays(plays), SAMPLE_FETCHED_AT),
  };
  for (const file of topLists(plays, SAMPLE_FETCHED_AT)) files[topKey(file.kind, file.period)] = file;
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = fileURLToPath(new URL('../tests/fixtures/', import.meta.url));
  await mkdir(`${dir}music`, { recursive: true });
  for (const [key, file] of Object.entries(buildSamples())) {
    await writeFile(`${dir}${key}`, JSON.stringify(file, null, 2) + '\n');
    console.log(key);
  }
}
