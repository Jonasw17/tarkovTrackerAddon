# tarkovTrackerAddon (Raid Briefing)

A local companion for TarkovTracker (PvP). It reads your progress with your API token and shows:

- **Briefing:** for the map you pick, your open objectives there (sorted by Kappa, then by how many tasks they unlock), which keys and quest gear to bring, and the items you still need that can spawn as loose loot on that map.
- **Hideout:** every station's next level: ready to build, which items are missing, or what's blocking it. Plus the bottleneck items and a rough rouble cost. You get a banner (and a desktop notification, if you allow it) when an upgrade becomes ready.
- **Stash counts:** one count per item, shared by every upgrade that needs it, so nothing is counted twice. Copy the numbers from the in-game upgrade screen; the game already counts items inside backpacks, rigs and cases. Counts go to the nearest upgrades first, and found-in-raid copies go to FIR requirements first. When you mark a level built on TarkovTracker, its items are subtracted automatically.

## Run it
Double-click `start.bat` (needs Node.js 18+). It opens http://localhost:7777.
`start-phone.bat` also makes it reachable from your phone on the same Wi-Fi. On Linux or Mac, use `./start.sh` (add `--lan` to reach it from other devices).
It doesn't need to run on the PC that has Tarkov.

## Run it on a Linux server
Needs Node.js 18 or newer (`node -v`). No `npm install` is needed, since there are no dependencies.

```sh
# 1. a dedicated user, with the repo in its home folder
sudo adduser --disabled-password --gecos "" tarkov
sudo -iu tarkov
git clone https://github.com/<you>/tarkovTrackerAddon.git
cd tarkovTrackerAddon

# 2. your secrets (these never go to git)
nano token.txt            # paste your PVP_ token
chmod 600 token.txt
cp .env.example .env
nano .env                 # set RB_PASSWORD
chmod 600 .env
exit

# 3. run it as a service (starts on boot, restarts if it crashes)
sudo cp /home/tarkov/tarkovTrackerAddon/deploy/tarkov-tracker-addon.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now tarkov-tracker-addon
systemctl status tarkov-tracker-addon      # logs: journalctl -u tarkov-tracker-addon -f
```

Then open `http://<server-ip>:7777` and enter the password (any username).

**Updating:**
```sh
sudo -iu tarkov git -C tarkovTrackerAddon pull
sudo systemctl restart tarkov-tracker-addon
```

**Good to know:**
- Keep it on your home network or behind a VPN like Tailscale. Don't forward the port to the internet. On plain `http` the password isn't encrypted on the way.
- Desktop notifications only work on `localhost` or `https`, so they're off when you browse to the server's IP. The "Ready to build" banner still shows.
- If `node` isn't at `/usr/bin/node` (e.g. you used nvm), change `ExecStart` in the service file to the output of `which node`.
- If you copy `stash.json` over from your Windows PC, put it in the repo folder and run `sudo chown tarkov:tarkov` on it.

## Files
- `token.txt`: your TarkovTracker PvP token. It's only sent to api.tarkovtracker.org. Ignored by git.
- `.env`: server settings (port, password). Ignored by git; see `.env.example`.
- `stash.json`: your stash counts. This is your data, so back it up if you care about it.
- `cache/`: tarkov.dev game data, refreshed every 6 hours.

## Notes
- Quests: TarkovTracker's Sync Logs / Live Auto-Sync, in a browser tab on your gaming PC.
- Hideout: mark levels as built on tarkovtracker.org. Item counts live here, because TarkovTracker's API can't write hideout items.
- Items you haven't counted fall back to your TarkovTracker ticks. "Start from my TarkovTracker ticks" fills them in as a starting point.
- The briefing uses the tasks TarkovTracker marks as **active**. "+ maybe available" adds tasks whose prerequisites look met. That list is a guess, because newer quests can unlock through trader dialogue, which isn't in the data.
