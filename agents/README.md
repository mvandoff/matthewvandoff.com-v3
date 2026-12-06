# agents/

Scratch space for agents. Everything here except this README is git-ignored.

## Layout

- `mvd-<id>/`: work for one bead, named by its full ID (e.g. `mvd-pc7.2/`). Flat, no nesting by epic.
- `adhoc/YYYY-MM-DD-<slug>/`: work with no bead.

## Rules

- Put probes, throwaway scripts, raw output, drafts and notes here, never in a site folder.
- Anything worth keeping gets promoted: decisions to `docs/adr/`, specs to the bead, findings to a `bd comment`. Don't rely on files here surviving.
- No secrets live in `app/.env` any more. Scripts here that need the Spotify credentials read them from SSM Parameter Store (`/matthewvandoff-com-v3/spotify/…` in us-east-1), with a live `aws sso login`. A script that refreshes the access token must write any new refresh token back to SSM, as `app/fetcher/handler.ts` does, or the fetcher's token may stop working.
