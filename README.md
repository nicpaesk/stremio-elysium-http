# Elysium HTTP for Stremio

A self-hosted add-on for Stremio, Nuvio and AIOStreams. Each user connects their own Elysium account and playback provider, then installs a private manifest URL. It searches Elysium’s [HTTP API](https://elysium-les5zamis.com/api/docs) and resolves 1Fichier links. It does not provide a catalog, use Usenet, or proxy/cache video files.

Providers: **AllDebrid, Real-Debrid, Debrid-Link, Premiumize, and direct 1Fichier Premium (experimental)**. This is an independent integration, not an official service.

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

Open the website, enter service **API keys** (not account passwords), and choose an editing password. Elysium keys are created in [account settings](https://elysium-les5zamis.com/account/settings). Save the resulting UUID and password, then install the manifest URL in your player. For AIOStreams, use **Custom addon** and enable HTTP streams.

Keep the installation URL private and use a host you trust: the URL grants streaming access, and the server needs usable account credentials. Reopen **Configure** in your player to edit. Normal edits keep the same URL; regenerating it requires reinstalling. There is no password-reset service.

Cinemeta is the default metadata source. For AIOMetadata/TMDB/TVDB, enter your personal AIOMetadata manifest URL under **Advanced → metadata**, even if you already configured it in AIOStreams. It needs direct outbound HTTPS/DNS and consistent episode numbering; alternative episode orders are not automatically translated. Refresh the installed manifest after changing metadata sources.

## Updates, backups and settings

Before updating, stop the app with **Ctrl+C** (Node) or `docker compose stop` (Docker), then back up the **entire data directory** (or Docker volume). Back up the original encryption key separately; both are needed to restore profiles.

```sh
git pull --ff-only
npm start
```

For Docker, restart with `docker compose up --build -d` instead. Preserve `.env` and the data volume; **never use `docker compose down -v` for an upgrade**. Do not rerun initialization or replace the encryption key.

[`.env.example`](.env.example) lists the cache, capacity and timeout controls. Edit your existing `.env` and restart to apply changes. Public Cinemeta cache size is controlled by `PUBLIC_METADATA_CACHE_MAX_ENTRIES` and `PUBLIC_METADATA_CACHE_MAX_MB`. Cache limits concern lookup data and URLs, not video buffering or a hard limit on total RAM. Load-test your host before serving 1,000 active users.

`GET /health` checks that the app is running. `npm run check` runs offline checks. To test a deployed profile, set its private URL as `SMOKE_MANIFEST_URL` in `.env` and run `npm run smoke`; adding `-- --resolve` unlocks one stream and can consume provider quota.

For a personal installation without the configuration website, use `APP_MODE=single` and the account fields in `.env.example`. Generate `ADDON_TOKEN` with `openssl rand -hex 32`, then install `PUBLIC_BASE_URL/<ADDON_TOKEN>/manifest.json`.

## Before relying on playback

**Live-test all five providers: AllDebrid, Real-Debrid, Debrid-Link, Premiumize and 1Fichier Premium. Test a movie, an episode, seeking, and pause/resume in your actual player. These checks are still outstanding; passing API authentication or offline tests does not establish playback compatibility.**

- Provider requests originate from the server, while the player normally downloads directly. Datacenter/IP restrictions and current 1Fichier support can prevent playback even with valid premium accounts.
- **Prefer debrid while direct 1Fichier remains experimental.** [API flood/IP locks have been reported](https://github.com/rclone/rclone/issues/8331#issuecomment-3821903743); this does not prove that repeated seeks on an existing media URL are throttled. Test rapid seeks, sustained playback and resume on your intended network.
- Elysium’s download endpoint records a download. Player preloading can trigger resolution before you press Play. Stopping this add-on does not revoke media URLs already issued by a provider.
- If settings appear stale, refresh the player/AIOStreams cache too. Restarting this app loses its in-memory caches and pending-job records, but preserves saved profiles.

## License

[MIT](LICENSE). Node.js and the Docker base image retain their own licenses and third-party notices.
