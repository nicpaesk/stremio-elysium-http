# Elysium HTTP for Stremio

A private, self-hosted Stremio add-on that finds movie and episode releases through Elysium's **HTTP REST API** and resolves their 1Fichier links with **AllDebrid**. It uses no Newznab or Usenet endpoints.

## Requirements

- Node.js 24 or Docker. There are no npm dependencies.
- An Elysium API key from **Account settings → Clés API**.
- An AllDebrid API key and a subscription that supports the selected file host.
- Stremio Desktop, Android, or another client capable of playing the returned file's codecs. Most releases are MKV; browser-only playback is not guaranteed.

## Run locally

```sh
git clone https://github.com/nicpaesk/stremio-elysium-http.git
cd stremio-elysium-http
cp .env.example .env
chmod 600 .env
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Edit `.env`: set `ELYSIUM_API_KEY`, `ALLDEBRID_API_KEY`, and the generated `ADDON_TOKEN`. Keep `PUBLIC_BASE_URL=http://localhost:7000` when Stremio and the add-on run on the same computer.

```sh
npm start
```

In Stremio's add-on search/install field, paste:

```text
http://localhost:7000/<ADDON_TOKEN>/manifest.json
```

Replace `<ADDON_TOKEN>` with your generated token. Open an existing movie or episode in Stremio to see **Elysium · AD** stream options. This is a stream provider; it does not add a separate catalog.

For a different device, set `PUBLIC_BASE_URL` to an address that device can reach and reinstall using that address. For remote access, use an HTTPS reverse proxy. The installation URL grants access to your add-on and must remain private. Avoid logging URL paths at the reverse proxy. The Cloud workspace's authenticated preview is for setup/testing and cannot serve as a normal Stremio installation endpoint.

## Docker

Create `.env` as above, then:

```sh
docker compose up --build -d
```

The compose file binds port 7000 to the host's loopback interface. For LAN access, change that binding deliberately and set `PUBLIC_BASE_URL` to your reachable address. For HTTPS, put a reverse proxy in front of this port. The container runs as a non-root user and receives keys only at runtime.

AllDebrid can require email confirmation of a new connection (`AUTH_BLOCKED`) or reject datacenter/server IPs (`NO_SERVER`). If the latter occurs, run the add-on on an allowed connection, such as the computer where you use Stremio. This add-on redirects playback to AllDebrid; it does not proxy video traffic or bypass AllDebrid's connection restrictions.

## How it works

1. Stremio requests a movie IMDb ID or an episode ID such as `tt0903747:1:1`.
2. The add-on asks Cinemeta for metadata, then searches Elysium `/api/v1/titles` by name. It selects the correct media type and matches the TMDB ID. A unique exact name/year match is used only when a comparable ID is unavailable; conflicting IDs are rejected.
3. It reads all matching `/api/v1/ddls` pages and filters series releases to the requested episode. `S01E02` and `1x02` filenames are supported. Season packs, multi-episode releases, and known archives are excluded.
4. Stremio receives quality, audio/subtitle languages, file size, and a private playback URL. Listing options does not unlock links or increment download counts.
5. On playback, the add-on follows Elysium's download redirect **without forwarding its bearer token**, sends the 1Fichier URL to AllDebrid `/v4/link/unlock`, and redirects the player to the resolved media URL.

Elysium does not include raw hoster URLs in its normal list responses. Selecting a stream calls its download endpoint, which increments `downloads_count` and records an activity entry according to the API documentation.

Release lookups are cached for five minutes. Resolved playback URLs are cached for one minute. Concurrent requests share the same work. Delayed AllDebrid links are polled at five-second intervals for up to 25 seconds; selecting the stream again resumes the pending job. Authenticated HTTP responses use `private, no-store`.

Title searches depend on Elysium finding the Cinemeta name. The live API matched English names to localized title records during testing. If a title cannot be found or cannot be identified confidently, the add-on returns no streams rather than guessing. Only direct video files are supported; archive extraction, password-protected links, and season-pack browsing are not implemented. Releases without a filename extension can appear as options, but the resolved AllDebrid filename must have a supported video extension.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `ELYSIUM_API_KEY` | Elysium bearer token | Required |
| `ALLDEBRID_API_KEY` | AllDebrid bearer token | Required |
| `ADDON_TOKEN` | Private install/playback URL token, 32–128 URL-safe characters | Required |
| `PUBLIC_BASE_URL` | Origin reachable by Stremio, without a path | `http://localhost:7000` |
| `PORT` | Listening port | `7000` |
| `HOST` | Listening interface | `0.0.0.0` |
| `MAX_STREAMS` | Maximum options, sorted by resolution then release ID | `30` |
| `ELYSIUM_LANGUAGE` | Optional exact Elysium language filter | All languages |

Keys are sent in authorization headers. Neither provider key is included in the manifest, stream URL, application logs, or repository. Keep `.env` private; it is excluded from Git and Docker build contexts. The install token is a separate secret: changing it revokes old install URLs and requires reinstalling the add-on in Stremio.

## Verify

```sh
npm run check
npm run smoke
SMOKE_ID=tt0903747:1:1 npm run smoke
```

`npm run check` runs offline tests covering matching, pagination, authentication, redirect handling, delayed jobs, caching, and the HTTP endpoints. GitHub Actions runs the same check without account secrets.

The smoke check uses your configured keys to verify both accounts and find releases. To resolve one selected release without downloading the media:

```sh
npm run smoke -- --resolve
```

Resolution increments Elysium's download counter. A successful resolve confirms a media URL was returned; it does not prove codec compatibility or complete playback in every Stremio client.

`GET /health` checks that the HTTP server is running. It does not validate provider credentials. Provider failures produce a sanitized error code and message; logs intentionally omit raw requests, keys, and upstream responses.

## API references

- [Elysium REST API](https://elysium-les5zamis.com/api/docs)
- [AllDebrid API](https://docs.alldebrid.com/)
- [Stremio add-on protocol](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/protocol.md)
- [Stremio stream object](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/responses/stream.md)

This is an independent integration, not an official Elysium, AllDebrid, or Stremio project.
