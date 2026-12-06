# FalconScout 2.0

Team 4099's FRC scouting app. React + Vite frontend, Convex backend, installable
as a PWA and designed to keep working on a venue network that has a signal but no
uplink.

---

## Running it locally

```bash
npm ci
npx convex dev
```

`npx convex dev` starts a **local backend** — no Convex account needed — and
writes `CONVEX_DEPLOYMENT`, `VITE_CONVEX_URL` and `VITE_CONVEX_SITE_URL` into
`.env.local`. Leave it running; it watches `convex/` and regenerates
`convex/_generated` on change.

In a second terminal:

```bash
npm run dev
```

To develop against your team's real deployment instead, run
`npx convex dev --configure` and pick the project.

### The Blue Alliance key (server-side)

Team lists, rankings, match schedules and avatars come from TBA. The key is a
**Convex environment variable**, never shipped to browsers — the app calls the
`tba:fetchTba` action, which adds the key server-side. Get a free read key from
[thebluealliance.com/account](https://www.thebluealliance.com/account), then:

```bash
npx convex env set TBA_API_KEY <key>            # dev deployment
npx convex env set TBA_API_KEY <key> --prod     # production
```

Without it, TBA views stay empty. Rotate any key that was ever pasted into
Settings: older builds showed it to every signed-in scout.

---

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Vite dev server |
| `npm run build` | Typecheck, then production build into `dist/` |
| `npm test` | Full test suite (Convex functions + client libraries) |
| `npm run test:watch` | Tests in watch mode |
| `npm run lint` | ESLint — see the note below |

`npm run lint` currently reports errors from the `eslint-plugin-react-hooks` v7
rules, concentrated in `BettingPage.tsx` and `DashboardPage.tsx`. They flag
effects that could be derived state rather than active bugs. CI does not gate on
lint for that reason; it does gate on typecheck and tests.

---

## Tests

```bash
npm test
```

Two vitest projects:

- **`convex`** — Convex functions under `edge-runtime` via `convex-test`, which
  can mock an authenticated identity. This is where the authorization rules are
  pinned down.
- **`client`** — client libraries under `jsdom`. `clearAllCache` enumerates
  `localStorage` with `Object.keys`, which only behaves correctly on the real
  thing, so a hand-rolled stub is not enough.

---

## Authorization model

Enforced **on the server** in `convex/adminAuth.ts`; hiding a button is never the gate.

- `requireUser` — signed in with a `@team4099.com` Google account, or as a guest an admin approved. Used for scout work: submitting forms, syncing the offline queue.
- `requireEventAccess` / `canViewEvent` — per-event data. Guests only reach events whose roster they are on.
- `requireAdmin` — one of the permanent admins (`ADMIN_EMAILS`), or someone holding a time-limited grant from one (12 hours by default). Used for destructive or team-wide operations: setting the event, editing form templates, deleting submissions, publishing schedules, resolving betting markets.

There is no shared admin password. Admin Mode in Settings is a UI convenience only: turning it on by editing `localStorage` shows the admin menu items, and every privileged call is still rejected by the backend.

---

## Deploying

Pushing to `main` runs `.github/workflows/deploy.yml`, which typechecks and
tests, then deploys the Convex backend and the Vercel frontend — in that order,
so the backend is never behind the client.

Required repository secrets:

| Secret | Used for |
| --- | --- |
| `CONVEX_DEPLOY_KEY` | Pushing schema + functions to the production Convex deployment |
| `VITE_CONVEX_URL` | Baked into the bundle so the app knows its backend |
| `VITE_CONVEX_SITE_URL` | Convex HTTP actions endpoint (OAuth callback) |
| `VERCEL_TOKEN` | Vercel CLI auth |
| `VERCEL_ORG_ID` | Vercel project targeting |
| `VERCEL_PROJECT_ID` | Vercel project targeting |

The workflow fails before building if either `VITE_*` secret is missing, rather
than shipping a bundle that cannot reach a backend.

Convex-side environment variables (set in the Convex dashboard, not GitHub):
`AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`, `TBA_API_KEY`, plus
`SITE_URL`/`JWT_PRIVATE_KEY`/`JWKS` from `npx @convex-dev/auth --prod`.
Never set `ALLOW_DEV_LOGIN` on production.

### Usage monitoring

`npm run usage` prints dev + prod usage against the Free plan's caps and
appends a snapshot to `logs/convex-usage.jsonl`. Free caps are **per team**:
dev and prod share one 1M-call / 1 GB-I/O allowance. Run it before and after
each competition day; the difference is what one event day really costs.

### Production cutover (2026-11-26 — not yet done)

Production is moving off the owner-account deployment that hit the Free caps
to `clean-retriever-406` (team `czhao`, project `falcon-scout-2-0`), starting
from an empty database. Do the cutover only after the audit fixes in
`project_specs.md` land:

1. Convex dashboard → `clean-retriever-406` → Settings → **Generate Production
   Deploy Key** → GitHub repo → Settings → Secrets → replace `CONVEX_DEPLOY_KEY`.
2. Replace `VITE_CONVEX_URL` / `VITE_CONVEX_SITE_URL` secrets with
   `https://clean-retriever-406.convex.cloud` / `.convex.site`.
3. Set the Convex env vars above on `--prod`.
4. Google Cloud Console → OAuth client → add redirect URI
   `https://clean-retriever-406.convex.site/api/auth/callback/google`.
5. Push to `main`, then sign in once and `npm run usage` to confirm prod moves.

Installed PWAs keep the old URL until they load the new bundle — have every
scout open the app on venue Wi-Fi before the first match.

Do steps 1–2 before the next push to `main`: this build's schema rejects legacy rows, so deploying it to the old production fails schema validation and the whole deploy stops there.

QR codes are **v2** and carry the form id. The scanner rejects v1 codes, so any code generated on an old build must be re-shown after the device updates.

---

### Rollout: fresh-schema cleanup (2026-12-05)

- **Not backward compatible with an existing database.** Checklist templates, betting markets of removed types or with `seedPool` odds, and bets without a `multiplier` fail schema validation. Deploy to an empty deployment, or delete those rows first.
- Functions the current app never calls were removed. Only older cached builds could call them.

### Rollout: submissions delta-sync (2026-11-27)

- **Not backward compatible:** `forms:listSubmissions` and
  `forms:listSubmissionSummaries` are gone; event pages read
  `forms:submissionsSince`. A cached old build's Dashboard / Data Viewer /
  Picklist / Matches / Submissions / Manage Scouts error until it reloads.
  Deploy between events and have every device take the update first. (New
  prod starts empty, so this only bites dev or a mid-season deploy.)
- Additive schema: `by_event_synced` index on `formSubmissions`, new
  `submissionDeletions` table. No migration. Devices download each event's
  reports once into IndexedDB (`falconscout_subs`), then only new rows.

### Rollout: Spying, Multiple Choice, checklist removal (2026-09-27)

- **Update every scout device before using the new pieces.** A cached old
  build doesn't know `spy` forms (no alliance picker) or `radio` fields (they
  render blank, so a *required* multiple-choice field blocks submit). Don't
  activate a Spying form or add a required Multiple Choice field mid-event
  until devices have reloaded.

### Rollout: coin-farming fixes (2026-10-06)

- **Deploy Convex before or with the frontend.** Deleting a form in My QR
  Codes now calls `forms:deleteMySubmission`; against an older backend the
  delete just stays queued on the device until the backend catches up.
- A scout who deletes their own form gets a new `scouting_revoked` row in the
  FalconBet Log. A cached **old** build doesn't know that type and its Log tab
  errors for that scout until the device reloads. Nothing else is affected.
- Additive schema only: new `submissionTombstones` table, a `by_related`
  index on `coinTransactions`. No migration to run.

### Rollout: event-based access (2026-10-06)

- **Guests lose access to an event until an admin adds them to it** (Manage
  Scouts → Add to event). Before deploying mid-event, make sure every guest
  who is scouting is on the current event's roster, or their submissions are
  rejected ("You haven't been added to this event") and stay queued on their
  device until they are added. Team accounts are unaffected.
- Deploy Convex before or with the frontend. Additive schema only (a
  `by_user` index on `eventRoster`).
- Past events appear in Settings → View Another Event once they have been set
  as current after this deploy; before that, type the key.

### Rollout: form history (2026-10-08)

- Deploy Convex before or with the frontend: the event pages read the new
  `forms:listEventTemplates` query. Additive schema only (table
  `formTemplateSnapshots`, index `by_template_event` on `formSubmissions`); no
  migration to run. Cached clients keep working on the old queries.
- Protection starts at the first form edit **after** this deploy. An event whose
  form was already edited or deleted before it cannot be recovered.
- A phone still running a cached build shows past events with today's forms
  until it updates.

## Offline behaviour

Worth knowing before changing any of it:

- Submissions are written to IndexedDB first and queued for sync, so a scout
  can work through a whole match with no connection.
- Offline user work (offline queues, My QR Codes copies, scanned QR data, chunk
  buffers) lives in the IndexedDB database `falconscout_local`, reached only
  through `src/lib/localStore.ts`. A failed save shows the scout a toast
  (`src/lib/localSaveToasts.ts`). The submit flow says "saved offline" only once
  the queue entry is confirmed, waiting at most 3 s (`src/lib/saveOutcome.ts`).
- The same data is kept locally to regenerate QR codes, which is how data moves
  between phones when there is no uplink at all.
- Signing in requires a network, but a device that has signed in once keeps a
  cached viewer and renders from it when the backend is unreachable.
- **Settings → Clear Cache only clears re-fetchable API and Convex responses.**
  `falconscout_local` is a separate database (not `falconscout_cache`), so Clear
  Cache cannot touch queued submissions, QR backups, scanned data or chunk
  buffers. The cached session is never touched either. To store new user work,
  add its key to `LOCAL_KEYS` and a merge rule in the `MERGE` table in
  `localStore.ts`.
  `NEVER_CLEAR` in `src/lib/persistentCache.ts` guards the localStorage keys that
  hold user work or offline-critical state. That includes the cached viewer, UI
  prefs and admin event key, which stay in localStorage. It also covers
  pre-migration copies of the `localStore` keys, and those copies stay in
  localStorage whenever IndexedDB is unavailable.

### Rollout: offline storage in IndexedDB

- On a device's first launch of this build, each `localStorage` copy of a
  `localStore` key is merged into `falconscout_local` and removed, but only after
  IndexedDB has committed it. If IndexedDB is unavailable (blocked storage, some
  private modes), the copies stay in localStorage and nothing is removed. No
  manual step.
- Rolling back to an older build hides queued work until the new build runs
  again, because the older build reads `localStorage`. Nothing is deleted: the
  IndexedDB copy stays. Do not roll back mid-event.
