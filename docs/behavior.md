# Behavior: local favorite transfers and external requests

## Favorite batch API

- `POST /api/favorites` with `action: "import"` accepts 1-1000 positive integer beatmapset IDs.
- An optional `profileId` pins the operation to an existing profile; otherwise the request's active profile is used.
- Duplicate IDs in a batch and IDs already in the target list are ignored.
- IDs and their metadata jobs are committed locally in the same transaction. The handler makes no outbound request and does not wait for osu!, GitHub, Google or any other service.
- IDs without complete cached details are inserted into a durable, deduplicated SQLite metadata queue.
- The endpoint returns the added count, resulting favorite IDs, and pending/failed metadata counts.
- Single favorite additions follow the same local-write-and-enqueue behavior. Removals do not contact external services.

## Metadata queue

- One worker claims one due job at a time and fetches its beatmapset metadata.
- Jobs survive restarts. A job interrupted while processing returns to pending on the next database open.
- On startup, existing favorites are scanned so pre-queue or newly shared favorites are not missed.
- Successful metadata is saved before its queue row is removed.
- Transient failures retry with capped exponential backoff; a confirmed missing beatmapset is marked failed.
- Duplicate enqueue attempts do not create duplicate jobs.

## Outbound HTTP

- Every request the app makes to osu! goes through `OsuWeb`'s `RequestGate`: one at a time, each starting at least a second after the last, and each manually followed redirect hop takes a turn of its own. A 429 pauses later requests according to `Retry-After` (bounded to five minutes, or one minute when absent/invalid).
- The gate does not blindly replay arbitrary requests. Callers retain responsibility for safe retries.
- GitHub Pages, Google Drive, the updater and data.ppy.sh each have their own client and never wait behind osu!, so a long upload or download can't hold up a lookup. Browser-native external image/audio/iframe loads and build-time scripts are not controlled by the app.

## Local Favorites panel on Local Profiles

- The userscript may match `http://localhost/*` and `http://127.0.0.1/*`, but does not alter a loopback page unless same-origin `GET /api/app` identifies `osu-local-profiles`.
- On a verified page, it adds an Open Local Favorites button inside `#section-beatmaps`.
- The panel is never opened automatically on the Local Profiles page, including on mobile; the user opens it explicitly.
- The button opens the existing userscript panel; favorites remain in userscript storage and are not copied into Local Profiles unless the user uses the existing transfer controls.
- The userscript's privileged Local Profiles client remains restricted to loopback addresses.

## Incomplete favorite cards

- A favorite without osu! metadata is rendered from local beatmap/score data where available.
- Missing artist and mapper values do not produce empty `by` or mapper rows.
- When no local title is known, the card uses `Beatmapset #<id>` rather than presenting a fabricated title.
- The card tooltip explains that full details are pending the metadata queue's next successful osu! request.
- After enrichment, the worker broadcasts `favorite-metadata`; the profile page refreshes at most once every five seconds while work remains and once when the queue becomes idle.

## Profile switching controls

- Each inactive profile name is a native button with an accessible switch-to label; Enter and Space use the browser's native button activation.
- The active profile is identified with `aria-current` and is not offered as a switch action.
- Reordering and deleting remain separate buttons, so profile switching does not wrap or hide those controls inside another interactive element.

## Metadata worker shutdown

- Host shutdown cancels the metadata worker through `ApplicationStopping`.
- The app awaits the worker after `StopAsync` and before disposing the host or shared database. An in-flight osu! request may finish, but it cannot write to a disposed database.
- A claimed job left incomplete by shutdown is reset to pending on the next database open.
