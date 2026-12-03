# Elysium HTTP for Stremio

A self-hosted add-on for Stremio, Nuvio and AIOStreams. Each user connects their own Elysium account, then installs a private manifest URL. It searches Elysium’s [HTTP API](https://elysium-les5zamis.com/api/docs) and plays its already-resolved 1Fichier download URLs directly. It does not provide a catalog, use Usenet, or proxy/cache video files.

**Optional, experimental providers:** AllDebrid, Real-Debrid, Debrid-Link, Premiumize, and 1Fichier Premium. Enable one only to resolve ordinary share links; no extra provider account is needed for Elysium direct mode. This is an independent integration, not an official service.

Elysium download URLs are reused by default. On later `/play` requests, cached URLs are checked with `HEAD` at most once per minute by default; fresh URLs are not probed. A `404` or `410` triggers one regeneration; other outcomes (including `403`, `429` or timeouts) retain the URL. The add-on cannot detect player failures unless playback returns through `/play`. **Advanced → caching** can instead set a fixed duration; optional-provider URLs always use that duration. Old profiles using the 60-second default move to reuse; custom durations stay fixed.

Metadata, title matches and release lists refresh independently (defaults: 1 hour, 6 hours and 5 minutes). Unchanged saves do nothing; edits invalidate only affected data. **Advanced → caching** also lets you clear search results or playback links explicitly. Caches survive idle profile eviction, but not an app restart; retained entries remain subject to capacity limits.

## Self-host without Docker

Requires Git, **Node.js 24.5+** (use the current Node 24 LTS release), npm, and persistent writable storage. There are no npm dependencies or build steps. Run one application process; replicas would need coordinated jobs, limits and storage.

These steps work without root access, including on a seedbox such as Whatbox. Check `node --version`; Whatbox’s [Node guide](https://whatbox.ca/wiki/nodejs) describes its environment.

```sh
git clone https://github.com/nicpaesk/stremio-elysium-http.git
cd stremio-elysium-http
npm run init
```

`init` creates a private `.env` and encryption key, and refuses to overwrite an existing file. Edit `.env`:

```dotenv
APP_MODE=multi
HOST=127.0.0.1
PORT=17000
PUBLIC_BASE_URL=https://elysium.example.com
DATA_DIR=./data
```

Choose a free port; `17000` is an example. **Keep the generated `CONFIG_ENCRYPTION_KEY` unchanged.** Visitors enter their own service API keys on the website; leave the owner/provider key fields in `.env` blank.

Put HTTPS in front of the local HTTP port:

- **Whatbox:** add a custom app for that port through [Managed Links](https://whatbox.ca/wiki/Managed_Links), then use its exact HTTPS origin as `PUBLIC_BASE_URL`.
- **Other hosts:** point a dedicated hostname at your server and configure its reverse proxy to forward to `127.0.0.1:17000`. The app must be served at the hostname’s root, not under a URL subpath.
- Allow at least 90 seconds for responses. Disable proxy caching and request-path/body logging: installation URLs contain private tokens. The player must reach the add-on without an additional browser login.
- Set `TRUST_PROXY_HOPS=1` only with exactly one trusted proxy and no direct external access to Node’s port; otherwise use the actual trusted chain or leave it at `0`.

Start from the repository directory:

```sh
npm start
```

Open `PUBLIC_BASE_URL/configure`. For a local-only trial, use `PUBLIC_BASE_URL=http://localhost:17000` instead of setting up HTTPS.

To survive SSH logout, run `screen -S elysium` before `npm start`; detach with **Ctrl+A, D** and reconnect with `screen -r elysium`. Screen does not restart the app after a reboot: use your host’s startup facility or a user service with this repository as its working directory.

## Docker alternative

Use the same repository and `.env`. If Node is unavailable, create `.env` with `cp .env.example .env`, run `chmod 600 .env`, and paste the output of `openssl rand -hex 32` into `CONFIG_ENCRYPTION_KEY`. Set the HTTPS origin as above.

```sh
docker compose up --build -d
```

The supplied Compose file fixes the local port at **7000** and stores profiles in the `addon_data` volume. Forward your HTTPS proxy to `127.0.0.1:7000`; changing `PORT` in `.env` does not change this Compose mapping.

## Configure and install

Open the website, enter your Elysium **API key**, leave **Elysium direct** selected, and choose an editing password. Elysium keys are created in [account settings](https://elysium-les5zamis.com/account/settings). Extra accounts are under **Optional providers · experimental**; selecting Elysium direct on an existing profile removes its saved provider key when you save. Save the resulting UUID and password, then install the manifest URL in your player. For AIOStreams, use **Custom addon** and enable HTTP streams.

Keep the installation URL private and use a host you trust: the URL grants streaming access, and the server needs usable account credentials. Reopen **Configure** in your player to edit. Normal edits keep the same URL; regenerating it requires reinstalling. There is no password-reset service.

Cinemeta is the default metadata source. For AIOMetadata/TMDB/TVDB, enter your personal AIOMetadata manifest URL under **Advanced → metadata**, even if you already configured it in AIOStreams. It needs direct outbound HTTPS/DNS and consistent episode numbering; alternative episode orders are not automatically translated. Refresh the installed manifest after changing metadata sources.

## Updates, backups and settings

Before updating, stop the app with **Ctrl+C** (Node) or `docker compose stop` (Docker), then back up the **entire data directory** (or Docker volume). Back up the original encryption key separately; both are needed to restore profiles.

```sh
git pull --ff-only
npm start
```

For Docker, restart with `docker compose up --build -d` instead. Preserve `.env` and the data volume; **never use `docker compose down -v` for an upgrade**. Do not rerun initialization or replace the encryption key.

[`.env.example`](.env.example) lists the cache, capacity and timeout controls. Edit your existing `.env` and restart to apply changes. `PRIVATE_CACHE_MAX_ENTRIES` bounds private lookup entries across all profiles (default 10,000); public Cinemeta has separate `PUBLIC_METADATA_CACHE_MAX_ENTRIES` and `PUBLIC_METADATA_CACHE_MAX_MB` limits. All data caches also share `CACHE_MAX_MB`. These limits concern lookup data and URLs, not video buffering or a hard limit on total RAM. Load-test your host before serving 1,000 active users.

`GET /health` checks that the app is running. `npm run check` runs offline checks. To test a deployed profile, set its private URL as `SMOKE_MANIFEST_URL` in `.env` and run `npm run smoke`; adding `-- --resolve` unlocks one stream and can consume provider quota.

For a personal installation without the configuration website, use `APP_MODE=single`, your `ELYSIUM_API_KEY`, and `DEBRID_PROVIDER=none`. Generate `ADDON_TOKEN` with `openssl rand -hex 32`, then install `PUBLIC_BASE_URL/<ADDON_TOKEN>/manifest.json`. Existing configurations keep their selected provider until you change it.

## License

[MIT](LICENSE). Node.js and the Docker base image retain their own licenses and third-party notices. [Provider logos](public/logos/NOTICE.md) retain their owners’ rights.
