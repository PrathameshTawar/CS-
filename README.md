# CS- — browser FPS projects

Two first-person shooters built on [Three.js](https://threejs.org/), with no
art assets: every texture, mesh and sound is generated in code.

| Project | What it is | Stack | Status |
|---|---|---|---|
| [`overwatch/`](overwatch/) | **OVERWATCH** — a single-map FPS aiming for modern-shooter visual quality (HDR, bloom, AgX tone mapping, soft shadows, time of day). | JavaScript, Vite, Three.js r180 | Builds and runs; deployed by the root `netlify.toml` |
| [`stride-ops/`](stride-ops/) | **STRIDE OPS** — an "AI-native" FPS engine with Classic, AI-Director and Creator modes, procedural maps across 6 biomes, squad AI. | TypeScript, webpack, Jest, Three.js r162 | Builds, type-checks clean, 276 tests passing |

![OVERWATCH — plaza at golden hour](overwatch/shots/baseline/plaza.png)

## OVERWATCH

```bash
cd overwatch
npm install
npm run dev        # http://127.0.0.1:5173
npm run build      # -> overwatch/dist/
npm test           # shared gameplay tests (Node built-in runner, no deps)
```

Controls: click to lock the mouse, **WASD** move, **Shift** sprint, **Space**
jump, **R** reload, **Q/E** lean, **F** interact, **G** use, **X** inspect,
**1 / 2** or the **mouse wheel** switch between your main weapon and pistol,
**4** takes out a grenade (press again for the next type; click throws,
right-click lobs), **B** opens the buy menu, **F** (hold) plants or defuses
the bomb, **Esc** opens the game menu.

**Settings** (start menu tab, or Esc → Settings): mouse sensitivity, invert
mouse Y, field of view, volume, graphics quality and an FPS overlay. They're
saved in your browser and apply immediately, except graphics quality, which
needs a reload (the panel offers one). URL parameters such as `?sens=`,
`?fov=` and `?q=` still override them.

Weapons: Pistol (free, everyone has one), Heavy Pistol ($700), SMG ($1,250),
Assault Rifle ($2,700) and Sniper Rifle ($4,750, right-click toggles the scope). In
single player everything in the buy menu is free.

URL options: `?q=low|medium|high|ultra` (quality), `?time=day|golden|dusk|night`,
`?seed=<n>`, `?debug`.

Engine rules for contributors are in [`overwatch/ARCHITECTURE.md`](overwatch/ARCHITECTURE.md).

**Screenshot checks.** Both need Chrome or Chromium (set `CHROME_PATH` if it
is not in a standard location) and a running dev server.
- Regression against the committed baselines: `npm run shotset && npm run imagediff`
  captures 7 fixed camera shots and compares them pixel-for-pixel with
  `overwatch/shots/baseline/`.
- Determinism: `npm run gate` re-captures the baselines, captures again and
  diffs the two runs. It overwrites `shots/baseline/`, so don't commit those
  files after a gate run unless the visual change is intended.

### Multiplayer (Bomb Defusal, team rounds or deathmatch)

```bash
cd overwatch
npm install          # also installs the server workspace (ws)
npm run server       # ws://localhost:8787 (PORT, HOST, SEED env vars)
npm run dev          # in a second terminal
```

Open `http://127.0.0.1:5173/?server=ws://localhost:8787&name=alice` in two
windows (change `name`; add `&room=<name>` for a private room). Rooms play
**Bomb Defusal** on the arena by default; `&mode=teams` creates a room with
elimination rounds instead, and `&mode=dm` free-for-all deathmatch. Hold
**Tab** for the scoreboard.

Finding a match (start menu → Multiplayer):
- **Live rooms** lists the server's public matches (mode, map, round, players)
  and refreshes every few seconds; click one to join it.
- **Quick Play** joins the busiest public room in your chosen mode that has
  space, or starts one.
- **Create Private Match** makes a room with a random code (like `K7QX2M`)
  that isn't listed.
- In a match, **Esc** shows an **invite link** with a Copy button. Whoever
  opens it lands in the menu with that room filled in: they enter a name and
  join. The link carries the server address only if it isn't the page's own.
- The server's room list is at `GET /rooms` (public rooms only).

How Bomb Defusal works:
1. The attacking team spawns at the south end of the arena and one of them
   carries the bomb. Bomb sites **A** (west lane) and **B** (east lane) are
   painted on the ground at the north end, where the defenders spawn.
2. To plant, stand still on a site with the bomb and hold **F** for 3.2 s.
   It explodes 40 s later, killing anyone within about 11 m.
3. Defenders defuse by holding **F** next to it for 10 s, or 5 s with a
   defuse kit ($400, defenders only). Moving or letting go starts it over.
4. Attackers win if the bomb explodes or every defender dies. Defenders win
   by defusing, by killing every attacker before a plant, or when time runs
   out with no plant. Once the bomb is planted, killing the attackers isn't
   enough: it still has to be defused.
5. If the carrier dies the bomb drops; any attacker picks it up by walking
   over it. Defenders aren't told who carries it.
6. Planting pays $300 (and $800 to every attacker if they still lose);
   defusing pays $300; a round won by the bomb or a defuse pays $3,500.
7. After 7 rounds the teams switch sides; money and weapons reset.

How a team match works:
1. Players are auto-balanced into **ALPHA** (orange) and **BRAVO** (blue),
   each spawning on its own side of the plaza. There's no friendly fire:
   bullets pass through teammates.
2. **Warmup** (free play, respawns on) lasts until both teams have a player.
3. Each round starts with a 3-second **freeze** at the team spawns. Then
   it's **live** for up to 1:55, with no respawns. Eliminate the other team
   to win, or have more players alive when time runs out (equal numbers is a
   draw).
4. First to **8 rounds** wins the match. The result and scoreboard show for
   10 seconds, then a fresh match starts.
5. Anyone joining mid-round sits out until the next round.

To play across two PCs on one network, run the server on one of them, start
the game with `npm run dev -- --host` so other machines can load it, and use
`?server=ws://<that PC's LAN IP>:8787` on both (allow port 8787 and 5173 in
the firewall).

Works now:
- Rooms of up to 10 players, with movement decided by the server. Your own
  movement is predicted, so it feels instant, and other players are smoothed.
- Shooting decided by the server, with lag compensation: a shot hits where
  you saw the target, up to 400 ms back.
- Damage depends on the weapon: the rifle does 34 to the body (three hits
  kill) and 100 for a headshot; the sniper kills with one hit anywhere. In
  deathmatch and warmup you respawn after 3 s at the spawn point farthest
  from enemies, with full ammo.
- Money and buying, like Counter-Strike. A team match starts everyone on
  the free pistol with $800. Kills pay $300 ($600 with the SMG, $100 with
  the sniper). Winning a round pays $3,250; losing pays $1,400, plus $500
  for each further loss in a row (at most $3,400). Press **B** to buy
  during the 6 s freeze and the first 20 s of the round, near your team's
  spawn; the timer shows under your money. A weapon bought this round can
  be sold back for its full price until buy time ends. If you survive the
  round you keep your weapons; if you die you start the next round with the
  pistol. Warmup and deathmatch give you a rifle and make buying free.
- The server enforces fire rate, ammo, reloads, weapon switches, purchases
  and where a shot can come from, so a modified client can't fire faster,
  skip reloads, use a weapon it didn't pay for or shoot from somewhere it
  isn't.
- Hitmarkers appear only for hits the server confirms. There's a kill feed
  for every kill in the room, and dead players lie down.
- AI enemies are switched off online.

- Other players are full soldier models in their team colour (or their own
  colour in deathmatch), holding the weapon they really have out. They
  walk, crouch, aim up and down, and fall when killed, and you hear their
  gunfire (each weapon sounds different) and footsteps from where they are.
- When you die, the camera rises above you and turns to whoever killed you
  ("KILLED BY bob · Pistol · HEADSHOT"). In a team round you then watch a
  living teammate over the shoulder until the next round; click or Space
  switches teammate.

- Armour: Kevlar ($650) and Kevlar + Helmet ($1,000; $350 for the helmet
  alone if your vest is full). Armour absorbs part of each hit, depending
  on the weapon, and the helmet protects your head; you keep what's left
  while you survive. A rifle headshot no longer kills through a helmet; the
  sniper still kills with one body shot.

- Grenades: Flashbang ($200, carry 2), Smoke ($300) and HE ($300). A flash
  blinds anyone who can see it, for up to 3.5 s when you look straight at
  it, a brief flicker if it's behind you, nothing through walls; teammates
  too. A smoke settles, then fills about 4 m for 18 s. An HE does up to 98
  damage over 8 m, blocked by walls, to enemies and to yourself (not your
  teammates), and pays $300 for a kill. The server simulates every throw;
  everyone sees the same flight because it's a deterministic simulation
  shared by the server and the game. Survivors keep unused grenades. In
  single player they're free and HE grenades hurt the AI. Other players are drawn
holding a rifle whatever they carry (you still hear their real weapon).

### Hosting a match online

The server can also serve the game page, so one deploy gives one link that
you and your friends open: the page connects back to the server that served
it, and there's nothing else to set up.

```bash
cd overwatch
npm run build        # the game page, into dist/
npm start            # http://localhost:8787/ serves the game and the server
```

To put it on the internet, use any host that runs Node or containers and
supports WebSockets:
- **Render** (free tier): New → Blueprint → pick this repository. It reads
  `render.yaml` and the game is at `https://<service>.onrender.com/`. Free
  services sleep when idle, so the first visit after a while takes about a
  minute to wake up.
- **Fly.io, Railway or a VPS:** build `overwatch/Dockerfile` (`docker build
  -t overwatch overwatch && docker run -p 8787:8787 overwatch`).

The host provides the `PORT` variable and https. An https page connects
over `wss://` automatically. The health check is at `/health` (it also
reports how many rooms and players are on).

How many players a server holds, measured with bots over real WebSockets
(full 10-player rooms, everyone moving): about 6% of one CPU core to run,
plus about 0.1% per player, and about 14 KB/s down per player (roughly
50 MB per player-hour). A 0.5-CPU host (Render Starter) comfortably holds
about 150-200 players; a 0.1-CPU free tier about 10-20. The server allows at
most 64 rooms. `COMPRESS=1` cuts the traffic about 5x (to 3 KB/s) but
roughly quadruples the CPU, so it's off unless bandwidth costs more than CPU.

Bots fill empty seats online, so nobody lands in an empty room: each new
room is topped up to 6 players (3v3; `BOTS=n` on the server, 0 for none)
with computer players named `BOT …`, and a person who joins takes a bot's
place, keeping the teams even. They buy, push a bomb site and plant, hold
and defuse, and fight with a human-like reaction time and aim; they can't
see through smoke. The menu's "Fill empty seats with bots" box turns them
off for matches you start. Nine bots cost about 0.2% of a CPU core.

For testers and the public:
- The first time someone plays, a controls card comes up (Esc → CONTROLS
  shows it again). Crouch is C as well as Ctrl, since Ctrl+W closes a
  browser tab.
- Names go through a filter on the server: slurs and obscenities (English
  and Hindi, caught through spacing, symbols and look-alike digits) become
  "player", and nobody can call themselves "BOT …".
- Esc → FEEDBACK sends a message to the game server with the map, mode,
  ping, fps and browser. Page errors report themselves the same way (each
  once, at most five a session). Read them at
  `https://<your server>/feedback?key=<FEEDBACK_KEY>`: set `FEEDBACK_KEY`
  in the server's environment (on Render: Environment → Add variable).
  Reports are kept in memory and in the server log; `FEEDBACK_FILE=<path>`
  also appends them to a file, on a disk that survives restarts.

Online, a dropped connection isn't the end of the match: the game shows
CONNECTION LOST and reconnects for up to 25 s, and the server holds the
player (standing where they were, score and gear kept) for 30 s. Leaving on
purpose or closing the tab frees the slot at once. A living player who
neither moves, looks around nor acts for 90 s while others are in the room
is kicked, so idle players don't hold slots in full rooms.

To host the page somewhere else (Netlify, itch.io) and the server on its
own, build the page with the server's address baked in:
`VITE_SERVER_URL=wss://<your server> npm run build`. For itch.io, zip the
contents of `dist/` and upload it as an HTML game. The address field in the
menu can always point to a different server.

Local and LAN play over `ws://` work from `npm run dev`.

`npm test` covers the shared gameplay and the server: rebuilding the
browser's map from the seed, movement and bullets matching recorded traces
bit for bit, falls and landing damage, client prediction landing exactly on the
server's state, the anti-speed-hack limit, all the combat rules including
lag compensation, the whole round and match flow, and real WebSocket
clients moving and fighting.

Known behaviours the multiplayer work still has to account for:
- Falls are real arcs, and a hard landing hurts: a drop of about 3.4 m is
  free, 8 m costs about half your health, and about 15 m (full fall speed)
  kills. Armour doesn't help. Online the server decides; the kill feed shows
  "FELL TO THEIR DEATH", with no kill credit. Spawns are put straight down
  onto the ground, not dropped from the sky.
- The plaza has no edge walls. Walking or jumping off it is a death (feet
  below y = -20): no kill credit online, and it counts toward a team
  elimination. The arena has walls all round.
- Collision resolves overlap instead of sweeping, so the server must only
  apply small per-step moves. It does: clients send inputs, never positions.

## STRIDE OPS

```bash
cd stride-ops
npm install
npm test               # 25 suites, 276 tests
npm run typecheck      # strict tsc, no output
npm run demo:dev       # http://localhost:8080
npm run demo:build     # -> stride-ops/dist-demo/
```

Launch straight into a mode with `?mode=classic`, `?mode=ai` or `?mode=creator`.
Full documentation: [`stride-ops/README.md`](stride-ops/README.md), plus the
design docs in [`stride-ops/docs/`](stride-ops/docs/).

## Repository layout

```
overwatch/     Vite + JS game: src/, shared/ (client+server gameplay), server/
               (multiplayer server), tests/, tools/ (capture, imagediff),
               shots/baseline/, Dockerfile (game page + server in one container)
stride-ops/    TypeScript engine: src/, tests/, demo/, docs/, webpack + jest config
netlify.toml   deploys overwatch/ (stride-ops/netlify.toml deploys the other)
render.yaml    hosts overwatch/ online: game page + multiplayer server
```

Build output (`dist/`, `dist-demo/`) and `node_modules/` are not committed;
rebuild them with the commands above.
