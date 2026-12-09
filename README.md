# tarkovTrackerAddon (Raid Briefing)

A companion for [TarkovTracker](https://tarkovtracker.org). It reads your progress with your API token and shows:

- **Briefing:** for the map you pick, your open objectives there (sorted by Kappa, then by how many tasks they unlock), which keys and quest gear to bring, and the items you still need that can spawn as loose loot on that map.
- **Hideout:** every station's next level: ready to build, which items are missing, or what's blocking it. Plus the bottleneck items and a rough rouble cost. You get a banner (and a desktop notification, if you allow it) when an upgrade becomes ready.
- **Stash counts:** one count per item, shared by every upgrade that needs it, so nothing is counted twice. Copy the numbers from the in-game upgrade screen; the game already counts items inside backpacks, rigs and cases. Counts go to the nearest upgrades first, and found-in-raid copies go to FIR requirements first. When you mark a level built on TarkovTracker, its items are subtracted automatically.

Works for PvP, PvE and seasonal tokens (`PVP_`, `PVE_`, `SZN_`).

## Two modes

| | Single-player | Shared |
|---|---|---|
| Turned on by | setting `TT_TOKEN` (or a `token.txt`) | leaving `TT_TOKEN` empty |
| Sign-in | none; optional page password (`RB_PASSWORD`) | every player signs in with their own TarkovTracker token |
| Stash counts | one set, in `stash.json` | one set per player, in `users/` |
| New players | n/a | need an invite code (`INVITE_CODE`) the first time |

In shared mode a player's token stays in an HttpOnly cookie in their own browser. The server uses it to read their progress from TarkovTracker and never writes it to disk.

## Host it for your friends (Portainer + nginx + Cloudflare)

**1. The stack.** In Portainer: **Stacks → Add stack → Repository**
- **Repository URL:** `https://github.com/Jonasw17/tarkovTrackerAddon`
- **Repository reference:** `refs/heads/main`
- **Compose path:** `docker-compose.yml`
- **Environment variables:**
  - `INVITE_CODE` = a code you give your friends (several codes: `code1,code2`)
  - `TRUST_PROXY` = `true` (it's behind nginx)
  - `BIND_ADDRESS` = `127.0.0.1`, but only if nginx runs directly on this server (not in Docker, and not Nginx Proxy Manager forwarding to the server's IP)
  - leave `TT_TOKEN` and `RB_PASSWORD` **empty**
  - optional: `MAX_USERS` (default 50), `REQUIRE_READ_ONLY=true` to refuse tokens that can also change progress

**2. Cloudflare.**
- **DNS:** add an `A` record, e.g. `tarkov` → your server's public IP, with the proxy on (orange cloud).
- **SSL/TLS → Overview:** Full (strict).
- **SSL/TLS → Origin Server → Create certificate**, then save it on the server as `/etc/ssl/cloudflare/origin.pem` and `origin.key`. If you already have an origin certificate covering `*.yourdomain`, use that one.

**3. nginx.** If nginx runs directly on the server:
```sh
sudo sh deploy/nginx/cloudflare-realip.sh          # skip if you already set up Cloudflare real IPs
sudo cp deploy/nginx/tarkov-tracker-addon.conf /etc/nginx/sites-available/
sudo nano /etc/nginx/sites-available/tarkov-tracker-addon.conf   # set your domain and cert paths
sudo ln -s /etc/nginx/sites-available/tarkov-tracker-addon.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```
If **nginx runs in Docker** too, `127.0.0.1` means the nginx container itself. Either put both containers on the same Docker network and use `proxy_pass http://tarkov-tracker-addon:7777;`, or leave `BIND_ADDRESS` at its default and proxy to the server's LAN IP. With **Nginx Proxy Manager**: add a proxy host for your domain that forwards to the server's IP, port 7777 (leave `BIND_ADDRESS` unset).
- *Details:* Block Common Exploits on, **Cache Assets off** (otherwise browsers can keep an old `app.js` after an update), Websockets off.
- *SSL:* your certificate, Force SSL and HTTP/2 on. Set Cloudflare's SSL mode to Full (strict), or Force SSL loops.
- *Advanced (gear icon):* paste the output of `sh deploy/nginx/cloudflare-realip.sh -` (the `set_real_ip_from` lines and `real_ip_header CF-Connecting-IP;`), so the app sees visitors' real IPs.

**4. Invite your friends.** Send them the link and the invite code. On the sign-in page they paste a TarkovTracker token. Tell them to make a **read-only** token for it (see "Tokens"). The invite code is only asked the first time; after that their token is enough.

**5. Looking after it.**
- Start, stop and restart it from Portainer like any other container. It comes back after a reboot unless you stopped it.
- **Updating automatically:** in the stack, set **Repository reference** to `refs/heads/deploy` and turn on **GitOps updates** (Polling, e.g. every 5m). After every push to `main`, GitHub builds the image and only then moves the `deploy` branch, so Portainer redeploys once the new image is ready. `pull_policy: always` makes the redeploy fetch it; Portainer's paid *Re-pull image* switch isn't needed.
- **Updating by hand:** wait until the build on the repo's Actions tab is green, then **Pull and redeploy**.
- **Your data is safe across updates:** it lives in the stack's volume (`<stack name>_tarkov-data`), not in the container. It's only lost if you delete the stack together with its volume, or rename the stack (that creates a new, empty volume). The app also keeps a copy of each player's counts per day for 14 days in `/data/backups`.
- **Who has signed up:** `docker exec tarkov-tracker-addon ls /data/users` (one file per player and game mode; each file also holds the player's display name).
- **Removing a player:** delete their file in `/data/users`. They're signed out and need an invite code again.
- **Changing the invite code** only affects new sign-ups.
- Players can download a backup of their counts, restore one, sign out, or delete their data from the `⋯` menu.

**Moving your own counts from single-player mode:** run the current version in single-player mode once (it notes which TarkovTracker account the counts belong to), then switch to shared mode. The first time you sign in with a token from the same account and game mode, your counts are carried over automatically. A backup from `⋯` → *Download a backup of my counts* works too.

## Host your own copy

Anyone can run their own copy with Docker. The image is published to GitHub's registry:
```sh
TT_TOKEN=PVP_yourtoken docker compose up -d
```
Then open `http://<server-ip>:7777`. In Portainer, paste `docker-compose.yml` into **Stacks → Add stack → Web editor** and set `TT_TOKEN` (and `RB_PASSWORD` if others on your network shouldn't see it). Leave `TT_TOKEN` empty to run it in shared mode for your own group, as above.

To build the image yourself instead: `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

## Run it on your PC
Double-click `start.bat` (needs Node.js 18+). It opens http://localhost:7777. Put your token in `token.txt` for single-player mode, or leave it out and sign in on the page.
`start-phone.bat` also makes it reachable from your phone on the same Wi-Fi. On Linux or Mac, use `./start.sh` (add `--lan` to reach it from other devices).
It doesn't need to run on the PC that has Tarkov.

## Run it on Linux without Docker
Needs Node.js 18+. Copy `.env.example` to `.env` and fill it in, then either run `./start.sh` or install `deploy/tarkov-tracker-addon.service`. That service expects a `tarkov` user with the repo in `/home/tarkov/tarkovTrackerAddon`: `sudo cp deploy/tarkov-tracker-addon.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now tarkov-tracker-addon`.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `TT_TOKEN` | empty | Your token. Set = single-player mode. Empty = shared mode. |
| `RB_PASSWORD` | empty | Asks for this password before showing the page (any username). Mainly for single-player mode on a LAN. |
| `INVITE_CODE` | empty | Shared mode: code(s) new players need, comma separated. Empty = anyone who can reach the page can sign up. |
| `MAX_USERS` | `50` | Shared mode: sign-up limit. |
| `REQUIRE_READ_ONLY` | `false` | Shared mode: refuse tokens that can also change progress. |
| `TRUST_PROXY` | `false` | `true` behind nginx, so it sees the visitor's IP and knows the page is on https. Only when the app can't be reached except through the proxy. |
| `COOKIE_SECURE` | `false` | Forces the Secure flag on the sign-in cookie. Automatic with `TRUST_PROXY` behind https. |
| `BIND_ADDRESS` | `0.0.0.0` | Docker only: which host address the port is published on. |
| `PORT` | `7777` | Port. |
| `HOST`, `DATA_DIR` | | Without Docker: address to listen on, and where data is kept. |

## Tokens
Make a TarkovTracker token for this app with **only the permission to read progress**. The app never writes anything to TarkovTracker. A token that can also write progress works too, but if it leaked, someone could change your TarkovTracker progress with it. It can't touch your Tarkov account or your TarkovTracker login, and you can revoke it on TarkovTracker at any time. Each TarkovTracker account can have 3 tokens and 1,000 API reads per day; this app uses at most one read per minute while the page is open.

## Files
- `token.txt`: your token, for single-player mode without `TT_TOKEN`. Ignored by git.
- `.env`: settings for `start.sh` and the systemd service. Ignored by git; see `.env.example`.
- `stash.json` (single-player) or `users/*.json` (shared): stash counts. In Docker they're in the `tarkov-data` volume; deleting the volume deletes them.
- `secret.key`: random key for the in-memory session cache. Created automatically.
- `cache/`: tarkov.dev game data, refreshed every 6 hours.

## Good to know
- Without nginx and https, keep it on your home network or behind a VPN like Tailscale. Don't forward port 7777 to the internet directly.
- Desktop notifications only work on `localhost` or `https`. The "Ready to build" banner always shows.
- If the page hangs at "Loading" behind Cloudflare, turn off Rocket Loader for this hostname.

## Notes
- Quests: TarkovTracker's Sync Logs / Live Auto-Sync, in a browser tab on your gaming PC.
- Hideout: mark levels as built on tarkovtracker.org. Item counts live here, because TarkovTracker's API can't write hideout items.
- Items you haven't counted fall back to your TarkovTracker ticks. "Start from my TarkovTracker ticks" fills them in as a starting point.
- The briefing uses the tasks TarkovTracker marks as **active**. "+ maybe available" adds tasks whose prerequisites look met. That list is a guess, because newer quests can unlock through trader dialogue, which isn't in the data.

## Credits
Game data from [tarkov.dev](https://tarkov.dev), progress from [TarkovTracker](https://tarkovtracker.org). Not affiliated with Battlestate Games, tarkov.dev or TarkovTracker. MIT licensed.
