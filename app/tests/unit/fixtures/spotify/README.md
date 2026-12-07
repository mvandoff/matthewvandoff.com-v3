# Spotify fixtures

Written by hand from Spotify's Web API reference, not captured from the API. The shapes follow the
reference's response schemas for the two endpoints the fetcher reads; the IDs and timestamps are
made up, and the tracks are ones Matthew plays. The image URLs are real: each album's and the
show's art on Spotify's CDN, taken from its public open.spotify.com page, so the sample music files
built from these (`pnpm music:samples`) show real art in `astro dev`. The reference's deprecated
fields (`available_markets`, `popularity`, `preview_url`, `linked_from`) are left out.

- `currently-playing-track.json`: GET /v1/me/player/currently-playing, a track playing.
- `currently-playing-paused.json`: the same track, paused (`is_playing: false`).
- `currently-playing-episode.json`: a podcast episode playing, as answered when asked with
  `additional_types=episode`. Without it, `item` is null.
- `currently-playing-ad.json`: an ad playing, `item` null.
- `recently-played.json`: GET /v1/me/player/recently-played, a page of eight plays, newest first.
  The newest is the track in `currently-playing-track.json`; the plays cross the UTC month boundary
  at 2026-12-01T00:00:00Z; one album has no images; two tracks have a second artist.

Nothing playing is HTTP 204 with no body, so it has no file: the fetcher passes `null`, and the
tests do too.

References:

- https://developer.spotify.com/documentation/web-api/reference/get-the-users-currently-playing-track
- https://developer.spotify.com/documentation/web-api/reference/get-recently-played
