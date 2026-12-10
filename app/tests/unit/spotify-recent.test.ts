import { describe, expect, it } from 'vitest';
import type { Play } from '../../src/lib/music/plays.ts';
import {
  playingTrack,
  playsFromRecentlyPlayed,
  recentFile,
  RECENT_LIMIT,
  type SpotifyCurrentlyPlaying,
  type SpotifyRecentlyPlayed,
} from '../../src/lib/music/spotify.ts';
import adJson from './fixtures/spotify/currently-playing-ad.json';
import episodeJson from './fixtures/spotify/currently-playing-episode.json';
import pausedJson from './fixtures/spotify/currently-playing-paused.json';
import trackJson from './fixtures/spotify/currently-playing-track.json';
import recentJson from './fixtures/spotify/recently-played.json';

// JSON imports widen string literals such as "track" to string, so name the types they stand for.
const playing = trackJson as SpotifyCurrentlyPlaying;
const paused = pausedJson as SpotifyCurrentlyPlaying;
const episode = episodeJson as SpotifyCurrentlyPlaying;
const ad = adJson as SpotifyCurrentlyPlaying;
const recent = recentJson as SpotifyRecentlyPlayed;

const fetchedAt = new Date('2026-12-01T00:18:30Z');

const SPOONMAN_ART = {
  thumb: 'https://i.scdn.co/image/ab67616d00001e025124ed45a94033830b320500',
  full: 'https://i.scdn.co/image/ab67616d0000b2735124ed45a94033830b320500',
};

describe('plays from recently-played', () => {
  const plays = playsFromRecentlyPlayed(recent);

  it('maps each track to a play, oldest first, taking played_at as it is', () => {
    expect(plays).toHaveLength(8);
    expect(plays.map((p) => p.at)).toEqual(recent.items.map((i) => i.played_at).reverse());
    expect(plays.at(-1)).toEqual({
      at: '2026-12-01T00:14:05.412Z',
      title: 'Spoonman',
      artist: 'Soundgarden',
      album: 'Superunknown (20th Anniversary)',
      art: SPOONMAN_ART,
      uri: recent.items[0].track!.uri,
      lengthMs: 246_373,
    });
  });

  it('leaves the length out when Spotify gives none', () => {
    for (const duration_ms of [undefined, null, 0]) {
      const item = { ...recent.items[0]!, track: { ...recent.items[0]!.track!, duration_ms } };
      expect(playsFromRecentlyPlayed({ items: [item] as SpotifyRecentlyPlayed['items'] })[0]).not.toHaveProperty('lengthMs');
    }
  });

  it('takes the first artist of a track with two', () => {
    const waxahatchee = plays.find((p) => p.title === 'Right Back To It');
    expect(waxahatchee?.artist).toBe('Waxahatchee');
  });

  it('leaves art out for an album with no images', () => {
    const remix = plays.find((p) => p.title.startsWith('Liquid Spirit'))!;
    expect(remix).not.toHaveProperty('art');
    expect(remix.album).toBe('Liquid Spirit (Claptone Remixes)');
  });

  it('passes non-ASCII names through untouched', () => {
    expect(plays.map((p) => [p.title, p.artist])).toContainEqual(['Vilde Øjne', 'SOLEIMA']);
    expect(plays.map((p) => p.album)).toContain('Hærværk/Mesterværk');
  });

  it('skips an episode that turns up in the list', () => {
    const withEpisode: SpotifyRecentlyPlayed = {
      items: [{ track: episode.item, played_at: '2026-12-01T00:20:00.000Z' }, ...recent.items],
    };
    expect(playsFromRecentlyPlayed(withEpisode)).toEqual(plays);
  });

  it('maps an empty page to no plays', () => {
    expect(playsFromRecentlyPlayed({ items: [] })).toEqual([]);
  });
});

describe('album art', () => {
  const image = (size: number) => ({ url: `https://i.scdn.co/image/${size}`, height: size, width: size });
  const art = (images: ReturnType<typeof image>[]) => {
    const item = { ...recent.items[0], track: { ...recent.items[0].track!, album: { name: 'A', images } } };
    return playsFromRecentlyPlayed({ items: [item] as SpotifyRecentlyPlayed['items'] })[0].art;
  };

  it('keeps the 300px image as the thumbnail and the largest as the full size, in any order', () => {
    expect(art([image(64), image(640), image(300)])).toEqual({
      thumb: 'https://i.scdn.co/image/300',
      full: 'https://i.scdn.co/image/640',
    });
  });

  it('without a 300px image, takes the smallest one bigger, else the largest', () => {
    expect(art([image(64), image(500), image(1000)])?.thumb).toBe('https://i.scdn.co/image/500');
    expect(art([image(64), image(200)])).toEqual({ thumb: 'https://i.scdn.co/image/200', full: 'https://i.scdn.co/image/200' });
  });

  it('takes the first image for both when no image gives a size, as Spotify lists them widest first', () => {
    const unsized = (name: string) => ({ url: `https://i.scdn.co/image/${name}`, height: null, width: null });
    expect(art([unsized('widest'), unsized('middle'), unsized('smallest')] as never)).toEqual({
      thumb: 'https://i.scdn.co/image/widest',
      full: 'https://i.scdn.co/image/widest',
    });
  });
});

describe('playing track', () => {
  it('is the item when a track is playing', () => {
    expect(playingTrack(playing)?.name).toBe('Spoonman');
  });

  it('is null when nothing is playing (HTTP 204, no body), when paused, for an episode and for an ad', () => {
    expect(playingTrack(null)).toBeNull();
    expect(playingTrack(paused)).toBeNull();
    expect(playingTrack(episode)).toBeNull();
    expect(playingTrack(ad)).toBeNull();
  });
});

describe('recent file', () => {
  const plays = playsFromRecentlyPlayed(recent);

  it('puts the playing track first, with a null start time, and does not repeat it as the newest play', () => {
    const file = recentFile(playing, plays, fetchedAt);
    expect(file.fetchedAt).toBe('2026-12-01T00:18:30.000Z');
    expect(file.tracks[0]).toEqual({
      track: { title: 'Spoonman', artist: 'Soundgarden', album: 'Superunknown (20th Anniversary)', art: SPOONMAN_ART },
      playing: true,
      at: null,
    });
    // The newest play is the same Spoonman, so the next entry is the play before it.
    expect(file.tracks[1]).toMatchObject({ track: { title: 'Set It Off' }, playing: false, at: '2026-12-01T00:10:01.877Z' });
    expect(file.tracks.filter((t) => t.track.title === 'Spoonman')).toHaveLength(1);
    expect(file.tracks).toHaveLength(8);
  });

  it('keeps the newest play when the playing track is a different one', () => {
    const other = { ...playing, item: { ...playing.item!, uri: 'spotify:track:other', name: 'Black Hole Sun' } } as SpotifyCurrentlyPlaying;
    const file = recentFile(other, plays, fetchedAt);
    expect(file.tracks.map((t) => t.track.title).slice(0, 2)).toEqual(['Black Hole Sun', 'Spoonman']);
    expect(file.tracks).toHaveLength(9);
  });

  it('matches the playing track to the newest play by artist and title, ignoring case, when a play has no URI', () => {
    const [newest, ...rest] = [...plays].reverse();
    const { uri: _uri, ...noUri } = newest;
    const shouted = { ...noUri, title: 'SPOONMAN', artist: 'soundgarden' };
    const file = recentFile(playing, [shouted, ...rest], fetchedAt);
    expect(file.tracks.map((t) => t.track.title).slice(0, 2)).toEqual(['Spoonman', 'Set It Off']);
  });

  it('does not repeat a relinked playing track: a different URI, but the same artist and title', () => {
    const relinked = { ...playing, item: { ...playing.item!, uri: 'spotify:track:relinked' } } as SpotifyCurrentlyPlaying;
    const file = recentFile(relinked, plays, fetchedAt);
    expect(file.tracks.map((t) => t.track.title).slice(0, 2)).toEqual(['Spoonman', 'Set It Off']);
    expect(file.tracks).toHaveLength(8);
  });

  it('lists only plays, newest first and none flagged, when nothing is playing, paused, an episode or an ad', () => {
    for (const current of [null, paused, episode, ad]) {
      const file = recentFile(current, plays, fetchedAt);
      expect(file.tracks).toHaveLength(8);
      expect(file.tracks.some((t) => t.playing)).toBe(false);
      expect(file.tracks[0]).toMatchObject({ track: { title: 'Spoonman' }, at: '2026-12-01T00:14:05.412Z' });
    }
  });

  it('ignores an episode: the file is the same as with nothing playing', () => {
    expect(recentFile(episode, plays, fetchedAt)).toEqual(recentFile(null, plays, fetchedAt));
  });

  it('holds 25 entries at most, the playing track included, dropping the oldest plays', () => {
    expect(RECENT_LIMIT).toBe(25);
    const many: Play[] = Array.from({ length: 40 }, (_, i) => ({
      at: new Date(Date.UTC(2026, 10, 30, 12, i)).toISOString(),
      title: `Track ${i}`,
      artist: 'Audioslave',
    }));
    const withPlaying = recentFile(playing, many, fetchedAt);
    expect(withPlaying.tracks).toHaveLength(25);
    expect(withPlaying.tracks[0].playing).toBe(true);
    expect(withPlaying.tracks[1].track.title).toBe('Track 39');
    expect(withPlaying.tracks.at(-1)?.track.title).toBe('Track 16');
    const without = recentFile(null, many, fetchedAt);
    expect(without.tracks).toHaveLength(25);
    expect(without.tracks.at(-1)?.track.title).toBe('Track 15');
  });

  it('takes plays in any order', () => {
    expect(recentFile(playing, [...plays].reverse(), fetchedAt)).toEqual(recentFile(playing, plays, fetchedAt));
  });

  it('carries no URI or length into the file, whose shape files.ts fixes', () => {
    for (const t of recentFile(playing, plays, fetchedAt).tracks) {
      expect(t.track).not.toHaveProperty('uri');
      expect(t.track).not.toHaveProperty('lengthMs');
    }
  });

  it('gives the same tracks at any fetch time, so the fetcher can skip unchanged writes', () => {
    const later = recentFile(playing, plays, new Date('2026-12-01T00:19:30Z'));
    expect(later.tracks).toEqual(recentFile(playing, plays, fetchedAt).tracks);
  });

  it('is an empty list with no plays and nothing playing', () => {
    expect(recentFile(null, [], fetchedAt)).toEqual({ fetchedAt: '2026-12-01T00:18:30.000Z', tracks: [] });
  });
});
