/**
 * Spotify mapping: pure functions from Spotify Web API responses to plays (plays.ts) and to the
 * recent tracks file (files.ts). No I/O and no imports beyond files.ts and plays.ts, so the site
 * and a Lambda can both bundle it by relative path.
 *
 * Endpoints read:
 *   GET /v1/me/player/currently-playing   the playing item; HTTP 204 with no body when nothing is
 *   GET /v1/me/player/recently-played     up to 50 plays, newest first; tracks only
 *
 * Only tracks count. Podcast episodes and ads are skipped wherever they turn up.
 *
 * Also when a sign-in expires (signInExpiry), for the fetcher's warning and the sign-in script.
 */

import type { ArtJson, PlayedTrackJson, RecentFile, TrackJson } from './files.ts';
import type { Play } from './plays.ts';

/** An image of an album (fields we read). Spotify sends album art at 640, 300 and 64px. */
export interface SpotifyImage {
  url: string;
  height: number | null;
  width: number | null;
}

/** A track object (fields we read). */
export interface SpotifyTrack {
  type: 'track';
  name: string;
  uri: string;
  artists: { name: string }[];
  album: { name: string; images: SpotifyImage[] };
  duration_ms?: number | null;
}

/** A podcast episode, which we skip. */
export interface SpotifyEpisode {
  type: 'episode';
  name: string;
  uri: string;
}

/** GET /v1/me/player/currently-playing, when it answers 200 (fields we read). */
export interface SpotifyCurrentlyPlaying {
  is_playing: boolean;
  currently_playing_type: 'track' | 'episode' | 'ad' | 'unknown';
  /** Null for an ad, and for an episode unless asked for with additional_types=episode. */
  item: SpotifyTrack | SpotifyEpisode | null;
}

/** GET /v1/me/player/recently-played (fields we read). Newest first. */
export interface SpotifyRecentlyPlayed {
  items: {
    /** Spotify documents a track here; anything else is skipped. */
    track: SpotifyTrack | SpotifyEpisode | null;
    /** ISO 8601, to the millisecond. */
    played_at: string;
  }[];
}

/** Entries in the recent tracks file, the playing track included. */
export const RECENT_LIMIT = 25;

/** The width of the thumbnail kept: 300px, enough for a sharp thumbnail at 2x. */
const THUMB_SIZE = 300;

function isTrack(item: SpotifyTrack | SpotifyEpisode | null | undefined): item is SpotifyTrack {
  return item?.type === 'track';
}

/**
 * Album art: the 300px image as the thumbnail and the largest as the full size, or undefined when
 * there are no images. When no image gives a size, the first is taken for both: Spotify lists
 * images widest first.
 */
function albumArt(images: SpotifyImage[] | undefined): ArtJson | undefined {
  const usable = (images ?? []).filter((i) => i.url);
  if (usable.length === 0) return undefined;
  const size = (i: SpotifyImage) => i.width ?? i.height ?? 0;
  if (usable.every((i) => size(i) === 0)) return { thumb: usable[0]!.url, full: usable[0]!.url };
  const bySize = [...usable].sort((a, b) => size(a) - size(b));
  const largest = bySize.at(-1)!;
  // Without a 300px image, the smallest one at least that big, else the largest there is.
  const thumb = bySize.find((i) => size(i) === THUMB_SIZE) ?? bySize.find((i) => size(i) >= THUMB_SIZE) ?? largest;
  return { thumb: thumb.url, full: largest.url };
}

/** The parts of a track that a play and the recent file share. */
function trackFields(track: SpotifyTrack): TrackJson {
  const art = albumArt(track.album?.images);
  return {
    title: track.name,
    artist: track.artists?.[0]?.name ?? '',
    ...(track.album?.name && { album: track.album.name }),
    ...(art && { art }),
  };
}

/** A track played at `at` to a play. */
function toPlay(track: SpotifyTrack, at: string): Play {
  return { at, ...trackFields(track), ...(track.uri && { uri: track.uri }), ...(track.duration_ms && { lengthMs: track.duration_ms }) };
}

/** recently-played to plays, oldest first as the log keeps them. Episodes are skipped. */
export function playsFromRecentlyPlayed(res: SpotifyRecentlyPlayed): Play[] {
  return res.items
    .filter((i) => isTrack(i.track))
    .map((i) => toPlay(i.track as SpotifyTrack, i.played_at))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/**
 * The track playing right now, or null: when currently-playing answered 204 (pass null), when it
 * is paused, or when what's playing is an episode or an ad.
 */
export function playingTrack(res: SpotifyCurrentlyPlaying | null): SpotifyTrack | null {
  if (!res || !res.is_playing || res.currently_playing_type !== 'track') return null;
  return isTrack(res.item) ? res.item : null;
}

/**
 * Whether a play is of the given track: the same URI, or the same artist and title ignoring case.
 * Either is enough: currently-playing can answer with a relinked track whose URI differs from the
 * one recently-played logged for the same song.
 */
function sameTrack(play: Play, track: SpotifyTrack): boolean {
  if (play.uri && play.uri === track.uri) return true;
  const fold = (s: string) => s.normalize('NFC').toLowerCase();
  return fold(play.title) === fold(track.name) && fold(play.artist) === fold(track.artists?.[0]?.name ?? '');
}

/**
 * The recent tracks file: the playing track first (playing: true, at: null), then the newest
 * plays, `limit` entries in all. The playing track isn't repeated as the newest play when that
 * play is the same track. `plays` are those that count (countedPlays in plays.ts), in any order, and
 * need hold only the newest `limit`.
 */
export function recentFile(
  current: SpotifyCurrentlyPlaying | null,
  plays: Play[],
  fetchedAt: Date,
  limit: number = RECENT_LIMIT,
): RecentFile {
  const playing = playingTrack(current);
  const newest = [...plays].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (playing && newest[0] && sameTrack(newest[0], playing)) newest.shift();
  const tracks: PlayedTrackJson[] = [
    ...(playing ? [{ track: trackFields(playing), playing: true, at: null }] : []),
    ...newest.map((p) => ({
      track: { title: p.title, artist: p.artist, ...(p.album && { album: p.album }), ...(p.art && { art: p.art }) },
      playing: false,
      at: p.at,
    })),
  ];
  return { fetchedAt: fetchedAt.toISOString(), tracks: tracks.slice(0, limit) };
}

/** Spotify's refresh tokens die this many months after the sign-in; refreshing doesn't extend them. */
export const SIGN_IN_MONTHS = 6;

/**
 * When a sign-in's refresh token dies: SIGN_IN_MONTHS after the sign-in, at the same time of day, on the
 * last day of the month when that month is too short for the day (a sign-in on Aug 31 dies on Feb 28 or 29).
 */
export function signInExpiry(signedInAt: Date): Date {
  const at = new Date(signedInAt);
  const day = at.getUTCDate();
  at.setUTCDate(1);
  at.setUTCMonth(at.getUTCMonth() + SIGN_IN_MONTHS);
  const lastDay = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();
  at.setUTCDate(Math.min(day, lastDay));
  return at;
}
