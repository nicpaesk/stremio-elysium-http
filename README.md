# Elysium HTTP for Stremio

Host a configuration website where each person connects **their own Elysium account and a debrid or 1Fichier Premium account**, then receives a private manifest URL for Stremio, Nuvio, or AIOStreams. The same Node service serves the website, manifests, stream results, and playback redirects. It uses Elysium’s separate HTTP REST API, not its Usenet/Newznab API.

Supported services: **AllDebrid, Real-Debrid, Debrid-Link, Premiumize, and direct 1Fichier Premium (experimental)**. One provider is selected per configuration. No dependencies are required beyond Node.js 24+; Docker is also supported.

**LIVE TESTING STILL REQUIRED: test real 1Fichier playback with ALL FIVE provider options before relying on them. Automated tests and account authentication do not prove current host access or successful playback.**

- [ ] **AllDebrid:** configure an account, play a movie and an episode, test seeking and delayed-link retry.
- [ ] **Real-Debrid:** configure an account, play a movie and an episode, test seeking from the intended client/network.
- [ ] **Debrid-Link:** configure an account, play a movie and an episode, test seeking and processing-job retry.
- [ ] **Premiumize:** configure an account, play a movie and an episode, confirm direct-download host support and seeking.
- [ ] **1Fichier Premium (experimental):** play a movie and an episode; seek rapidly several times, repeat seeking after 5, 15 and 30 minutes of playback, then test a long pause and resume. If using a media proxy, compare its behavior with direct playback. **These live checks have not been completed.**
- [ ] **Players:** install a private manifest in Stremio, Nuvio, and AIOStreams; test playback, an edited configuration, and a revoked link.
- [ ] **AIOStreams + AIOMetadata:** test movie and series lookups in your own setup, exercise supported TMDB/TVDB identifiers, and check specials and episode order against the actual Elysium files. **Live testing is still required; an alternative episode order cannot be inferred automatically.**

## What visitors do

1. Open `https://your-addon.example/configure` (the root URL opens the same page).
2. Enter their Elysium API key, choose a playback provider, enter its API key, and optionally set an audio-language filter and maximum stream count.
3. Choose and confirm a **12–128 character password** for editing, then click **Create my install link**. The server checks both accounts using read-only API calls and saves an encrypted configuration.
4. Save the generated **configuration UUID and password** together in a password manager. Optionally select **Remember this browser** when creating the configuration or signing in.
5. Click **Install in Stremio**, or copy the generated HTTPS manifest URL into their player.

The manifest is fetched from a URL, not downloaded as a file. It looks like `https://your-addon.example/<random-install-token>/manifest.json`; API keys, the editing password and any personal metadata URL are never encoded in it. The UUID identifies the configuration but is not a streaming credential. The independent random token in the installation URL grants streaming access. The public `/manifest.json` advertises that configuration is required.

| Client | Installation |
| --- | --- |
| Stremio | Use the install button, or paste the manifest URL in the add-on installation field. |
| Nuvio | Add the manifest URL through its add-on manager. |
| AIOStreams | Add it as a Custom addon. The AIOStreams instance must allow HTTP streams; some public instances disable them. See [AIOStreams setup](https://aiostreams.org/configuration/setup/). |

This add-on provides streams, not its own catalog. By default it accepts IMDb movie and episode IDs. Configuring [AIOMetadata](#optional-aiometadata) additionally enables TMDB and TVDB identifiers. AIOStreams and client compatibility still need the live checks above. A hosted AIOStreams instance receives the private manifest token and can use it to request streams; use an instance you trust.

## Edit an installed configuration

Click **Configure** beside the installed add-on in your player. The add-on opens its editor with the UUID already filled in and asks for the editing password, unless that browser has an active session. If the player does not expose Configure, replace `/manifest.json` at the end of the installation URL with `/configure`. You can also open the main configuration page, choose sign in, and enter the UUID and password manually.

Keys stay hidden when reopening settings; leaving them blank retains them. Changing providers requires a new provider key. **Saving settings keeps the installation URL unchanged**, so ordinary changes do not require reinstalling. The server invalidates the affected profile caches; refresh the player's stream list to see new results. A player may need to refresh or reinstall to update cached manifest details such as the provider name.

The editor also provides these separate actions, each requiring the current password:

| Action | Result |
| --- | --- |
| **Regenerate installation link** | Revokes the old streaming link and returns a new one. Reinstall this new URL in every player. The UUID and editing password stay the same. |
| **Change password** | Keeps the installation URL, invalidates all previous browser sessions, and signs the current browser in again. |
| **Delete configuration** | Revokes streaming access and all browser sessions, and removes the saved configuration. |

Already-issued provider media URLs may remain usable until the provider expires them. Regenerating a link or deleting a configuration cannot revoke a media URL already issued by the selected provider.

Without **Remember this browser**, the session cookie lasts for the browser session and the server expires it after at most eight hours. A remembered session lasts at most 30 days from sign-in; use it only on a trusted device. Signing out revokes the current session. At most ten browser sessions are retained per configuration, so signing in on more devices eventually signs out the oldest sessions.

There is no email account or password-reset service. You can recover the UUID from the installed add-on's Configure link, but **a forgotten editing password requires a new configuration**. If you also need to disable the inaccessible old setup, revoke its dedicated Elysium and provider API keys with those services.

## Optional AIOMetadata

The default metadata source is Cinemeta for IMDb identifiers. To use a personal AIOMetadata configuration, enter its complete manifest URL under **Advanced · metadata** in the optional AIOMetadata field when creating or editing this add-on's profile. The URL is treated as a secret: it is saved inside the encrypted profile and is hidden when settings are reopened. Leaving the field blank while editing keeps the saved URL; use the explicit clear option to return to Cinemeta.

Use a public HTTPS manifest URL ending in `/manifest.json`, without a query string or fragment, from an AIOMetadata instance you trust. Redirects and private network destinations are refused. It may contain access credentials, so do not post it publicly. This add-on does not require you to add a TMDB API key or choose a separate public identifier-mapping service. Configuring AIOMetadata in AIOStreams does not automatically supply its personal URL to this add-on; enter the URL here too when you need that metadata source.

| Metadata configuration | Identifier prefixes advertised for movies and series |
| --- | --- |
| Default Cinemeta | `tt` (IMDb) |
| Personal AIOMetadata URL configured | `tt`, `tmdb:`, `tvdb:` |

The add-on validates the returned identity before matching Elysium releases. Conflicting or ambiguous mappings are excluded. Explicit season and episode numbers in a request are preserved; the selected episode must have one matching metadata video entry, and its encoded numbers must agree with its `season`/`episode` fields. Accepting a video ID in a different namespace also requires AIOMetadata to identify the requested numbering source. Missing or conflicting episode mappings return no streams. **It does not translate between aired, DVD, absolute or other alternative episode orders.** Use consistent ordering in AIOMetadata and the Elysium releases, and test specials explicitly: equal season/episode numbers alone cannot establish that two alternative orders describe the same episode.

AIOMetadata requests require direct outbound DNS and HTTPS from the host. This client pins a validated public DNS address and does not use `HTTP_PROXY`/`HTTPS_PROXY`; proxy-only deployments need a compatible egress route. Responses are limited to 2 MiB and a 15-second deadline.

A configured AIOMetadata source that fails does not silently fall back to Cinemeta. Fix the source or explicitly clear its saved URL to restore the default. Saving or clearing the URL keeps your installation URL stable, but changes the advertised identifier prefixes. **Refresh or reinstall the manifest in AIOStreams and your player if they still have the old prefixes cached.**

## Advanced caching

Open the collapsed **Advanced · caching** section in the configuration editor to choose how long this add-on reuses completed lookup results. All values are whole seconds. The defaults suit normal use; shorter values make more upstream API calls, while longer values can retain older results.

| Setting | Stored result | Default | Allowed range |
| --- | --- | --- | --- |
| Metadata | Movie/series metadata from the configured metadata source | `3600` (1 hour) | `0`–`86400` |
| Releases | Matched Elysium title and release lookup results | `300` (5 minutes) | `0`–`86400` |
| Hoster links | Elysium's redirect to the underlying hoster link | `1800` (30 minutes) | `0`–`86400` |
| Playback links | Final HTTP media URLs returned by the selected provider | `60` (1 minute) | `0`–`3600` |

**`0` disables completed-result caching for that stage.** Simultaneous requests still share work already in progress, so disabling a cache does not submit duplicate requests for the same in-flight lookup. These settings cache metadata and URLs, not video files.

Expiry is checked on the next request; it does not schedule a background refresh. The caches are nested: metadata is consulted only when the release cache misses, and hoster links are consulted only when the playback-link cache misses. Shortening or disabling an inner cache therefore does not bypass a valid result in the outer cache.

The settings are saved inside each encrypted profile as `cacheTtl` (`metadata`, `releases`, `hoster`, `playback`). Profiles created before these controls existed receive the defaults. Saving a change clears only that profile's caches and preserves its manifest URL. Private metadata, Elysium releases, and playback caches remain isolated between profiles. Public Cinemeta metadata can be reused across profiles, subject to each profile's metadata lifetime and the operator's shared-cache limits. All retained results live in bounded memory; a restart or eviction can discard them before their chosen lifetime ends.

A shared Cinemeta result keeps its original fetch time: reading it from another profile does not restart its freshness clock. A profile with metadata lifetime `0` bypasses retained metadata reads and writes but can still join the same in-flight public lookup. Private AIOMetadata URLs and their results are not placed in this shared public cache.

Keep playback-link caching short unless you have tested your provider: a longer lifetime can return a media URL that the provider has already expired. Reducing hoster-link caching can make Elysium's download endpoint run more often, affecting its download counter. Changing these settings does not change the provider's own caching, link expiry, or delayed-job behavior.

### When used through AIOStreams

AIOStreams has separate caches for upstream stream lists, its processed responses, and resolved stream information. The relevant defaults documented by AIOStreams are:

| AIOStreams setting | Purpose | Default |
| --- | --- | --- |
| `STREAM_CACHE_TTL` | Per-add-on stream response cache | `{"*":-1}` (disabled) |
| `PIPELINE_CACHE_TTL` | Final processed response, including statistics and errors | `0` (disabled) |
| `JELLYFIN_STREAM_CACHE_TTL` | Resolved streams used by its app/Jellyfin interface | `180` seconds |

These caches hold results and links, not the movie's video bytes. AIOStreams operators can override the defaults. See its [cache settings](https://aiostreams.org/configuration/environment-variables/).

This add-on sends `Cache-Control: private, no-store` and stream responses with `cacheMaxAge: 0`. Those hints do not override AIOStreams' configured cache lifetimes; AIOStreams documents that its operator's settings govern response caching. See [AIOStreams add-on development](https://aiostreams.org/guides/addon-development/).

A cached stream list still contains this add-on's stable playback endpoints. The provider media URL is resolved when that endpoint is requested, which can include client preloading before the user presses Play. An old list can still retain previous preferences, labels, or release choices. Saving this add-on's profile clears its own caches, not AIOStreams' or the player's caches; refresh or clear those separately if old results remain.

## Run locally

```sh
git clone https://github.com/nicpaesk/stremio-elysium-http.git
cd stremio-elysium-http
npm run init
npm start
```

Open `http://localhost:7000/configure`. `npm run init` creates a private `.env` with a random encryption key and refuses to overwrite an existing file. There is no `npm install` step because the project has no package dependencies. For Docker-only machines without Node, copy `.env.example` to `.env` and generate a key with `openssl rand -hex 32`.

For the Elysium and playback-provider fields, use API keys/tokens, not those services' account passwords. The editing password is a separate password that you choose for this add-on. Generate a dedicated Elysium key in [Account settings → Clés API](https://elysium-les5zamis.com/account/settings). AllDebrid keys are managed at [alldebrid.com/apikeys](https://alldebrid.com/apikeys/); use the API key/token provided by your selected provider. Expiring OAuth access tokens must be refreshed externally and replaced through the editor; this service does not provide OAuth sign-in or automatic refresh.

## Direct 1Fichier Premium (experimental)

Select **1Fichier Premium** to use your own 1Fichier account directly, without a debrid service. Create an API key in [1Fichier account settings](https://1fichier.com/console/params.pl) and enter it as the provider key. For single-account mode, use `DEBRID_PROVIDER=onefichier` and `ONEFICHIER_API_KEY`.

**A debrid provider remains the recommended choice for regular playback until the direct option passes the live checklist above.** This is a precaution, not a measured performance comparison. The native API can reject excessive request activity, and native rapid seeking, sustained playback and resume behavior have not been verified here.

The rclone comparison needs care: its 1Fichier backend obtains a fresh download token on each [object open](https://github.com/rclone/rclone/blob/d6ae4141c4c3cd3ec30eab56614e825cb3f1d788/backend/fichier/object.go#L80-L99), sending [`single: 1` in its token request](https://github.com/rclone/rclone/blob/d6ae4141c4c3cd3ec30eab56614e825cb3f1d788/backend/fichier/api.go#L115-L134). A [2026 rclone issue comment](https://github.com/rclone/rclone/issues/8331#issuecomment-3821903743) reports an API `403` flood/IP-lock error in a listing/upload context. That is evidence of API flood protection, not proof that repeated byte-range seeks against one existing media URL receive the same treatment. No current numerical request threshold or fixed download-token lifetime has been established by this project's testing.

The adapter serializes calls **per 1Fichier account**, with 2.5 seconds between starts by default, at most four waiting calls per account, and a 15-second queue deadline. Different accounts can run concurrently within the shared limits of eight active and 64 queued native calls. These defaults are controlled by `ONEFICHIER_ACCOUNT_INTERVAL_MS`, `ONEFICHIER_MAX_CONCURRENT`, and `ONEFICHIER_MAX_QUEUED`; increasing them does not grant additional provider quota. Successful account checks are reused for up to ten minutes by API-key fingerprint, with subscription expiry rechecked; this cache is managed separately from the four user cache controls.

An explicit **User Locked** response pauses the affected account. **IP Locked**, generic flood responses, and `429` responses without an explicit user-only scope pause the shared native queue. An explicit user-only lock stays account-scoped even when returned with HTTP `429`. Flood cooldowns last at least ten minutes; other `429` responses use `Retry-After`, bounded between 30 seconds and one hour. Cooldown responses return HTTP `503` with the remaining wait in `Retry-After`. **These are conservative policies of this add-on, not advertised 1Fichier quotas or guarantees.** Coordination is process-local; multiple replicas sharing an outbound IP would need external coordination.

The native adapter requests reusable HTTPS links with **`single: 0`, `no_ssl: 0`, and `cdn: 0`**, accepts only HTTPS media URLs, and does not automatically fall back to paid CDN traffic. Server, VPN and proxy addresses may be subject to different provider restrictions from a direct home connection. If your account or network is rejected, the add-on reports the failure; it does not bypass the restriction or silently change billing mode. Test the exact server and playback route you intend to use.

## Host the website

Use a persistent Node/Docker host with a public HTTPS domain. A static host alone cannot run the API or save profiles. This implementation uses a local SQLite database: deploy **one application instance with a persistent writable disk**, not ephemeral serverless storage or independent replicas.

1. Create `.env` as above. Set `APP_MODE=multi` and `PUBLIC_BASE_URL=https://your-addon.example` with no path.
2. Keep the generated `CONFIG_ENCRYPTION_KEY` stable. Do not put an operator’s Elysium or provider keys in the shared configuration: visitors supply their own through the page.
3. Run `docker compose up --build -d`, or run `npm start` under your process manager.
4. Route the HTTPS domain through a reverse proxy to `127.0.0.1:7000`. Allow at least 90 seconds for upstream playback resolution. Do not cache add-on responses or log request paths/bodies: paths contain private install tokens.
5. Set `TRUST_PROXY_HOPS=1` only if exactly one trusted proxy is in front of Node and direct external access to port 7000 is blocked. Adjust to the actual trusted chain if needed; the default `0` ignores forwarded headers.

For example, Caddy on the same host can obtain HTTPS certificates using:

```caddyfile
your-addon.example {
    reverse_proxy 127.0.0.1:7000
}
```

Point the domain at the host and permit ports 80/443. Do not enable Caddy access logging for this site. Check any upstream CDN/hosting logs too. `PUBLIC_BASE_URL` must exactly match the browser’s origin, including a non-default port if used; configuration submissions from another origin are rejected.

Docker binds Node to host loopback, runs as a non-root user with a read-only root filesystem, and stores the encrypted database in the named `addon_data` volume at `/app/data`. With plain Node, `DATA_DIR` defaults to `./data`. Persist the **entire data directory** and keep the encryption key in the host’s secret/environment storage. To make a filesystem backup, stop the application first, copy the data/volume, and then restart; back up the encryption key separately. Restore both together. Changing or losing the key makes existing profiles unreadable; startup fails if the key does not match the database. `docker compose down -v` deletes the profiles volume and must not be used for normal upgrades.

For updates, pull the repository and run `docker compose up --build -d`; retain `.env` and the volume. Back up the database and encryption key before upgrading. The configuration website is publicly reachable. Each saved configuration has UUID/password sign-in for editing and an independent private installation URL for streaming. There is no email recovery or billing system.

### Upgrade existing v0.3 profiles

Startup automatically adds persistent UUIDs and the password/session schema to existing databases without changing their installation tokens. Preserve the same `CONFIG_ENCRYPTION_KEY` and data directory throughout the upgrade. Existing installed add-ons continue to work.

Open the **original management link once**, choose a new editing password, and save the displayed UUID. This claims the configuration for UUID/password sign-in and permanently disables its old management link. The existing installation URL stays valid; no reinstall is required. Before claiming, the old link can only load the configuration for this upgrade, not edit or delete it through the old management API. The installed Configure link can identify an unclaimed profile, but only its original management link authorizes setting the first password. If that link is lost, create a new configuration.

Account checks and link resolution originate from your server. AllDebrid may require an email confirmation (`AUTH_BLOCKED`) or reject datacenter/server IPs (`NO_SERVER`); other providers have their own network, host and traffic restrictions. The player normally downloads directly from the provider after a redirect, so the server and player can have different IP addresses. Verify that this workflow is permitted and works for your selected service/network. The add-on does not proxy video traffic or automatically enable paid remote traffic.

## Operator settings

Change these values in `.env` and restart the process. The existing Docker Compose `env_file` passes them through without a Compose-file change.

| Variable | Purpose | Default |
| --- | --- | --- |
| `APP_MODE` | `multi` for the configuration website, `single` for legacy personal use | `multi` unless an existing `ADDON_TOKEN` is set |
| `CONFIG_ENCRYPTION_KEY` | Stable 32-byte key encoded as 64 hex characters | Required in multi mode |
| `DATA_DIR` | Persistent writable SQLite directory | `./data`; `/app/data` in Docker |
| `MAX_PROFILES` | Maximum saved configurations in the database | `10000` |
| `PROFILE_CACHE_MAX_ENTRIES` | Maximum idle profile instances retained in multi mode; integer `1`–`100000`; active instances stay pinned | `100` |
| `PUBLIC_BASE_URL` | Exact public HTTPS origin; HTTP allowed on localhost in multi mode | `http://localhost:7000` |
| `HOST`, `PORT` | Listening interface and port | `0.0.0.0`, `7000` |
| `TRUST_PROXY_HOPS` | Number of trusted reverse proxies, from 0 to 5 | `0` |

### Cache retention and memory

`PROFILE_CACHE_MAX_ENTRIES` controls idle profile-instance retention, independently of `MAX_PROFILES` (stored configurations) and each profile's four cache lifetimes. An instance is pinned by UUID and revision while admitted work uses it, through the actual end of that work even if its client disconnects. Active instances can temporarily exceed the idle capacity, subject to the work-admission limits. Idle eviction therefore does not replace an instance that is still doing work or split its in-flight lookups. Evicted idle instances are recreated on their next request; retained public metadata and the separate AllDebrid/Debrid-Link job registry can still be reused. The profile-instance setting has no effect in single-account mode.

| Variable | Purpose | Default |
| --- | --- | --- |
| `CACHE_MAX_MB` | Budget for estimated retained cache data, measured as serialized data plus overhead | `128` |
| `PUBLIC_METADATA_CACHE_MAX_ENTRIES` | Maximum shared public Cinemeta metadata entries; integer `0`–`100000`; `0` disables retention | `1000` |
| `PUBLIC_METADATA_CACHE_MAX_MB` | Estimated-data budget for shared public Cinemeta metadata; integer `0`–`16384`; `0` disables retention; also counts within `CACHE_MAX_MB` | `32` |
| `PENDING_JOB_MAX_ENTRIES` | Maximum retained AllDebrid/Debrid-Link job records in the shared process registry | `10000` |
| `ACCOUNT_BACKOFF_MAX_ENTRIES` | Maximum active or cooling-down service/account records; integer `1`–`100000` | `10000` |

The shared public-metadata cache must fit both its own entry/byte limits and the global `CACHE_MAX_MB` budget; its 32 MiB default is a partition of that budget, not an additional allowance. Either public-cache setting at `0` disables retained public metadata while still allowing concurrent lookups to share in-flight work. Private AIOMetadata is unaffected by those public-cache settings.

`CACHE_MAX_MB` is **not a hard process-RAM/RSS limit**. Live requests, queues, parsed objects, SQLite, password hashing, and runtime overhead also use memory. Entry counts and the cache-data budget bound different parts of retained state; neither replaces a concurrency limit. Reaching a cache budget or entry limit can shorten a user's selected cache lifetime.

For roughly 1,000 active users, `PROFILE_CACHE_MAX_ENTRIES=1000`, or `1500` for some headroom, is a starting point for load testing, **not a capacity guarantee**. Higher retention allows more cache state to remain in RAM within the cache budget. Measure process RSS, response latency, concurrent and queued work, `429`/`503` rates, and upstream usage under the expected mix of searches and playback before raising limits. Separate user API keys keep account quotas separate, but the process still shares memory, bandwidth, and an outbound IP; providers may enforce IP-wide limits too. `/health` remains an availability check; there is no built-in metrics endpoint, so collect these measurements with your hosting and load-test tools.

### Work and upstream limits

The cache-data budget, shared public-metadata cache, pending-job registry, account backoff, work limits, upstream limits, deadlines, and native 1Fichier controls apply in both application modes. The profile-instance retention setting and the two request-rate settings below apply only in multi mode.

| Variable | Purpose | Default |
| --- | --- | --- |
| `WORK_MAX_CONCURRENT` | Maximum active application work | `64` |
| `WORK_MAX_QUEUED` | Maximum application work waiting for admission | `256` |
| `WORK_MAX_RESPONSE_BYTES` | Cumulative upstream response-body budget per search, playback resolution, or account verification | `8388608` (8 MiB) |
| `PROFILE_MAX_CONCURRENT` | Maximum active or queued search/play/verification operations for one profile; excess operations receive `503` | `4` |
| `SEARCH_TIMEOUT_MS` | Search deadline in milliseconds | `45000` |
| `PLAY_TIMEOUT_MS` | Playback-resolution deadline in milliseconds | `60000` |
| `VERIFY_TIMEOUT_MS` | Upstream account-verification deadline in milliseconds | `45000` |
| `UPSTREAM_MAX_CONCURRENT` | Maximum active upstream HTTP requests | `64` |
| `UPSTREAM_MAX_QUEUED` | Maximum upstream HTTP requests waiting for admission | `256` |
| `UPSTREAM_MAX_RESPONSE_BYTES` | Maximum accepted upstream response body | `2097152` (2 MiB) |
| `PROFILE_REQUESTS_PER_MINUTE` | Request allowance for each valid profile in multi mode | `240` |
| `IP_REQUESTS_PER_MINUTE` | Broad IP guard before profile authentication in multi mode | `120000` |
| `ONEFICHIER_MAX_CONCURRENT` | Shared native 1Fichier API concurrency | `8` |
| `ONEFICHIER_MAX_QUEUED` | Shared native 1Fichier API queue capacity | `64` |
| `ONEFICHIER_ACCOUNT_INTERVAL_MS` | Minimum time between native API starts for the same account | `2500` |

These controls bound admitted work and waiting requests rather than promising a fixed number of users. The per-profile limit bounds each profile's share of active and queued search/play work and authenticated account checks. A full queue or exceeded per-profile concurrency limit returns a retryable `503`; exceeding a request-rate allowance returns `429`. The per-profile request allowance replaces the former 240-request-per-IP streaming limit, so users behind the same gateway do not all share that small allowance. The broad pre-authentication IP guard still applies. `UPSTREAM_MAX_RESPONSE_BYTES` limits each response, while `WORK_MAX_RESPONSE_BYTES` counts response bytes across nested calls and pagination for the entire operation. The cumulative byte budget bounds downloaded response data, not process RSS or the expanded size of parsed objects.

Profile creation remains limited to 10 attempts per IP per 10 minutes. Authenticated management requests are limited to 60 per UUID per 10 minutes; unauthenticated management requests use a separate limit of 60 per IP per 10 minutes. Legacy management-token read/claim requests retain both the IP and UUID limits. Sign-in allows 30 attempts per IP per 15 minutes, plus five failed attempts per UUID/IP pair in that window. Authenticated current-password checks have a separate allowance of five failed attempts per UUID per 15 minutes. The failed-password counters reset after successful verification. At most four scrypt operations run concurrently (about 128 MiB of working memory in total), alongside a limit of 20 upstream account-verification operations. Correct `TRUST_PROXY_HOPS` settings remain necessary for IP-based controls behind a proxy.

### Account backoff

For Elysium and all five playback providers, the server remembers upstream rate-limit responses by service and hashed account credential. HTTP `429`, HTTP `503` with `Retry-After`, and recognized AllDebrid host-quota or too-many-downloads errors pause subsequent requests for that service/account. It respects the retry delay with a default of 30 seconds and a maximum of one hour. All profiles using that account share the cooldown; a different account has its own record. Requests during the pause return a retry delay instead of immediately calling the upstream again.

Backoff does **not automatically replay POST requests** or switch accounts. Retry from the player after the reported delay; existing delayed-job handling still avoids duplicate submissions where a job is known. Native 1Fichier also retains its separate account/IP lock rules and shared IP cooldown. Backoff state is bounded by `ACCOUNT_BACKOFF_MAX_ENTRIES`, kept in this process only, and lost on restart.

## Privacy and account separation

API keys, any saved AIOMetadata manifest URL, and install tokens are encrypted at rest using AES-256-GCM. Installation-token lookup identifiers, browser session tokens and legacy management tokens are stored as SHA-256 hashes. Editing passwords are stored as salted scrypt hashes (`N=32768`, `r=8`, `p=1`, a random 16-byte salt), never as plaintext or as part of the installation URL. A UUID alone cannot load private settings or authorize a change.

The profile store reuses prepared SQLite statements and a bounded in-memory cache of decrypted profile payloads to reduce repeated work. The payload cache uses the `PROFILE_CACHE_MAX_ENTRIES` count, a 30-minute lifetime, and the global cache-data budget. It still reads the current database row before reusing a payload; post-lookup revision checks use a lightweight current-row query. These optimizations do not replace authentication or hide configuration changes, installation-link rotation, or deletion. Decrypted payloads are not written back to disk as plaintext.

The browser receives an `HttpOnly`, `SameSite=Strict` session cookie. HTTPS adds `Secure` and the `__Host-` cookie prefix. Profile API calls require same-origin JSON requests; the page does not store passwords, API keys or personal metadata URLs in local storage. Legacy management tokens remain in the URL fragment and travel only in the upgrade API's JSON bodies. The page uses local assets, no analytics or third-party scripts, a restrictive content security policy, and a no-referrer policy.

Encryption protects stored data, but the running server must decrypt keys to contact providers. **Users must trust the instance operator and hosting platform.** HTTPS protects submitted credentials in transit. Keep the installation URL private: anyone with it can request streams through that user's accounts, though it does not authorize editing. Keep the editing password private too: an authenticated editor can change settings, retrieve or regenerate the installation link, or delete the profile. Raw API keys, the saved AIOMetadata URL, and password hashes are never returned by the profile API.

Each profile has its own Elysium client, provider client, private metadata, search caches and playback caches. Public Cinemeta metadata is shared separately; private AIOMetadata results, authenticated release lookups, and playback caches remain scoped to their profile. The separate AllDebrid/Debrid-Link job registry is keyed by provider, account-credential hash and source-link hash: different accounts cannot reuse one another's jobs, while profiles using the same account and source can share an in-flight job and receive the same resolved URL. Native 1Fichier shares account pacing and successful account-check expiry for the same credential, indexed by its hash, with an additional process-wide concurrency limit and IP cooldown. Saved changes increment a revision and invalidate the affected cached add-on. The server checks profile validity on every authenticated request and checks the revision again after stream lookup or playback resolution, so an in-flight request using an obsolete or revoked profile cannot return its result. Concurrent stale edits are rejected instead of overwriting newer settings. Application logs contain sanitized error codes only. `.env`, keys, databases and local data are excluded from Git; Docker copies only application files.

## Playback workflow

1. The player requests a movie or episode ID, such as the IMDb episode `tt0903747:1:1`. A profile with AIOMetadata configured also accepts `tmdb:` and `tvdb:` identifiers.
2. The selected metadata source supplies title information and identifiers. The add-on validates the identity, searches Elysium `/api/v1/titles` by name, and matches type and available IMDb, TMDB or TVDB IDs. A unique exact name/year match is used only when a comparable ID is unavailable; conflicting IDs and ambiguous mappings are rejected. Explicit season/episode numbering is retained rather than converted to another episode order.
3. It reads matching `/api/v1/ddls` pages and filters series releases to the requested episode. `S01E02` and `1x02` filenames are supported; season packs, multi-episode releases, and known archives are excluded.
4. The player receives quality, languages, size and private playback URLs. Listing streams does not unlock links or increment download counts.
5. When a playback endpoint is requested, the add-on captures Elysium’s download redirect **without forwarding its bearer token**, sends the 1Fichier link to the selected debrid provider or directly to the 1Fichier Premium API, and redirects the player to the resolved media URL. A client's preload request can trigger this before Play is pressed; merely listing stream options does not.

| Provider | Resolution workflow |
| --- | --- |
| AllDebrid | `POST /v4/link/unlock`; poll `/v4/link/delayed` when needed. |
| Real-Debrid | `POST /rest/1.0/unrestrict/link`; use the returned `download` URL. |
| Debrid-Link | `POST /api/v2/downloader/add`; use `downloadUrl`, polling `/downloader/list` for a processing job. |
| Premiumize | `POST /api/transfer/directdl`; use the single video entry in `content`. No cloud transfer is created. |
| 1Fichier Premium (experimental) | `POST /download/get_token.cgi`; request a reusable HTTPS link with `single: 0`, `no_ssl: 0`, `cdn: 0`. |

There is no automatic provider/account fallback. The provider must return one unambiguous directly playable video file. Archives, password-protected links and season-pack browsing are not supported. Releases with no filename extension can appear as options, but the resolved file must have a supported video extension. When matching is uncertain, no streams are returned.

Elysium’s download endpoint increments `downloads_count` and records an activity entry according to its documentation. Playback resolution calls it when no hoster link is cached. Completed lookup lifetimes are configurable under [Advanced caching](#advanced-caching); concurrent requests share work **within one profile**. The server retains at most `PROFILE_CACHE_MAX_ENTRIES` idle profile instances (default `100`) and pins active UUID/revision instances until their work actually finishes. An idle instance expires after the greater of 30 minutes and its longest configured cache lifetime; using it renews that idle period. Restart or idle eviction can lose its private lookup caches, even when a longer lookup lifetime was selected. Authenticated responses use `private, no-store`.

AllDebrid and Debrid-Link processing jobs are held separately from profile instances. Selecting the stream again resumes a retained job, including after profile-cache eviction. Job records last at most 30 minutes for AllDebrid or 24 hours for Debrid-Link; restarting the process loses these in-memory records. The registry is bounded separately by `PENDING_JOB_MAX_ENTRIES`, validates the size of retained job fields, and does not evict unexpired jobs to admit new ones. These operational records are outside `CACHE_MAX_MB`. If a submission fails ambiguously after it may have reached the provider, a five-minute marker prevents an immediate duplicate submission. It cannot determine whether the provider accepted that request. Polling, queue waits and upstream calls remain subject to the playback deadline.

## Verify

```sh
npm run check
```

The offline tests cover provider contracts, metadata identity/numbering, matching, pagination, delayed jobs, redirects, separate-account caches and configurable lifetimes, encrypted persistence, password hashing, scoped sessions and expiry, stable-URL edits, explicit link regeneration, in-flight changes/revocation, origin checks, request limits, legacy profile migration, and single-account mode. GitHub Actions runs the same checks without account secrets. These tests use mock providers and do not replace the live checklist above.

For a saved profile, put its private URL in `SMOKE_MANIFEST_URL` in your local `.env`, start/reach the server, then:

```sh
npm run smoke
SMOKE_ID=tt0903747:1:1 npm run smoke
npm run smoke -- --resolve
```

The default smoke check requests the manifest and stream list. `--resolve` resolves **one** release without following the final media redirect or downloading video; this can increment Elysium’s download counter and consume provider resources. URLs and credentials are omitted from its output. A successful resolve is not a full playback or codec test. Repeat through a separate saved configuration for each provider, then test in the actual players. `GET /health` checks server availability, not upstream account/host access.

## Existing single-account installations

Existing `.env` files with `ADDON_TOKEN` and no `APP_MODE` keep their previous behavior. To explicitly use it, set `APP_MODE=single`, `ELYSIUM_API_KEY`, a random `ADDON_TOKEN` (32–128 URL-safe characters), and the chosen provider’s key below. `CONFIG_ENCRYPTION_KEY` and the database are unused in single mode; there is no configuration website.

| `DEBRID_PROVIDER` | Required provider key |
| --- | --- |
| `alldebrid` (default) | `ALLDEBRID_API_KEY` |
| `realdebrid` | `REALDEBRID_API_KEY` |
| `debridlink` | `DEBRIDLINK_API_KEY` |
| `premiumize` | `PREMIUMIZE_API_KEY` |
| `onefichier` (experimental) | `ONEFICHIER_API_KEY` |

`MAX_STREAMS` defaults to 30 (1–100); `ELYSIUM_LANGUAGE` optionally sets the exact Elysium language filter. `AIOMETADATA_MANIFEST_URL` optionally selects your personal AIOMetadata configuration; leave it blank to keep Cinemeta. Install `PUBLIC_BASE_URL/<ADDON_TOKEN>/manifest.json`. Changing a provider requires a restart and refreshed installation; stale provider-specific playback URLs are rejected. Changing `ADDON_TOKEN` revokes the old personal endpoint. In single mode, `npm run smoke` without `SMOKE_MANIFEST_URL` checks upstream accounts and stream lookup directly.

To migrate to the hosted website, set `APP_MODE=multi`, add a stable `CONFIG_ENCRYPTION_KEY`, and restart. Create a profile in the page and reinstall its new URL. Remove obsolete owner credentials from `.env`. Old single-mode installation URLs are not automatically imported.

## API references

- [Elysium REST API](https://elysium-les5zamis.com/api/docs)
- [AllDebrid API](https://docs.alldebrid.com/)
- [Real-Debrid API](https://api.real-debrid.com/)
- [Debrid-Link API](https://debrid-link.com/api_doc/)
- [Premiumize API](https://www.premiumize.me/api)
- [Stremio add-on protocol](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/protocol.md)

This is an independent integration, not an official project of Elysium, Stremio, Nuvio, AIOStreams, or any of the supported playback providers.
