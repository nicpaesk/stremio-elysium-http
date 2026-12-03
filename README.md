# Elysium HTTP for Stremio

A private, self-hosted Stremio add-on that finds movie and episode releases through Elysium's **HTTP REST API** and resolves their 1Fichier links with **AllDebrid, Real-Debrid, Debrid-Link, or Premiumize**. Choose one provider per running instance. It uses no Newznab or Usenet endpoints.

## Live testing reminder

**DO NOT FORGET TO TEST ALL FOUR DEBRID INTEGRATIONS WITH REAL ACCOUNTS. Automated tests use simulated provider responses; successful Elysium searches do not establish successful playback. All four providers still need live playback verification.**

- [ ] **AllDebrid:** resolve a movie and an episode; start playback; seek/resume; retry after the generated URL expires.
- [ ] **Real-Debrid:** resolve a movie and an episode; start playback; seek/resume; retry after the generated URL expires.
- [ ] **Debrid-Link:** resolve a movie and an episode; start playback; seek/resume; retry after the generated URL expires; verify processing/retry handling if encountered.
- [ ] **Premiumize:** resolve a movie and an episode; start playback; seek/resume; retry after the generated URL expires.

**Run these checks from the intended hosting connection and Stremio device before marking a provider verified.** Record the test date and deployment in these checkboxes when completed. Provider host support, account quotas, and IP restrictions can change. See [Verify](#verify) for the account and link-resolution smoke commands.

## Requirements

- Node.js 24 or Docker. There are no npm dependencies.
- An Elysium API key from **Account settings → Clés API**.
- An API key for your chosen debrid provider and a subscription that supports 1Fichier.
- Stremio Desktop, Android, or another client capable of playing the returned file's codecs. Most releases are MKV; browser-only playback is not guaranteed.

## Run locally

```sh
git clone https://github.com/nicpaesk/stremio-elysium-http.git
cd stremio-elysium-http
cp .env.example .env
chmod 600 .env
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Edit `.env`: set `ELYSIUM_API_KEY`, the generated `ADDON_TOKEN`, and `DEBRID_PROVIDER` with its corresponding API key from the table below. Other provider keys may be left blank. Keep `PUBLIC_BASE_URL=http://localhost:7000` when Stremio and the add-on run on the same computer.

| Provider | `DEBRID_PROVIDER` | API key variable | Stream label |
| --- | --- | --- | --- |
| AllDebrid | `alldebrid` | `ALLDEBRID_API_KEY` | `AD` |
| Real-Debrid | `realdebrid` | `REALDEBRID_API_KEY` | `RD` |
| Debrid-Link | `debridlink` | `DEBRIDLINK_API_KEY` | `DL` |
| Premiumize | `premiumize` | `PREMIUMIZE_API_KEY` | `PM` |

For example, to use Real-Debrid:

```dotenv
DEBRID_PROVIDER=realdebrid
REALDEBRID_API_KEY=your_private_api_token
```

Use the provider's API key/token, not your account password. Real-Debrid and Debrid-Link also accept access tokens; expiring OAuth tokens must be refreshed externally and replaced in the configuration. This private add-on does not run an OAuth sign-in or refresh service.

Existing `.env` files without `DEBRID_PROVIDER` keep using AllDebrid. Changing providers requires restarting the add-on and refreshing/reinstalling it in Stremio to update its name and stream choices. Old provider-specific playback URLs are rejected after a switch; they cannot silently consume the newly selected account. Legacy AllDebrid playback URLs remain supported while AllDebrid is selected.

```sh
npm start
```

In Stremio's add-on search/install field, paste:

```text
http://localhost:7000/<ADDON_TOKEN>/manifest.json
```

Replace `<ADDON_TOKEN>` with your generated token. Open an existing movie or episode in Stremio to see **Elysium · AD**, **RD**, **DL**, or **PM** stream options for the configured provider. This is a stream provider; it does not add a separate catalog.

For a different device, set `PUBLIC_BASE_URL` to an address that device can reach and reinstall using that address. For remote access, use an HTTPS reverse proxy. The installation URL grants access to your add-on and must remain private. Avoid logging URL paths at the reverse proxy. The Cloud workspace's authenticated preview is for setup/testing and cannot serve as a normal Stremio installation endpoint.

## Docker

Create `.env` as above, then:

```sh
docker compose up --build -d
```

The compose file binds port 7000 to the host's loopback interface. For LAN access, change that binding deliberately and set `PUBLIC_BASE_URL` to your reachable address. For HTTPS, put a reverse proxy in front of this port. The container runs as a non-root user and receives keys only at runtime.

AllDebrid can require email confirmation of a new connection (`AUTH_BLOCKED`) or reject datacenter/server IPs (`NO_SERVER`). Other providers can also restrict server IPs, host access, or traffic. Use a connection permitted by your provider. This add-on redirects playback to the selected provider; it does not proxy video traffic, automatically enable Real-Debrid paid remote traffic, or bypass provider connection restrictions.

## How it works

1. Stremio requests a movie IMDb ID or an episode ID such as `tt0903747:1:1`.
2. The add-on asks Cinemeta for metadata, then searches Elysium `/api/v1/titles` by name. It selects the correct media type and matches the TMDB ID. A unique exact name/year match is used only when a comparable ID is unavailable; conflicting IDs are rejected.
3. It reads all matching `/api/v1/ddls` pages and filters series releases to the requested episode. `S01E02` and `1x02` filenames are supported. Season packs, multi-episode releases, and known archives are excluded.
4. Stremio receives quality, audio/subtitle languages, file size, and a private playback URL. Listing options does not unlock links or increment download counts.
5. On playback, the add-on captures Elysium's download redirect **without forwarding its bearer token**, sends the 1Fichier URL to the selected provider, and redirects the player to the resolved media URL.

| Provider | Resolution workflow |
| --- | --- |
| AllDebrid | `POST /v4/link/unlock`; poll `/v4/link/delayed` when needed. |
| Real-Debrid | `POST /rest/1.0/unrestrict/link`; use the returned `download` URL. |
| Debrid-Link | `POST /api/v2/downloader/add`; use `downloadUrl`, polling `/downloader/list` for a processing job. |
| Premiumize | `POST /api/transfer/directdl`; use the single video entry in `content`. No cloud transfer is created. |

The provider must return one unambiguous video file. Multi-video responses are rejected instead of choosing an arbitrary episode. There is no automatic fallback to another provider or account.

Elysium does not include raw hoster URLs in its normal list responses. Selecting a stream calls its download endpoint, which increments `downloads_count` and records an activity entry according to the API documentation.

Release lookups are cached for five minutes. Resolved playback URLs are cached for one minute. Concurrent requests share the same work. AllDebrid delayed jobs and Debrid-Link processing jobs are polled at five-second intervals with a 25-second polling window; selecting the stream again resumes a retained pending job. Pending IDs are kept in bounded memory for up to 30 minutes for AllDebrid and 24 hours for Debrid-Link, and are lost on restart. Provider request latency can extend the polling window. Authenticated HTTP responses use `private, no-store`.

Title searches depend on Elysium finding the Cinemeta name. The live API matched English names to localized title records during testing. If a title cannot be found or cannot be identified confidently, the add-on returns no streams rather than guessing. Only direct video files are supported; archive extraction, password-protected links, and season-pack browsing are not implemented. Releases without a filename extension can appear as options, but the resolved filename must have a supported video extension.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `ELYSIUM_API_KEY` | Elysium bearer token | Required |
| `DEBRID_PROVIDER` | `alldebrid`, `realdebrid`, `debridlink`, or `premiumize` | `alldebrid` |
| `ALLDEBRID_API_KEY` | AllDebrid bearer token | Required only when selected |
| `REALDEBRID_API_KEY` | Real-Debrid API/access token | Required only when selected |
| `DEBRIDLINK_API_KEY` | Debrid-Link API/access token | Required only when selected |
| `PREMIUMIZE_API_KEY` | Premiumize API key | Required only when selected |
| `ADDON_TOKEN` | Private install/playback URL token, 32–128 URL-safe characters | Required |
| `PUBLIC_BASE_URL` | Origin reachable by Stremio, without a path | `http://localhost:7000` |
| `PORT` | Listening port | `7000` |
| `HOST` | Listening interface | `0.0.0.0` |
| `MAX_STREAMS` | Maximum options, sorted by resolution then release ID | `30` |
| `ELYSIUM_LANGUAGE` | Optional exact Elysium language filter | All languages |

Keys are sent in authorization headers. Elysium and debrid credentials are not included in the manifest, stream URL, application logs, or repository. Keep `.env` private; it is excluded from Git and Docker build contexts. The install token is a separate secret: changing it revokes old install URLs and requires reinstalling the add-on in Stremio.

## Verify

```sh
npm run check
npm run smoke
SMOKE_ID=tt0903747:1:1 npm run smoke
```

`npm run check` runs offline tests covering matching, pagination, all four provider contracts, authentication, redirect handling, delayed jobs, caching, provider switching, and the HTTP endpoints. GitHub Actions runs the same check without account secrets.

The smoke check uses your configured keys to verify Elysium and the selected provider, then find releases. Account authentication alone does not establish access to 1Fichier. To resolve one selected release without downloading the media:

```sh
npm run smoke -- --resolve
```

To test another provider, set its key in `.env`, then override the selection for that command, for example:

```sh
DEBRID_PROVIDER=realdebrid npm run smoke -- --resolve
DEBRID_PROVIDER=debridlink SMOKE_ID=tt0903747:1:1 npm run smoke -- --resolve
DEBRID_PROVIDER=premiumize npm run smoke -- --resolve
```

These examples use POSIX shell syntax. On other shells, change `DEBRID_PROVIDER` and optionally `SMOKE_ID` in the environment or `.env` instead.

Resolution increments Elysium's download counter. A successful resolve confirms a media URL was returned; it does not prove codec compatibility or complete playback in every Stremio client.

`GET /health` checks that the HTTP server is running. It does not validate provider credentials. Provider failures produce a sanitized error code and message; logs intentionally omit raw requests, keys, and upstream responses.

## API references

- [Elysium REST API](https://elysium-les5zamis.com/api/docs)
- [AllDebrid API](https://docs.alldebrid.com/)
- [Real-Debrid API](https://api.real-debrid.com/)
- [Debrid-Link API](https://debrid-link.com/api_doc/)
- [Premiumize API](https://www.premiumize.me/api)
- [Stremio add-on protocol](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/protocol.md)
- [Stremio stream object](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/responses/stream.md)

This is an independent integration, not an official project of Elysium, Stremio, or any of the supported debrid providers.
