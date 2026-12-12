<div align="center">

<img src="assets/logo/mimir.svg" width="96" alt="Mimir logo">

# Mimir

**Bookmark, history and tab sync for the Helium browser, on your own server.**

[Install](#install) · [Get started](#get-started) · [How sync works](#how-sync-works) · [API](docs/API.md) · [Tests](#tests)

<img src="docs/screenshots/dashboard-top.png" alt="The Mimir dashboard: devices, history stats and bookmarks">

</div>

> [!NOTE]
> Mimir is small and young. It is built for [Helium](https://helium.computer) and tested there;
> other Chromium-based browsers should work but are untested.

Helium has no built-in sync. Mimir is a single Go binary you run on a machine you own, plus an
extension for each browser. Your bookmarks stay the same everywhere, the history of every
device is one search away, and a page open on one machine can be sent to another. Everything
lives in one JSON file on your server, with daily backups.

## Features

- **Bookmark sync** in both directions. Changes go out two seconds after you make them.
- **Merging instead of overwriting.** Two devices editing at the same time keep both sets of changes, and a new device keeps its own bookmarks on its first sync.
- **History search across devices**, in the popup or by typing <kbd>m</kbd> <kbd>Space</kbd> in the address bar.
- **Open tabs** of your other devices, one click to open here.
- **Send a tab** to another device from the right-click menu.
- **Mass-delete guard:** if a device deletes 10 or more bookmarks at once, and at least 30% of them, nothing is pushed until you confirm or bring them back.
- **Bookmark versions:** the last 50 are kept, and any of them can be restored from the dashboard.
- **Dashboard** with devices, daily visits, top sites, a searchable bookmark tree, versions and backups.
- **Update notice** when a device runs an older extension than the server ships.
- **Small:** one Go file using only the standard library, and an extension with no dependencies or build step.

<table>
  <tr>
    <td width="33%"><img src="docs/screenshots/popup-history.png" alt="History of every device"><p align="center"><sub>History of every device</sub></p></td>
    <td width="33%"><img src="docs/screenshots/popup-tabs.png" alt="Open tabs of other devices"><p align="center"><sub>Open tabs elsewhere</sub></p></td>
    <td width="33%"><img src="docs/screenshots/popup-guard.png" alt="Mass-delete guard"><p align="center"><sub>Mass-delete guard</sub></p></td>
  </tr>
</table>

## Install

Mimir has two parts: the **server**, which you run once, and the **extension**, which you load in
every browser you want to sync.

### Server

| | |
|---|---|
| **Linux with systemd** | `./deploy.sh <ssh-host>` builds the server, copies it to the host and installs it as a service listening on `127.0.0.1:8585`. Needs Go and zip locally, and root or sudo on the host. |
| **Anything else** | `cd extension && zip -qr ../server/extension.zip . && cd ../server && go build -o mimir-server .`, then run `./mimir-server -addr 127.0.0.1:8585 -data ./data` |

Put an HTTPS reverse proxy in front of it. With Caddy that is three lines, see
[`server/Caddyfile.example`](server/Caddyfile.example).

> [!IMPORTANT]
> The dashboard and backup downloads have no login. Keep the server private: on a VPN such as
> Tailscale or WireGuard, or behind your proxy's authentication. Setting `MIMIR_TOKEN` on the
> server makes the sync endpoints require that token; enter the same token in the extension.

| Flag | Default | |
|---|---|---|
| `-addr` | `127.0.0.1:8585` | listen address |
| `-data` | `/var/lib/mimir` | data directory |
| `-keep` | `14` | daily backups to keep |
| `-versions` | `50` | bookmark versions to keep |
| `-max-history` | `200000` | history pages (distinct URLs) to keep; the least recently visited go first |

### Extension

1. Download the extension from your own server's dashboard (**Extension → Download**), or use the [`extension`](extension) folder from this repository.
2. Unzip it somewhere permanent, open `helium://extensions`, turn on **Developer mode** and choose **Load unpacked**.
3. Pin Mimir to the toolbar.

## Get started

1. **Connect.** Open Mimir → **Settings**, enter your server address and a name for this device, and press **Save**. The first sync merges this browser's bookmarks with the server's; nothing is deleted.
2. **Add your other devices** the same way, each with its own name. Bookmarks match up within a minute.
3. **Use it.** Type <kbd>m</kbd> <kbd>Space</kbd> in the address bar to search every device's history. Right-click a page → **Send with Mimir** to open it on another device. **Dashboard** in the popup opens the server's dashboard.

## How sync works

- **Bookmarks** (the bookmarks bar, other bookmarks and mobile bookmarks) are sent as one tree with a revision number.
  - A device that changed nothing takes the newer tree from the server.
  - A device with changes sends its tree and says which revision it started from. If another device got there first, the server refuses, and the device merges the two trees and tries again. Nothing is overwritten.
  - When both sides changed, items are merged, so nothing is lost; something deleted on one side can come back in that case.
- **History** is uploaded once per visit, starting with the last seven days, and searched on the server. It is not written into the other browsers' own history, because the extension API cannot set visit times.
  - The server keeps one entry per page: the number of visits from each device, the time of the last one, and the times of the last 20 visits. Two different pages on the same site stay separate entries.
  - Tracking parameters (`utm_*`, `fbclid`, `gclid` and similar) are removed first, so the same page reached through different links is one entry. Parameters that pick the content, such as `?v=` on YouTube, are kept.
  - A data file in the old one-entry-per-visit format is converted when the server starts, and the original is kept as `data-before-pages.json`.
- **Tabs:** each device reports its open tabs on every sync. A sent tab waits on the server until the receiving device picks it up.
- Devices sync every minute, two seconds after a bookmark change, and when the browser starts.

## Tests

[`tests/e2e.mjs`](tests/e2e.mjs) starts two Helium profiles against a local server and runs 28 checks:
setup through the popup, merging, concurrent offline edits, history search, open and sent tabs, both
answers of the mass-delete guard, version restore, the update notice and the dashboard.

`cd server && go test` checks how history is stored: tracking parameters, merging visits into pages,
resent visits, the page limit and converting the old format.

```sh
./mimir-server -addr 127.0.0.1:18585 -data /tmp/mimir-test -extension newer.zip &
cd tests && npm i puppeteer-core@24
node e2e.mjs /tmp/mimir-profiles /path/to/helium http://127.0.0.1:18585 <version inside newer.zip>
```

## Why "Mimir"

In Norse myth, Mímir guards the well of memory, and Odin goes to him to remember.

## License

[MIT](LICENSE)
