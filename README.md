# tarkovTrackerAddon (Raid Briefing)

A local companion for TarkovTracker (PvP). It reads your progress with your API token and shows:

- **Briefing:** for the map you pick, your open objectives there (sorted by Kappa, then by how many tasks they unlock), which keys and quest gear to bring, and the items you still need that can spawn as loose loot on that map.
- **Hideout:** every station's next level: ready to build, which items are missing, or what's blocking it. Plus the bottleneck items and a rough rouble cost. You get a banner (and a desktop notification, if you allow it) when an upgrade becomes ready.
- **Stash counts:** one count per item, shared by every upgrade that needs it, so nothing is counted twice. Copy the numbers from the in-game upgrade screen; the game already counts items inside backpacks, rigs and cases. Counts go to the nearest upgrades first, and found-in-raid copies go to FIR requirements first. When you mark a level built on TarkovTracker, its items are subtracted automatically.

## Run it
Double-click `start.bat` (needs Node.js 18+). It opens http://localhost:7777.
`start-phone.bat` also makes it reachable from your phone on the same Wi-Fi. On Linux or Mac, use `./start.sh` (add `--lan` to reach it from other devices).
It doesn't need to run on the PC that has Tarkov.

## Run it in Docker / Portainer (recommended for a server)
In Portainer: **Stacks → Add stack → Repository**
- **Repository URL:** `https://github.com/Jonasw17/tarkovTrackerAddon`
- **Repository reference:** `refs/heads/main`
- **Compose path:** `docker-compose.yml`
- **Environment variables:**
  - `TT_TOKEN` = your `PVP_…` token (required)
  - `RB_PASSWORD` = a password for the page (recommended; any username works)
  - `PORT` = only if 7777 is taken on the server

Deploy it, then open `http://<server-ip>:7777`. Start, stop and restart it from Portainer like any other container. It comes back on its own after a reboot unless you stopped it.

- **Your data** (stash counts and the game-data cache) lives in the `tarkov-data` volume, so it survives updates and redeploys. Deleting the stack's volume deletes your counts.
- **Updating:** push changes to GitHub, then **Pull and redeploy** on the stack, or turn on the stack's automatic updates.
- **Moving your counts from your PC:** copy `stash.json` to the server, then run:
  ```sh
  docker cp stash.json tarkov-tracker-addon:/data/stash.json
  docker restart tarkov-tracker-addon
  ```
- Without Portainer, the same works with `TT_TOKEN=PVP_... RB_PASSWORD=... docker compose up -d --build`.

## Run it on Linux without Docker
Needs Node.js 18+. Put your token in `token.txt`, copy `.env.example` to `.env` and set `RB_PASSWORD`, then either run `./start.sh`, or install `deploy/tarkov-tracker-addon.service`. That service expects a `tarkov` user with the repo in `/home/tarkov/tarkovTrackerAddon`. Install it with `sudo cp deploy/tarkov-tracker-addon.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now tarkov-tracker-addon`.

## Good to know
- Keep it on your home network or behind a VPN like Tailscale. Don't forward the port to the internet. On plain `http` the password isn't encrypted on the way.
- Desktop notifications only work on `localhost` or `https`, so they're off when you browse to the server's IP. The "Ready to build" banner still shows.

## Files
- `token.txt`: your TarkovTracker PvP token, when not using `TT_TOKEN`. It's only sent to api.tarkovtracker.org. Ignored by git.
- `.env`: server settings (port, password). Ignored by git; see `.env.example`.
- `stash.json`: your stash counts. This is your data, so back it up if you care about it. In Docker it's in the `tarkov-data` volume.
- `cache/`: tarkov.dev game data, refreshed every 6 hours.

## Notes
- Quests: TarkovTracker's Sync Logs / Live Auto-Sync, in a browser tab on your gaming PC.
- Hideout: mark levels as built on tarkovtracker.org. Item counts live here, because TarkovTracker's API can't write hideout items.
- Items you haven't counted fall back to your TarkovTracker ticks. "Start from my TarkovTracker ticks" fills them in as a starting point.
- The briefing uses the tasks TarkovTracker marks as **active**. "+ maybe available" adds tasks whose prerequisites look met. That list is a guess, because newer quests can unlock through trader dialogue, which isn't in the data.
