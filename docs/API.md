# Mimir API

All responses are JSON. The extension sends two headers with every request:

- `X-Mimir-Device`: the device name, URL-encoded.
- `X-Mimir-Version`: the extension version.

If the server runs with `MIMIR_TOKEN`, the sync endpoints marked with 🔒 also need
`Authorization: Bearer <token>`.

## Sync

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET 🔒 | `/api/bookmarks` | `?rev=` the client's last revision | `{rev, updated, device, roots}` |
| PUT 🔒 | `/api/bookmarks` | `{device, base, roots}` | `{rev}`, or `409` if `base` is not the current revision |
| POST 🔒 | `/api/history` | `{device, items: [{url, title, time}]}` | `{added}`; only `http` and `https` URLs are kept, tracking parameters are removed, and a visit no newer than the device's last visit to that page is ignored |
| GET 🔒 | `/api/history` | `?q=&limit=` (limit up to 1000) | `{total, visits, items}`, one item per page, most recently visited first. Each item: `{url, title, time, device, count, devices: {name: {count, last}}, recent: [{t, d}]}`; `time` and `device` are those of the last visit |
| POST 🔒 | `/api/tabs` | `{device, tabs: [{url, title}]}` | `{tabs}` |
| GET 🔒 | `/api/tabs` | | open tabs per device |
| POST 🔒 | `/api/send` | `{to, url, title}` | `{id}` |
| GET 🔒 | `/api/inbox` | | tabs sent to this device; emptied on read |

`roots` maps `bookmarks-bar`, `other` and `mobile` to nodes of the form
`{title, url}` (a bookmark) or `{title, children}` (a folder).

## Dashboard

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/` | | the dashboard page |
| GET | `/api/status` | | devices, counts, stats, backups and the extension version |
| GET | `/api/versions` | | bookmark versions, newest first |
| POST | `/api/restore` | `{rev}` | `{rev}` of the new version made from the old one |
| GET | `/api/backup` | `?name=data-YYYY-MM-DD.json` | the backup file |
| GET | `/api/extension` | | `{version, url}` |
| GET | `/api/extension.zip` | | the extension the server was built with |
| GET | `/api/ping` | | `{name: "mimir"}` |

## Data directory

| Path | |
|---|---|
| `data.json` | bookmarks, history pages and daily visit counts |
| `data-before-pages.json` | the old per-visit `data.json`, if the server converted one |
| `devices.json` | last seen, versions and browsers of each device |
| `tabs.json`, `inbox.json` | open tabs and tabs waiting to be delivered |
| `versions/rev-N.json`, `versions.json` | bookmark versions and their index |
| `backups/data-YYYY-MM-DD.json` | one copy of `data.json` per day |
