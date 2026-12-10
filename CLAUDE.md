# Extras Manager

Golf league manager PWA: players, evenings, games, RSVP, GHIN handicaps,
season standings, team generation. Multi-league (Wed / Thu / Other).
Live at https://bzrimsek.github.io/Extras-Manager/, repo
`bzrimsek/Extras-Manager`. No build step - what is in `index.html` is what
runs.

---

## The rules

**Read `..\DEV-RULES.md` first. All of it.** One rule book for every app
(BZ, 2026-10-03); it lives in `Apps I've Built\`, beside this folder.
`push.py` copies it into the repo as `DEV-RULES.md` so each build carries
the rules it was made under. **Never edit the copy here, and never write an
Extras-only rule set** - an Extras fact goes in this file; a rule goes in
the shared book.

---

## Building

On BZ's PC, with the Python install's own `python.exe`
(`%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe`), not the
WindowsApps `python` alias, which cannot see the test browser:

```
python bump.py "what changed, in full sentences"
python push.py "short subject for the commit"
```

`bump.py` is the **only** way to set a version (rule 9). It writes five
places - the header comment, a CHANGELOG line, `APP_VERSION`,
`BUILD_TIMESTAMP`, `sw.js` `CACHE_NAME` - and cuts the lock copy
`extras-manager-vX.YY.html`. It never deletes an old lock copy.

**Versions are two-part, X.YY, stepping 0.01.** `checkForUpdate` compares
`parseFloat(APP_VERSION)` with `latestVersion` in Firebase config, so a
three-part version would compare wrong. That is why this app does not use
Bottlefolio's x.y.z.

`push.py` prints each step as it lands (rule 25c): the checks here; refuses
while an earlier gate run is going; copies the shared rule book; commits
every change as ONE commit to the `build` branch; then follows the gate.
The gate (`.github/workflows/gate.yml`) runs the checks again on GitHub and
only a green gate fast-forwards `main`, which Pages serves (Settings → Pages
→ Deploy from branch `main`, root). It ends by asking the live site for its
version until it answers this build's. A red gate leaves the site untouched.
`python push.py --dry-run` says what would go and writes nothing.

push.py refuses CSVs, keys, service-account files, lock copies and
`_superseded/`: the repo is public and Pages serves every file in it.
Commits are authored as `bzrimsek` with the GitHub noreply address (repo
git config), so BZ's email is not in the public history.

## The checks

```
node lint.js    # nothing undefined, duplicated or unreachable - both pages
node walk.js    # every tab, as player and as admin, in Chromium (~6s)
```

`npm install` once for the tools (eslint 8.57.1, Playwright 1.63.0, pinned
to Bottlefolio's).

- **lint.js** - eslint with only fault rules, over `index.html` and
  `rsvp.html`. A syntax error stops it too, so it is also the parse check.
- **walk.js** - serves this folder on 127.0.0.1 and **aborts every request
  to anywhere else**, so Firebase is unreachable and nothing can be written
  (fbWrite will not write without a writeKey, which only comes FROM
  Firebase). Presses every tab twice, marking it dirty before the second
  visit so it really redraws, and fails on any error or any element count
  that grew. Then drives `rsvp.html` end to end against a **stand-in
  Firebase**: the app's node answers with a made-up two-player league,
  every other Firebase path answers Permission denied (as the live rules
  answer `/state.json`), and a PUT is recorded, never sent. It picks a
  player, presses In, saves, and fails unless the save landed on the app's
  node with the answer in it, the writeKey kept and the roster unchanged.
- **Population (rule 13d): the walk runs on an EMPTY league** - no players,
  no evenings. It proves every screen draws without throwing; it does not
  yet prove a full roster draws right.

Both were broken on purpose before being trusted (2026-10-03): lint caught
a bare undefined name, a function-local const used outside its function,
and one in rsvp.html; the walk caught a planted append on History - and
only after the dirty-mark was added, because without it a second visit
redraws nothing. The rsvp step fails against v1.3 of rsvp.html, which
shows "Unavailable", and passes against the fix.

`walk.js` `KNOWN` lists faults already live, by name, so the gate can run
without being switched off (rule 28a). An entry that stops happening fails
the walk until it is removed. It is empty.

---

## Facts, checked against v9.40 on 2026-10-03, updated for v9.41

- **Firebase project is `bzs-golf-apps`** (since v9.10). The app reads and
  writes `/bz-apps/extras-manager.json` (since v9.30) - keys `leagues`,
  `config`, `activeLeague`, `settings`, `seasons`. The update check reads
  `/bz-apps/extras-manager/config.json`.
- **`rsvp.html` reads and writes the same node through its own `FB_URL`**,
  which must match `FB_URL` in index.html. Until v1.4 it used
  `${FB_BASE}/state.json`, which answers `Permission denied` on
  `bzs-golf-apps`, so from the June database move every RSVP link showed
  "Unavailable". The walk's rsvp step is what keeps the two in step.
- localStorage: state `gl_v4`, version `gl_version`, per-device prefs
  `gl_user_prefs` (`isAdmin()` reads `adminMode` there, not `S.config`).
- **Saving (v9.46).** The app sends one multi-path PATCH (`takeUpdates`):
  every field it holds, but only the RSVP answers it changed itself
  (`rsvpTouch`) or the whole set for a new week, a reset or mark-all
  (`rsvpWhole`). Nothing is written before the first read lands
  (`_fbReady`); `_unsent` is true from a `save()` until Firebase has it.
  Coming back to the foreground only READS, unless `_unsent` - then
  `fbStream` sends the edit first, and a read never replaces a copy holding
  an unsent edit. Until v9.46 every return to the foreground PUT this
  device's whole copy over Firebase, erasing RSVP answers and other
  managers' edits made since, and a device holding an old copy could write
  it before its first read.
- **`rsvp.html` writes only the player's answer** (and his hcp/GHIN if he
  changed them), as a PATCH under `/leagues/{l}`, finding his key in a
  fresh read of the roster. Until v1.6 it read and PUT the whole node.
- **Anyone can read and write this node, and that is BZ's decision**
  (2026-12-06: "extras mgr does not need a sign in"). The rule compares the
  writeKey in the RESULT of a write, which a partial write never changes,
  and `.read: true` serves the writeKey itself - so the key is a client-side
  check only. MadGolf (its own project, `madgolf-c8789`) is the signed-in
  model if that ever changes.
- **The rest of `bzs-golf-apps` is read-only since 2026-12-06.** Friday
  Game, Foursome, Golf Trip and League Manager were replaced by MadGolf
  (BZ), so their `state` nodes and `shared/courses` are `.write: false`,
  still readable. Deployed with `firebase deploy --only database --project
  bzs-golf-apps`; the rules before are in
  `%USERPROFILE%\.golf-apps\bzs-golf-apps-rules-before-2026-12-06.json`.
  Proved with no-op writes: 200 before, 401 after, Extras still 200.
- `rsvp.html` has its own `RSVP_VERSION` (X.Y), `RSVP_BUILD` and
  changelog. `bump.py` steps all three, with the same entry, only when
  rsvp.html differs from the last commit.
- **`ghin-worker.js` is a Cloudflare Worker**, deployed by hand in
  Cloudflare, not by the gate. `GHIN_USERNAME` / `GHIN_PASSWORD` are worker
  secrets and never in the file; the token in it is GHIN's public app token.
- **Team generation - do not change without BZ's approval.** `makeTeams` →
  `buildTierCohorts` + `buildDealRounds` + a scorer.
- **Night and RSVP switches (v9.43)** live in `S.config.nightsOff`
  (`{thu:true}` = off) and `S.config.rsvpOff`; a missing key means on.
  `nightOn` / `nightsOn` / `pickableNights` / `rsvpOn` are the only doors -
  every night picker (header pills, home pills, Start Evening, My League)
  and every RSVP entry point (tab, Import RSVPs, Start Evening's check-in,
  rsvp.html) asks them. With one night on there is no picker anywhere.
  `applySwitches()` moves the app off a night that is off, on load and on
  every Firebase update. BZ, 2026-10-22: Wednesday only; Thursday and Other
  off.
- **Who is playing is `gamePlayers(game)`** (v9.45): checked in, still on
  the roster, not Out for season. Teams, shuffle, the 2-man count, the
  setup counts and the next game's starting list all ask it, and Generate
  and Shuffle rewrite `game.playerIds` to exactly who was dealt. A game's
  id list can outlive a player: until v9.45 deleting one left the id
  behind, Select All took in players Out for season, and on 2026-12-02 two
  deleted ids made an even list over an odd table - a player was dealt
  with himself and each pot counted two phantom $20s. The pot is now
  buy-in × players seated on the teams. That night's record was corrected
  by hand the next day (pots $280/$320, then games 1 and 2 swapped at BZ's
  word, because Game 2 was really played first).
- **Who played a game is `playedIn(g)`** (v9.48): the players seated on its
  teams, each a full player record with a name. The pot and every buy-in in
  the standings count it, and a player deleted from the roster since is named
  from it, so history keeps a name forever. Until v9.48 the standings
  charged every id on the list and named by the roster only - deleted
  players showed as raw ids, and on 2026-12-02 Pfenning and Sagaris were
  each charged $40 for games they never played. Both were put back on the
  Wed roster on 2026-12-09 under their ORIGINAL ids, Out for season (BZ's
  request), so their old games link to them again.
- **A round is recorded in one step (v9.47).** Teams show Edit, Shuffle
  and Who won?; picking the winner (`finalizeWinner`) sets `game.saved`,
  the pot and the winner together, and only then can it not change. The old
  ▶ Play step only hid Edit and Shuffle; when it was skipped the round stayed
  editable and BZ lost one by editing the lineup for the next. Shuffle and
  Edit ask first (`askIfUnderWay`) once the teams have stood five minutes
  (`game.dealtAt`, set on every deal; a deal without it counts as under
  way). `openConfirm` sets the shared modal's heading per question
  (`opts.heading`, default "Please confirm").
- **2-man needs an even count** (BZ: "no odd numbers for 2-man").
  `twoManAllowed(n)` is the one door; `makeTeams(players, 2)` has no odd
  seat and puts a player on two teams. A player tap redraws in place, so
  `refreshTwoManButton` re-checks the button on every tap (until v9.43 it
  stayed off after 23 → 22).
- `loadAppLog()` draws the Debug log and returns nothing - it is not a
  promise. Until v9.41 `go('debug')` chained `.then()` on it and threw, so
  the 10s auto-refresh never started.

`HANDOFF.md` (v5.0, 2026-05-23) is superseded by this file: it predates the
database move, says rsvp.html does zero reads (it reads and PUTs), and
names `fbPatch`, which no longer exists. Take nothing from it unchecked.

---

## Files

| | |
|---|---|
| `index.html` | the app |
| `rsvp.html` | the players' RSVP page, linked from the app |
| `sw.js` | service worker; `CACHE_NAME` moves with the version |
| `manifest.json`, `favicon.png`, `logo-*.png` | PWA shell |
| `ghin-worker.js` | the GHIN proxy, Cloudflare |
| `bump.py` `push.py` | version, then ship |
| `lint.js` `walk.js` | the checks |
| `.github/workflows/gate.yml` | the cloud gate |
| `extras-manager-v*.html` | lock copies, on BZ's PC only (gitignored) |
