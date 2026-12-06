# Music from Spotify and our own play log

On 2026-12-01 last.fm made every read method of its API Pro-only, and the fetcher of ADR 0002 failed on every run from then on. All of Matthew's listening is on Spotify, so the fetcher now reads Spotify directly and keeps its own log of his plays, and the top lists are computed from that log. ADR 0002's frame stands: one Lambda on two schedules (recent every minute, top every 6 hours) writing the same 13 files to the site bucket, each only when its content changed, with the last good file left up on failure. The files' shapes didn't change, so the site's behaviour didn't either; only the Terminal's source label changed, from last.fm to Spotify. The Lambda keeps its last.fm-era name, `matthewvandoff-com-v3-lastfm-fetcher`: renaming it would replace the function, its role, log group and schedules for no gain.

Spotify has no webhooks, so the fetcher polls two endpoints: currently-playing for the track playing now, and recently-played for the last 50 plays. Every recent run asks for all 50, with no `after` cursor, and merges them into the log by `played_at`, a play's identity. So a play Spotify reports late is still kept, and a play is never logged twice. With a run a minute and 50 plays a page, none is missed while the fetcher runs; an outage longer than 50 plays loses the plays before them. Only tracks count: podcast episodes and ads are skipped.

## The play log

The log lives in its own private bucket, `matthewvandoff-com-v3-plays`, not the site bucket: CloudFront serves every key of the site bucket, and the deploy's `aws s3 sync --delete` removes keys it doesn't know. It holds one object per calendar month (UTC), `plays/YYYY-MM.jsonl`, one play per line, oldest first. A run rewrites only the months that gained plays.

- **Versioned**, so a bad write can be undone. Every new play rewrites its month, so old versions expire after 30 days, but each month keeps its newest 10 old versions whatever their age.
- **Conditional writes.** A month is written with the ETag it was read with (`IfMatch`, or `IfNoneMatch` for a new month), so a second writer, such as the planned history backfill script, can't be overwritten silently. The losing write fails and the next run tries again.
- **No time limit.** Spotify's Developer Terms (v10, IV.3.1.1) restrict storing Spotify Content beyond what an app needs and say not to keep it indefinitely. Matthew knows and accepts that for a one-user app showing his own listening: the all-time list needs all of it.
- **Top lists from names.** Week, month, year and all time are the last 7, 30 and 365 days and everything, each the 25 most played, ties going to the most recent play. Artists, tracks and albums are grouped by name, case-insensitively, not by Spotify ID, because the extended streaming history export, which a planned backfill (`mvd-spotify-fetcher.backfill`) would load for the years before the switch, gives the artist and album as names only. Until a backfill runs, the year and all-time lists hold only what the log has, which starts at the switch. A top run over an empty log writes nothing, so the lists that are up stay up until the first play is logged.

## Credentials

`pnpm spotify:login` signs Matthew in and writes the client ID, client secret and refresh token to SSM Parameter Store, under `/matthewvandoff-com-v3/spotify/`. Terraform refers to them by name and never manages them, so no secret lands in its state. The Lambda trades the refresh token for an access token and writes back any new refresh token Spotify returns. Spotify's refresh tokens expire 6 months after sign-in (Spotify, 2026-06-18), so `pnpm spotify:login` has to be run again about every 6 months; bead `mvd-spotify-token-expiry` covers a warning before that. The Spotify app is in Development Mode, which needs Matthew's Premium account.

## Considered options

- **Paying for last.fm Pro.** Nothing else would change, but it is a subscription to read back data that starts on Spotify anyway, and it keeps a third party between Spotify and the site, the dependency that just broke.
- **ListenBrainz.** Free and open, with an importer that reads Spotify's recently-played. It would also have held the history and computed the counts, so there would be no play log of our own and no question about Spotify's storage terms. But it reads the same endpoint the fetcher can read itself, so it would put a third party between Spotify and the site again, the kind of dependency that just broke, without adding data.
- **Spotify's own top endpoints** (`/v1/me/top/artists` and `/tracks`). They give no play counts and no albums, and their periods (about 4 weeks, 6 months and a year) don't match the Terminal's week, month, year and all time. Computing the lists from our own log gives all four.
