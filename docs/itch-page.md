# itch.io page (paste-ready)

**Title:** Fear & Hunger Together
**Project URL:** fear-and-hunger-together
**Short description (tagline):** Co-op for Fear & Hunger: up to four friends in one dungeon, with an optional AI partner. Free fan mod.
**Classification:** Game mod. **Kind:** Downloadable. **Release status:** In development (v2).
**Pricing:** No payments. **Uploads:** `FearAndHunger-Together-0.2.6.zip` (Windows standalone `.exe`), `FearAndHunger-Together-0.2.6-linux.zip` (Linux / Steam Deck), plus legacy v1 `0.1.24` as a fallback download.
**Genre:** Role Playing. **Tags:** co-op, multiplayer, horror, dark-fantasy, mod, rpg-maker, fear-and-hunger, ai.
**AI generation disclosure:** Yes. Code and Text: AI coding tools helped build the mod, and the optional AI partner writes its own dialogue while you play. All game art belongs to Miro Haverinen.
**Icon:** Use the dark two-candle artwork from `client/icon.png` for new listings and app builds. The store cover and banner use the same file.
**Cover image:** `dist/press/cover-itch.png` (1260x1000; shown at 630x500).
**Screenshots, in this order:** one-fight, a-friends-view, ai-partner, dead-and-watching, together-panel, flesh-room (`dist/press/`, full size).
**Links:** Source, issue tracker & Code signing policy (`docs/code-signing.md`): https://github.com/glynn568-glitch/fear-and-hunger-together

---

## Description

Play **Fear & Hunger** (the first game) together with up to 4 players in one shared dungeon. Stick in one party line or explore separate rooms at the same time, fight side by side, and bring fallen friends back at ritual circles.

An optional AI partner is built in for solo runs or open slots. It plays an unclaimed character, follows orders, manages its own hunger and wounds, fights its own turns, and can chat through an AI service or local model you connect (or play offline using built-in rules).

**Free fan mod, not made or endorsed by Miro Haverinen.** No game files or assets are included. Every player needs their own copy of *Fear & Hunger* (Steam or itch.io), and your game folder is never modified. Screenshots show *Fear & Hunger* (c) Miro Haverinen.

### Playing together by room code

One host and up to three friends can play together. Everyone opens **Together** on the title screen and enters a name.

1. **The host** chooses **Create room code** and sends the six-character room code privately to the group.
2. **Each friend** enters that same code under **Join a friend** and clicks **Join**.
3. The lobby opens when a friend joins. The host chooses **New run** or a save. Each friend picks a character or confirms their save. The host clicks **Start** when everyone is ready.

**Seeing "That link is not live yet"?** Cloudflare links can take several minutes to work. To switch to a room code, the host chooses **Stop hosting**, then **Create room code**. Use **Cloudflare link** only as a backup.

### Installation

1. **Windows:** Install through the [itch.io desktop app](https://itch.io/app) for automatic updates, or download and extract the Windows ZIP below.
   **Linux / Steam Deck:** Download and unzip the Linux build.
2. **Windows:** Run **Fear & Hunger Together.exe** (a single ~6.3 MB app; your browser opens automatically).
   **Linux / Steam Deck:** Run `play.sh` (add `play.sh` as a Non-Steam Game to launch from Steam Game Mode).

**Hide my IP address** is on by default. If a friend can't join by code, the host can choose **Stop hosting**, then **Other ways to host** and **Cloudflare link**. Wait for the link to appear before sharing it privately. Friends can paste it under **Join a friend**.

The Windows executable is unsigned and SmartScreen may show a warning. Check the [build details](https://github.com/glynn568-glitch/fear-and-hunger-together/blob/main/docs/code-signing.md). If your antivirus reports a threat, stop and report the detection name, file and version.

### Rejoining friends

Keep your player name. If friends keep playing after you **Quit to Title**, choose **Resume** in that same window (**R** or **RT**). After a dropped connection, reconnect promptly and look for **Resume last position**. To load a bed save together, everyone returns to the title, the host selects the save and each friend confirms **Play as** on their character card.

*Updating from v1:* v2 stores saves and settings in `%APPDATA%\FearAndHungerTogether` on Windows (`~/.local/share/fh-together` on Linux) and imports existing v1 saves automatically without overwriting them. The final v1 build (`0.1.24`) stays available below as a fallback download.

### Features

- **Shared or Split Exploration:** Roam separate floors or join a partner's party line (`Enter` / `A`) to transition through doors and enter battles together.
- Whoever touches an enemy hosts the fight. Nearby teammates watch it live and command their own characters.
- **Death & Revival:** Fallen players spectate living teammates and can be revived at ritual circles (or with two Soul Stones when **Balance changes** is on).
- **Personal Bags, Shared World:** Inventories stay personal, bed saves keep matching local copies for everyone so any teammate can host next time, and world progress stays synced.
- **Host Run Options** (in **Together** and Options): **Instanced loot**, **Balance changes**, and **Hexen anywhere** (`H` key or pause menu icon, with full mouse support).
- **Controller & Steam Deck Ready:** Full gamepad navigation across menus, lobby cards, battle prompts, and UI panels.

### Requirements

- A legitimate PC copy of **Fear & Hunger** (Steam or itch.io) on every player's PC, matching versions.
- **Windows:** Edge, Chrome, Brave, or Opera installed.
- **Linux / Steam Deck:** Chrome, Chromium, Edge, or Brave (Flatpak or native) plus internet on first run to fetch Node.js if missing.
- **Cloudflare links** are a backup. If the room server can't issue a code, the mod tries Cloudflare automatically. The first time you use a Cloudflare link, the mod downloads `cloudflared` and verifies it against Cloudflare's published checksum.
- **Optional talking AI partner:** Claude Code, Codex, Grok Build, an API key (Anthropic, xAI Grok, OpenAI, Google Gemini, OpenRouter, Hermes Agent), or Ollama / LM Studio. Works offline with no AI account using built-in tactics.

### Bug Reports

Press **Ctrl+Shift+B** in-game (or click **Copy a bug report** in **Together**) and open an issue on GitHub: https://github.com/glynn568-glitch/fear-and-hunger-together. Invite keys, API keys, and your Windows username are scrubbed automatically.
