# nano-farchiver

**[Farchiver](https://farchiver.xyz)** uses direct access to the network, and can never be blocked due to modularity, and ability to re-route to multiple data sources.

 However, it is quite expensive to run that way.

`nano farchiver` is a weekend project that leverages free + paid SAAS. It may be censorable, but it costs very little.

## Shape of the system

One S3-compatible bucket (`nano-farchiver`) is the contract between three pieces:

- **Archiver pipeline** (`src/`, Bun) — fetch → tag → heal → render. Rendered files land
  as bucket objects and all index mutations coalesce into ONE `meta/index.json` PUT per
  run: a crashed run loses only the buffer; objects persist and the next run re-tags
  (self-healing by re-crawl). Production runs on a server: an hourly cron sets the
  `meta/run-request` marker (`scripts/cron-set-run-request.sh`), and an every-minute
  poller consumes it (`scripts/poll-run-request.ts`). **Single-writer rule:** every
  writer — the poller, the archiver worker, `bun run doIt`, `purge:run` — takes the
  same bucket lock (`meta/lock`, `src/lib/runLock.ts`), and a second one is refused
  instead of getting the chance to corrupt `meta/index.json`.
- **Web worker** (`web/`, read-only, live at
  [farchiver-web.artlu.workers.dev](https://farchiver-web.artlu.workers.dev)) —
  `/browse`, `/timeline`, `/api/*` served straight from the bucket; x402 paywall on the
  one gated username (its `/browse` pages and its casts on `/api/cast/:hash`; `/timeline`
  shows the first 60 characters of its casts). Not gated: the quoted text another author's
  cast embeds when it quotes one of its casts (up to 200 characters) — by choice; `POST /doIt` asks the archiver worker (service binding) to set the
  run-request marker.
- **Archiver worker** (`archiver/`) — the pipeline sliced into a bounded tick behind a
  bucket lock: `POST /runs`, the marker endpoint `POST /runs/request`, live progress at
  `GET /runs/status`. No Workers cron trigger — execution stays on the server
  cron/poller, and `POST /runs` runs a tick only with the Worker var `ENABLE_TICKS=1`
  (otherwise 501): on Workers Free a tick is cut off at the CPU limit, and the lock it
  had taken would refuse the poller until it expires. **Redeploy it (`bun run
  archiver:deploy`) together with any change to the lock** — until then the deployed
  worker still speaks the old lock protocol against the same `meta/lock`.

`backups/` is git-tracked — this repo is the archive's offsite copy. `MIGRATION.md` has
the full architecture; `PLAN.md` has the purge design + hard invariants.

## Setup

1. **Install dependencies:**
   ```bash
   bun install
   ```
2. **Bucket credentials** in `.env` (Bun auto-loads it):
   `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
   `S3_REGION` (default `auto`).
3. **FID to archive:** set `ARCHIVER_FID` (default `3319217`) — env, shared by the
   archiver and the web worker. No source editing.

## Scripts

Everything runs through `package.json` scripts:

| Script | What it does |
|---|---|
| `bun run doIt` | One full archiver run: fetch → tag → heal → render → bucket (needs `S3_*`). Under the run lock: exit 75 and nothing done while another run holds it |
| `bun run backup:all` | Raw backup + gate of all live casts (no deletes); exit 1 on failures |
| `bun run backup:verify [--sample N]` | Re-run the cryptographic gate on manifest backups; exit 1 on failures |
| `bun run backup:checkpoint` | Offsite sync (git push / rsync) + `CHECKPOINT.json` |
| `bun run purge:run` | Purge loop — **dry-run is the default**: lists candidates + gate results, deletes nothing. Under the run lock: exit 75 while another run holds it. Exit 1 when a candidate failed its gate or its submit |
| `bun run purge:run --live [N]` | Live deletes: backs up + gates the batch, then auto-checkpoints, then deletes — oldest first, up to N (or `PURGE_MAX_BATCH`); needs `FARCASTER_SIGNER_PRIVATE_KEY` |
| `bun run import:s3` | One-time migration: backfill the bucket from the legacy local SQLite archive (`db/queue.db3`, read-only). Takes **no** lock and overwrites `meta/index.json` — never against a live bucket |
| `bun run import:s3 --dry-run` | Full import pipeline against MemoryStore — no network |
| `bun run import:s3 --only=casts,index` | Subset import (`casts`, `users`, `deleted`, `settings`, …) |
| `bun run verify:s3` | Verification-only pass against the bucket |
| `bun run sync:offsite` | Mirror the bucket to a second bucket (postponed; needs `TARGET_S3_*` env) |
| `bun run web:build` | Assemble gitignored `public/` from `static/` — run before web dev/deploy |
| `bun run web:dev` | `wrangler dev` for the web worker |
| `bun run web:deploy` | Deploy the web worker |
| `bun run archiver:deploy` | Deploy the archiver worker (`bun:sqlite` aliased to a build stub) |
| `bun run test` | Hermetic test suite (28 files). Plain `bun test` (no args) ALSO runs a live-API integration test — prefer the script |

Production wiring (server crontab):

```cron
# prune runtime logs older than 14 days
5 3 * * *    find <repo>/logs -name "*.log" -mtime +14 -delete
# hourly marker set (script self-cds; absolute paths so the line needs no cd)
17 * * * *   mkdir -p <repo>/logs && <repo>/scripts/cron-set-run-request.sh >> <repo>/logs/set-run-request.log 2>&1
# every-minute poller — the actual executor. The flock only keeps poller
# invocations from overlapping each other; mutual exclusion with every other
# writer (the archiver worker, doIt, purge) is the bucket's meta/lock
# (src/lib/runLock.ts), taken inside each run.
* * * * *    cd <repo> && mkdir -p logs && flock -n logs/doit.lock ~/.bun/bin/bun scripts/poll-run-request.ts >> logs/poll-requests.log 2>&1
```

Manual `bun run doIt` and `purge:run` take that bucket lock themselves, so they need
no `flock`: while another run holds it they do nothing and exit **75**. The lock is a
five-minute lease, renewed for a run of any length; a run whose holder crashed — or was
killed without its cleanup — is taken over once the lease runs out, and both kinds of
run show on the landing page.
Dated run logs land in `logs/`; the cron lines append to `logs/set-run-request.log`
(hourly) and `logs/poll-requests.log` (per actual run) — all `*.log` are pruned at
14 days. The `mkdir -p` in each line self-heals the directory a fresh checkout won't
have.

**Fresh-checkout checklist** (everything above lives outside git — a new clone will
look healthy but the pipeline silently won't run until each item is in place):

1. `.env` (gitignored) — without `S3_*` the poller exits non-zero every minute; the
   crontab entries still "fire" but do nothing.
2. Crontab installed (lines above) **and** the cron daemon actually running
   (`systemctl is-active cron`). Verify end-to-end with a canary entry
   (`* * * * * date > /tmp/cron-canary.txt`, then check the file within a minute).

Symptom of a broken link anywhere in the chain: the web "Run" button sets the
`meta/run-request` marker in R2, but nothing consumes it — the landing page's
last-run time stops advancing. Manual repair: `flock -n logs/doit.lock bun
scripts/poll-run-request.ts` (reads + consumes the marker, runs one tick).

## Gates

```bash
bun check                          # typecheck (Bun's native checker)
bunx @biomejs/biome@2.4.13 check src web scripts archiver   # lint + format
                                   # — scope it: a repo-wide check fails on
                                   # verbatim backups/*.json payloads. Name the
                                   # package: plain `bunx biome` runs an unrelated
                                   # npm package and checks nothing
bun run test                       # hermetic tests
```

## Web worker endpoints

| Endpoint | Description |
|---|---|
| `GET /health` | `{ "status": "ok" }` |
| `GET /uptime` | Seconds since isolate start |
| `GET /timeline` | Index-derived timeline; `?spamaway=0` disables the textfilter, `?spam=N` sets the Quilcast threshold (0–100%). The gated user's casts are cut to 60 characters of their text (the unpaid `/browse` preview is capped at 60 too, measured on the rendered file, so it can show less of a cast that opens with mentions). `?q=<terms>` searches every cast's **full text** — the writer syncs `meta/search.json` per run (eventually consistent, at most a run behind), and search fetches that map only on search requests. Results show the same preview as the feed (60 characters for the gated user), with a marker on gated rows whose full text matched; the matched text itself never appears |
| `GET /runs/status` | Run progress, proxied to the archiver worker (feeds the landing page's live run section) |
| `GET /status[?fid=]` | Outstanding/completed counts (ETag'd) |
| `GET /api/cast/:hash` | Rendered markdown + filename for a cast (`{markdown, filename}`). The gated user's casts are paywalled exactly like their `/browse` pages: unpaid → 402 with the payment requirements, no free preview |
| `GET /api/archive/stats` | Archive stats incl. casts/month histogram |
| `GET /api/policy` | Public purge policy — `{ "min_age_days", "source" }` |
| `GET /api/hash/:hash/filename` | Resolve a cast hash to its rendered file |
| `POST /doIt` | 202; sets the run-request marker via the archiver binding (502 if unreachable) |
| `GET /browse/**` | The rendered archive; `/browse/<gated-user>/*` is x402-paywalled ($0.01 on Base, `?pay=1`) |
| `GET /llms.txt` | Machine-readable endpoint descriptions (static asset) |

Secrets via `wrangler secret put` (`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
`X402_API_KEY`); non-secret vars live in `web/wrangler.jsonc`. Deploy with
`bun run web:deploy`.

## Purge loop

See `PLAN.md` for the design and hard invariants. Safety before any delete: the
candidate must be live, not liked by you (likes are the keep mechanism — the like-set
refresh is always full, never incremental: an unlike is the delete signal), not younger
than the public age policy (fid-scoped settings row > global row > `PURGE_MIN_AGE_DAYS`
env > 7 days, read from the same settings objects `GET /api/policy` serves), and backed
up on disk with a passing cryptographic gate. A run's order is fixed: candidates →
preflight → **back up + gate the batch** → signer doctor + auto-checkpoint (which
therefore covers every backup the run creates) → resume rules → deletes. The batch is
the oldest eligible casts first, and every step fails closed: an unreachable signer
registry fails the gate, and a listed cast that is missing from the archive and that
neither source can place is left alone. A delete left pending by a crashed run
(tombstone written, cast still live) is re-submitted through the same gate / policy /
like checks as a fresh one, and only after the preconditions.
A cast is recorded as gone upstream only when two independent sources agree.
Dry-run (the default) writes no tombstones and releases none. Tombstones are
written before submit; interrupted runs resolve via resume rules on the next run, and
`doIt` self-heals purged casts from `backups/`.

Knobs: `PURGE_MIN_AGE_DAYS`, `PURGE_MAX_BATCH` (50), `PURGE_DELAY_MS` (1000),
`PURGE_RECAST_KEEPS=1` (recasts as keep-signal, default off),
`PURGE_REQUIRE_CHECKPOINT=0` (disables the checkpoint gate).

## Troubleshooting

**Rate limit errors:**
- If you see rate limit errors, your upstream may be throttling requests
- Fetches retry with capped exponential backoff; 400s fail fast (client errors never succeed on retry)

**State issues:**
- There is no cache to clear: `casts/*`, `out/*`, and `meta/index.json` are
  content-addressed/idempotent, and a fresh run re-tags + re-renders (skip-if-rendered
  makes that cheap). There are no delete paths for archived objects.
- Stuck "running" badge on the landing page: a run that still holds the lock but
  whose progress has been silent for 10 minutes is shown as **stale**; the run lock
  (`meta/lock`, taken by every writer — the poller, the archiver worker, `doIt`,
  `purge:run`) is a five-minute lease, so a crashed run frees it within 5 minutes.
- A cast missing from the timeline that Farcaster still shows: a by-hash lookup that
  merely omits a cast records it as `not found upstream`. For your own casts that
  heals itself — a tick or `doIt` releases such a tombstone whenever its feed walk
  returns the cast (a deep walk covers the whole feed; a steady-state walk the first
  page) — and self-heal never rebuilds a cast on a tombstone the same run wrote.
  For other authors' casts the tombstone stays, as before.
- Feed crawl cut short during a catch-up (a later page failing, or answering 200
  without a casts array): remembered in `settings/feed_walk_<feed>:<fid>.json`; while
  it says `truncated` the next run walks the whole feed instead of stopping at the
  first archived page.

## Development

- Verify with the three gates above.
- The suite is fully hermetic (`MemoryStore` bucket / in-memory SQLite); the only
  live-API file is `src/lib/neynar.integration.test.ts`, excluded from `bun run test`.

### WONTFIX

- [ ] does not show reactions (likes + recasts)
- [ ] does not do all embeds, incl. quote casts
- [ ] no placeholders for frames / miniapps, videos, etc.
