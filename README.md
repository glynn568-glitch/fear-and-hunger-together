# Fear & Hunger Together

Co-op mod for *Fear & Hunger* (the first game), played in your browser. Up to four players share one dungeon as separate characters: split up or stick together, fight side by side, and bring fallen teammates back at ritual circles. An optional AI partner can fill any open slot.

This is a free fan mod, not made or endorsed by Miro Haverinen. None of the game's files are included: every player needs their own copy of *Fear & Hunger*, and your game folder is never changed. *Fear & Hunger* and everything in it belong to Miro Haverinen.

## What you need

- **Fear & Hunger** from Steam or itch.io on every player's PC (Windows, Steam Deck, or Linux), matching versions. Steam and itch installs are found automatically, or you can point the mod to the folder once.
- **This mod**, same version for every player.
- **Chrome, Edge, Opera, or Brave** installed.
- **Optional talking AI partner:** Claude Code, Codex, Grok Build, an API key (Anthropic, xAI Grok, OpenAI, Google Gemini, or OpenRouter), Hermes Agent, or a local model in Ollama / LM Studio. Without one, the partner still follows, heals itself, fights using built-in tactics, and takes typed commands.

Room codes work out of the box. The first time you use a Cloudflare link, the mod downloads `cloudflared` and verifies its checksum. On Linux / Steam Deck, `play.sh` also fetches Node.js on first start if Node 18+ isn't installed.

## Starting

### Windows

1. Install through the [itch.io desktop app](https://itch.io/app) for automatic updates, or extract the Windows ZIP from the [project page](https://phosphopho.itch.io/fear-and-hunger-together).
2. Double-click **Fear & Hunger Together.exe** (a single ~6.3 MB standalone app; your browser opens automatically, and closing the window quits).
3. Enter your name (bottom left, or inside **Together**), then open **Together** or choose New Game / Continue:
   - Choose **Create room code** to get a six-character **room code**. Send it privately to your friends.
   - Friends enter the code or paste an invite link under **Join a friend**, then select **Join**.
   - If the built-in relay can't create a room, the host tries Cloudflare automatically. If someone can't join by code, choose **Stop hosting**, then **Other ways to host** and **Cloudflare link**. Wait for the link to appear before sharing it.
   - The lobby opens when a friend joins. The host chooses a run and sets the rules. Each friend chooses a character or confirms their save. When everyone is ready, the host selects **Start**.

The executable is unsigned. Windows may show a [SmartScreen warning](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation). Check the download source and [build details](docs/code-signing.md) before running it. If your antivirus detects a threat, stop and report the filename, version and detection name.

### Steam Deck and Linux

1. Install *Fear & Hunger* through Steam (Proton), on internal storage or an SD card.
2. Install **Google Chrome**, **Chromium**, **Microsoft Edge**, or **Brave** (on Steam Deck: Desktop Mode -> **Discover**).
3. Unzip the Linux download anywhere (for example `~/Downloads`).
4. Run `play.sh`. To launch from Steam Game Mode, add `play.sh` as a Non-Steam Game (**Games > Add a Non-Steam Game**, or add any program and point **Target** to `play.sh`) and select the **Gamepad** controller template if inputs aren't active.
5. Open **Together** on the title screen. Choose **Create room code** to get a code, or enter your friend's code or link under **Join a friend**.

## Getting back into a run

Use the same player name as before. If a friend keeps playing while you **Quit to Title**, choose **Resume** in that same window (**R** or **RT**). Closing the window from the title loses that temporary return. After a dropped connection, reconnect promptly and look for **Resume last position**. The host keeps a recent checkpoint for up to 20 minutes. If the connection cuts out during Resume, you can try again within that same window of time.

To go back to a bed save together, everyone returns to the title first. The host picks the save, then each friend confirms **Play as** on their character card. **Start fresh** starts a new character.

When you save over a slot, your PC keeps one previous good copy, as well as a backup of your save list. If the latest file is missing or damaged, the game tells you when it switches to that older copy. Check the date and character before continuing. The same protection applies when a friend saves for everyone.

## Controls & co-op rules

| Key | Controller | Action |
|---|---|---|
| **Y** | Start | Open chat (`Steam + X` for on-screen keyboard on Steam Deck). Type orders for the AI partner here. |
| **F8** | | Toggle an AI partner (host only). **Shift+F8** calls an additional partner. |
| **Enter**, facing a partner | A | Join their party line, give or use an item on them, cast a healing skill on them, or enter their battle. |
| **F** | R3 | Follow a partner who just went through a door. |
| **H** (or pause menu icon) | | Open the Hexen Table anywhere when **Hexen anywhere** is enabled (works with mouse, keyboard, and controller). |
| **Tab** (hold) | LT (hold) | View every player's health, hunger, equipment, and inventory. |
| **F1** | View | Quick controls and co-op rules help. |
| **F9** | | Network / frame lag meter. |
| **R** at title | RT | Resume after a crash or drop. If you quit to title while friends keep playing, you can also resume in the same window. |
| **Esc** at battle commands | B | The player choosing now can go back one choice before the round starts. |
| **Ctrl+Shift+U** | View + Start (hold) | Unstuck helper if an in-game script or screen fade traps you. |
| **Ctrl+Shift+B** | | Copy a scrubbed bug report (also in **Together**). |

On a controller, **RT** lights a torch (`T`), **L3** swaps party formation (`C`), and **D-pad / A / B** navigate **Together** and the lobby. Hold **B** anywhere the game asks to hold Esc.

- **Fights:** Whoever touches an enemy hosts the battle; nearby players join automatically, watch the live stream, and enter commands for their own characters.
- **Loot & bags:** Inventories stay personal. Containers are shared by default unless **Instanced loot** is enabled.
- Press **Enter** or **A** to join a partner and follow them through doors and battles. Hold a direction to leave the line. The party fits four characters in total.
- **Death & revival:** Fallen players spectate living teammates and can be revived at ritual circles (or with two Soul Stones when **Balance changes** is on). Hold Esc / B to release your character and pass their inventory to a partner.
- **Sleeping & saving:** Resting in a bed saves everyone. Next session, any player in the run can host from their local copy of the save, and everyone else's matching slot is found automatically.

## The AI partner

The AI partner takes an open character, walks with you, fights its own turns under player rules, treats its own bleeding/infection/poison and hunger (asking for supplies when empty), joins nearby fights, revives fallen teammates at ritual circles, and follows through doors.

Press **Y** for plain-language orders like `"wait here"`, `"follow me"`, `"join my party"`, `"be quiet"`, `"you can talk again"`, `"give me your torch"`, `"eat something"`, or `"go home"`.

Open **Together** and select **Partner settings** to choose a character. Select **Set up AI dialogue** to choose a model. Choices and API keys stay local in `partner-mind.json` inside your user-data folder:

| Choice | Needs | Notes |
|---|---|---|
| Claude Code | `claude` CLI installed and signed in | ~1-3 s per decision. Uses your Claude plan. |
| Codex | ChatGPT/Codex app or `codex` CLI signed in | ~1-3 s per decision. Runs isolated from your personal config. |
| Grok Build | `grok` CLI signed in (`grok login`) | Fast chat replies; slower fight turns use built-in tactics so combat stays snappy. |
| Anthropic, xAI Grok, OpenAI, Google Gemini, OpenRouter | API key pasted in **Together** (or env var) | ~1-2 s on fast models; billed per API call. |
| Hermes Agent | Hermes signed in and configured | Connects through Hermes's local proxy. |
| Ollama, LM Studio, Other | Local server or OpenAI-compatible URL + model | Free locally; speed and skill depend on the model. |
| Without AI (`none`) | Nothing external | Offline. Follows, takes chat orders, and uses built-in fight tactics. |

CLI equivalent from source: `node tools/bot.js --model sonnet --char priest`. Only visible in-game context (battle state, nearby dialogue, chat, and relevant bag info) is sent to the model.

## Saves, settings, and user data

v2 stores saves, settings, partner config, and logs outside the extracted app folder so updates never wipe your progress:

| System | Data folder |
| --- | --- |
| Windows | `%APPDATA%\FearAndHungerTogether` |
| Linux / Steam Deck | `~/.local/share/fh-together` (or `$XDG_DATA_HOME/fh-together`) |
| macOS | `~/Library/Application Support/FearAndHungerTogether` |

For **portable mode**, place an empty `.portable` file next to the app to use its local `data/` folder. You can also set `FH_DATA` to the folder of your choice.

On first launch after v1, existing v1 saves, settings, and `partner-mind.json` are copied over automatically without touching your old files.

`settings.json` layout:

```json
{
    "game": "",
    "relay": "",
    "partner": { "name": "Claude", "brain": "", "model": "", "effort": "low", "character": "", "follow": "", "url": "", "key": "" }
}
```

Set `game` (doubled backslashes on Windows, like `"D:\\SteamLibrary\\steamapps\\common\\Fear & Hunger"`) only if automatic detection doesn't find your copy.

Leave `relay` empty to use the built-in room server. This also works with an existing blank setting after an update. Set it to `"cloudflare"` to host with links by default and still join by room code. If you set a custom relay URL, everyone using that room code needs the same relay. Custom servers never switch providers automatically.

## Good to know

- Hunger and per-player timers run separately on each player's machine.
- Special enemies (such as the Crow Mauler, the red man, harvestmen, and yellow mages) and certain puzzles stay per-player rather than shared.
- If a script or screen fade traps you, press **Ctrl+Shift+U** to reset tone/transparency and regain control.
- Online hosting keeps **Hide my IP address** on by default (traffic and fight video route through your Cloudflare tunnel or relay). Turning it off allows peer-to-peer WebRTC via public STUN servers, which exposes your IP to connected players.
- Saves live in your user-data folder (`%APPDATA%\FearAndHungerTogether\saves` on Windows, `~/.local/share/fh-together/saves` on Linux) on each player's own PC, not in the game's own save folder.
- API keys pasted in **Together** stay in plain text in `partner-mind.json` inside your user-data folder; don't share that file.
- Found a bug? Press **Ctrl+Shift+B** (or click **Copy a bug report** in **Together**). The report hides room codes, link keys, API keys and your Windows username. Review it before sharing. Logs are `server-8420.log` and `launcher.log` in your user-data folder.

## For developers & tinkerers

- Run tests: `npm test` (Node) or `FH_SERVER=rust node test/run.js` (Rust)
- Rust unit tests: `cargo test --manifest-path native/Cargo.toml`
- Build Windows release binary & zip: `cargo build --release --manifest-path native/Cargo.toml` or `node tools/package.js`
- Build Linux / Steam Deck zip: `node tools/package.js --linux`
- Full 7-mode release gate: `node test/gate.js`
- Live AI / map tests: `node test/ai-live.js` or `node test/tour.js`
