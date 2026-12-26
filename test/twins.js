// Broken twins: each one takes a single fix back out of the mod, in the test's own copy of the
// code as it is served or loaded (never the files on disk), and runs the suite that proves the
// fix. That suite has to FAIL. A suite that still passes with its fix gone was proving nothing.
//   node test/twins.js            every twin (its suite once clean, then broken; six suites at a time,
//                                 one suite's twins one after another; FH_TEST_JOBS as run.js)
//   node test/twins.js paste-box  some of them
//   node test/twins.js --check    only that every twin still finds its code (lint runs this)
// FH_TWIN=<name> is read by test/lib.js (pages: the served /coop/ file) and test/twin-hook.js
// (the server: any of its own modules as Node loads it).
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out', 'twins');

// file: relative to the repo. find must occur exactly once in it.
const TWINS = {
    'rejected-name': {
        why: 'Leave retried a refused name in the local room and selected it for saves.',
        suite: 'v2-e2e', file: 'client/net.js',
        find: "if (!Coop.name) rememberName('');", put: 'rememberName(Coop.name);',
    },
    'premature-ready': {
        why: 'A save suggested by the lobby used to say Ready before its owner accepted it.',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: "if (!isHost() && me.ready) badge =", put: "if (!isHost() && (me.ready || L.mine)) badge =",
    },
    'missing-save-ready': {
        why: 'The host could start, but the guest never saw Ready on the confirmed save.',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: "if (!isHost() && me.ready) badge = 'Ready · ' + badge;", put: '',
    },
    'continue-during-start': {
        why: 'Enter chose Continue between the lobby calling the host and the start command arriving.',
        suite: 'lobbysave', file: 'client/lobby.js', rests: ['client/together.js'],
        find: 'if (wantLobby || called) {', put: 'if (wantLobby || L.going) {',
    },
    'hidden-title-active': {
        why: 'Closing Together while waiting for the start command reactivated the hidden title menu.',
        suite: 'lobbysave', file: 'client/together.js', rests: ['client/lobby.js'],
        find: 'if (menu && menu.visible && !(Coop.lobby', put: 'if (menu && !(Coop.lobby',
    },
    'lost-import-on-start': {
        why: 'A new run arrived before the next title update and replaced the save the guest had confirmed.',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: 'const { pick, slot } = pendingStart;', put: 'const { pick } = pendingStart; const slot = L.mine && L.mine.slot;',
    },
    'scroll-missed-backspace': {
        why: 'A fixed delay released Backspace between game polls, leaving the first letter of the prompt in the verse.',
        suite: 'scroll', file: 'test/scroll.js',
        find: 'try { await sampled(); } finally { await a.keyboard.up(k); }',
        put: 'try { await sleep(90); } finally { await a.keyboard.up(k); }',
    },
    'scroll-held-right': {
        why: 'The driver released Right after key repeat and typed the next column for the whole verse.',
        suite: 'scroll', file: 'test/scroll.js',
        find: 'await a.evaluate((button) => window.startTap(button, 7), i);',
        put: 'await a.evaluate((button, late) => window.startTap(button, late ? Input.keyRepeatWait + 1 : 7), i, delayed);',
    },
    'confirm-while-joining': {
        why: 'The guest kept pressing Enter after the opening. A world reply in that frame opened the partner menu and blocked walking.',
        suite: 'v2-e2e', file: 'test/lobbylib.js',
        find: 'held: held || started,', put: 'held,',
    },
    'distant-invite-error': {
        why: 'An unused code left the error below unrelated controls on short screens.',
        suite: 'v2-e2e', file: 'client/together.js', rests: ['client/coop.css'],
        find: ": ['report', 'import', 'partner', 'home'].includes(what)", put: ": ['report', 'import', 'partner', 'home', 'join'].includes(what)",
    },
    'clipped-help': {
        why: 'The controller guide lost its heading and last shortcuts at 540 pixels.',
        suite: 'pad', file: 'client/ui.js',
        find: "'@media (max-height: 700px) {'", put: "'@media (max-height: 1px) {'",
    },
    'held-invite': {
        why: 'Changing panels between mouse down and up loses a click on Copy.',
        suite: 'app', file: 'client/together.js',
        find: "if (box.matches(':active') || document.activeElement", put: 'if (document.activeElement',
    },
    'silent-lobby-copy': {
        why: 'A failed clipboard write in the lobby used to give no feedback.',
        suite: 'app', file: 'client/lobby.js',
        find: "                    () => Coop.toast('Could not copy. Select the invite and copy it manually.', 6000));", put: '                    () => {});',
    },
    'silent-lobby-leave': {
        why: 'A refused leave from the lobby was only visible inside the closed panel.',
        suite: 'app', file: 'client/together.js',
        find: "                if (what === 'leave' && !box.classList.contains('open')) Coop.toast(e.message, 6000);", put: '',
    },
    'covered-lobby': {
        why: 'The title menu hid and the lobby rendered, but Together still blocked the character cards.',
        suite: 'app', file: 'client/lobby.js', rests: ['client/together.js', 'test/lobbylib.js'],
        find: '            if (L.rows[Coop.id] && Coop.together) Coop.together.lobbyReady();', put: '',
    },
    'distant-host-error': {
        why: 'A host error used to land below Join a friend instead of under Host a game.',
        suite: 'publish', file: 'client/together.js',
        find: "        feedback(['online', 'cloudflare', 'offline', 'copy'].includes(what) ? 'join'",
        put: "        feedback(['online', 'cloudflare', 'offline', 'copy'].includes(what) ? 'rules'",
    },
    'reopened-together': {
        why: 'A later lobby refresh closed the panel a player reopened to copy a code or leave.',
        suite: 'app', file: 'client/together.js', rests: ['client/lobby.js', 'test/lobbylib.js'],
        find: "    function open(focusJoin) {\n        entering = '';",
        put: "    function open(focusJoin) {\n        entering = state.mode;",
    },
    'narrow-help': {
        why: 'Controller help clipped vertically on a narrow short screen when font scaling stopped at 1x.',
        suite: 'pad', file: 'client/ui.js',
        find: '        const scale = innerWidth < 766 ? Math.max(0.76, Math.min(baseScale, innerWidth / 766)) : baseScale;',
        put: '        const scale = baseScale;',
    },
    'stale-setup-reopen': {
        why: 'Reopening Partner settings left stale AI service buttons visible before the refresh arrived.',
        suite: 'setup', file: 'client/setup.js',
        find: "        $('.minds').textContent = '';",
        put: '',
    },
    'setup-saved-label': {
        why: 'The collapsed button must name the saved AI service rather than always saying without AI.',
        suite: 'setup', file: 'client/setup.js',
        find: "        $('[data-do=anyway]').textContent = current ? 'Call in with ' + current.label : 'Call in without AI';",
        put: "        $('[data-do=anyway]').textContent = 'Call in without AI';",
    },
    'idempotent-plays': {
        why: 'Clicking the already-selected character must not rewrite partner-mind.json unnecessarily.',
        suite: 'setup', file: 'client/setup.js', rests: ['tools/brain.js'],
        find: '    function pickPlays(id) {\n        if (plays === id) return;',
        put: '    function pickPlays(id) {',
    },
    'minds-settings-partner': {
        why: 'Partner settings panel must reflect settings.json partner.brain when no F8 pick is saved.',
        suite: 'minds', file: 'tools/brain.js', rests: ['tools/find-game.js'],
        find: "        ? await detect(partner).catch(() => ({ brain: 'none' }))",
        put: "        ? await detect({}).catch(() => ({ brain: 'none' }))",
    },
    'openai-url-upgrade-key': {
        why: '0.2.4 OpenAI picks with official URL must still read keys stored under keys[openai-url].',
        suite: 'minds', file: 'tools/brain.js',
        find: "    const legacyOpenAiKey = pick.brain === 'openai' && s.url && s.url.replace(/\\/+$/, '') === ownUrl && (!pick.url || pick.url.replace(/\\/+$/, '') === ownUrl) ? s.keys['openai-url'] : '';",
        put: "    const legacyOpenAiKey = '';",
    },
    'recall-host-change': {
        why: 'A local host tab left after its successor loaded, stranding the partner recall until another load.',
        suite: 'recall', file: 'room.js', rests: ['native/src/room.rs'],
        find: '        if (now && now.live && this._recall) this.maybeRecall();', put: '',
    },
    'park-single-burst': {
        why: 'A whole compressed save still stalled controls on a lossy relay connection.',
        suite: 'recovery', file: 'client/recover.js', rests: ['client/net.js', 'test/farfriend.js'],
        find: 'if (Coop.parkParts && body.gz && body.gz.length > PART)', put: 'if (false)',
    },
    'park-late-piece': {
        why: 'A delayed request for more bytes resumed a superseded upload after an exit save.',
        suite: 'recovery', file: 'client/recover.js',
        find: '        upload = null;\n        if (anyway === true)', put: '        if (anyway === true)',
    },
    'park-wrong-piece': {
        why: 'The host accepted a tail from a different upload or offset.',
        suite: 'unit', file: 'room.js', rests: ['native/src/room.rs'],
        find: 'if (part && (!pending || pending.n !== n || pending.gz.length !== part))', put: 'if (part && !pending)',
    },
    'park-stale-tail': {
        why: 'An unfinished upload on the host could overwrite an intervening explicit save.',
        suite: 'unit', file: 'room.js', rests: ['native/src/room.rs'],
        find: '                peer.parkUpload = null;\n                blob = parkBlob(msg);', put: '                blob = parkBlob(msg);',
    },
    'park-late-exit': {
        why: 'Both launchers can close a living partner on a safe map before compression finishes.',
        suite: 'recovery', file: 'client/recover.js', rests: ['tools/bot.js', 'native/src/cdp.rs'],
        find: 'return park(anyway, false);', put: 'return park(anyway, !anyway);',
    },
    'park-old-entry': {
        why: 'A checkpoint prepared on the old connection went out after a same-run reconnect.',
        suite: 'recovery', file: 'client/recover.js',
        find: 'entry !== started || ', put: '',
    },
    'park-compressor-throws': {
        why: 'A synchronous compression failure escaped the fallback and interrupted map updates.',
        suite: 'recovery', file: 'client/recover.js',
        find: 'async function gzip64(text)', put: 'function gzip64(text)',
    },
    'old-node-roots': {
        why: 'Linux with Node 18 installed never saw the system certificate bundle.',
        suite: 'unit', file: 'tools/system-ca.js', rests: ['play.sh'],
        find: "if (platform !== 'linux' || trusted || extra)", put: "if (true)",
    },
    'cloud-other-build': {
        why: 'A local rebuild replaced the executable that had passed packaging.',
        suite: 'unit', file: 'tools/package.js', rests: ['test/cloudcheck.js', 'test/remote.js'],
        find: 'if (!packaged.equals(fs.readFileSync(exePath)))', put: 'if (false)',
    },
    'cloud-local-path': {
        why: 'The private test upload could contain a local build path.',
        suite: 'unit', file: 'tools/package.js', rests: ['test/cloudcheck.js'],
        find: '    auditExe(exePath);', put: '',
    },
    'park-serialization': {
        why: 'A broken serializer must not take the map update down with it.',
        suite: 'recovery', file: 'client/recover.js',
        find: "            Coop.emit('parkno', { why: String(e && e.message || e) });", put: '            throw e;',
    },
    'park-retry': {
        why: 'A failed checkpoint load left the next regular bed tagged as a resume.',
        suite: 'recovery', file: 'client/recover.js',
        find: "            Coop.world._nextHow = '';", put: '',
    },
    'park-partial': {
        why: 'A direct write can destroy the old checkpoint before the new one is complete.',
        suite: 'recovery', file: 'room.js', rests: ['native/src/room.rs'],
        find: "        fs.writeFileSync(tmp, JSON.stringify(parked), { flush: true });",
        put: "        fs.writeFileSync(file, JSON.stringify(parked)); return;",
    },
    'park-incomplete': {
        why: 'A partial state from the game must not replace the last usable checkpoint.',
        suite: 'recovery', file: 'room.js', rests: ['native/src/room.rs'],
        find: " || !validCheckpoint(blob, msg.runId)", put: "",
    },
    'park-gz-ignored': {
        why: 'A far player\'s half-minute checkpoint, sent gzipped, was not unpacked: no recovery after a drop.',
        suite: 'unit', file: 'room.js', rests: ['native/src/room.rs'],
        find: "    if (typeof msg.gz !== 'string' || msg.gz.length > PARK_MAX) return null;", put: "    return null;",
    },
    'park-handoff': {
        why: 'Closing the tab during checkpoint delivery consumed the only copy.',
        suite: 'recovery', file: 'room.js', rests: ['native/src/room.rs'],
        find: "            this.send(peer, { t: 'parkdata', blob:",
        put: "            this.unpark(peer.name);\n            this.send(peer, { t: 'parkdata', blob:",
    },
    'park-replay': {
        why: 'A live player could ask for the handoff copy after returning.',
        suite: 'recovery', file: 'room.js', rests: ['native/src/room.rs'],
        find: '        if (!peer.named || peer.live) return null;', put: '        if (!peer.named) return null;',
    },
    'bed-previous': {
        why: 'A damaged bed had no working predecessor on the joining PC.',
        suite: 'recovery', file: 'client/save.js', rests: ['native/src/server.rs', 'server.js'],
        find: '            keepPrevious(savefileId, writing);', put: '',
    },
    'bed-header': {
        why: 'A recovered body can be paired with the wrong world if the newer stamp survives.',
        suite: 'recovery', file: 'client/save.js',
        find: '                info[slot] = back.info;', put: '',
    },
    'global-corrupt-lockout': {
        why: 'Checking !cache.data.global instead of !("global" in cache.data) locked saving out after global.rpgsave corruption.',
        suite: 'recovery', file: 'client/save.js',
        find: "                if (cache.name !== Coop.name || (cache.exists.global && !('global' in cache.data)) ||",
        put: "                if (cache.name !== Coop.name || (cache.exists.global && !cache.data.global) ||",
    },
    'global-previous': {
        why: 'A damaged global.rpgsave had no previous0 backup to restore the save list from.',
        suite: 'recovery', file: 'client/save.js', rests: ['native/src/server.rs', 'server.js'],
        find: "            put('previous0', cache.packed.global);", put: '',
    },
    'bed-double-damaged': {
        why: 'A slot whose primary and backup were both damaged stayed listed in globalInfo.',
        suite: 'recovery', file: 'client/save.js',
        find: '                info[slot] = null;', put: '',
    },
    'park-cross-run': {
        why: 'A human checkpoint from a finished run was offered as Resume in a fresh run.',
        suite: 'recovery', file: 'room.js', rests: ['native/src/room.rs'],
        find: '        if (this.founded && parked.runId && parked.runId !== this.runId) return null;',
        put: '        if (bot && this.founded && parked.runId && parked.runId !== this.runId) return null;',
    },
    'park-cross-run-world': {
        why: 'An old-run human checkpoint could still slip into a new run via world? if already in flight.',
        suite: 'recovery', file: 'room.js', rests: ['native/src/room.rs'],
        find: "            if (other && how === 'park') {\n                this.send(peer, { t: 'worldbusy', runId: this.runId });\n                break;\n            }",
        put: '',
    },
    'park-expired-render': {
        why: 'An expired parkdata reply left a dead Resume button rendered in the open lobby modal.',
        suite: 'recovery', file: 'client/recover.js',
        find: '            if (Coop.toast) Coop.toast(said, 8000);\n            if (Coop.lobby) Coop.lobby.render();',
        put: '            if (Coop.toast) Coop.toast(said, 8000);',
    },
    'motion-boot': {
        why: 'Loading the shipped animation plugin evaluates its settings object as code at startup.',
        suite: 'skillmotion', file: 'client/boot.js', rests: ['client/skill-motion.js'],
        find: "            plugin.name = '../../coop/skill-motion';", put: '',
    },
    'motion-tag': {
        why: 'The slash effect can play without the actor performing Leg sweep.',
        suite: 'skillmotion', file: 'client/skill-motion.js', rests: ['client/boot.js'],
        find: "tag === 'true' || types.has(skill.stypeId)", put: 'types.has(skill.stypeId)',
    },
    'motion-type': {
        why: 'Checking the skill tag alone misses the configured skill type.',
        suite: 'skillmotion', file: 'client/skill-motion.js', rests: ['client/boot.js'],
        find: 'types.has(skill.stypeId)', put: 'false',
    },
    'pointer-hidden': {
        why: 'The off-screen partner test must catch a missing arrow after the remote position actually arrives.',
        suite: 'pointer', file: 'client/pointer.js',
        find: "                p.el.style.display = 'block';",
        put: "                p.el.style.display = 'none';",
    },
    'hidden-save-scan': {
        why: 'A lobby update read the save index and built cards even for someone still on the map.',
        suite: 'playback', file: 'client/lobby.js',
        find: "        if (!box.classList.contains('open')) { lastModalNote = ''; return; }",
        put: "",
    },
    // Returning to a live run, local map interactions and turn controls (12/11).
    'saw-helper': {
        why: 'A co-op teammate within reach was invisible to the local helper check.',
        suite: 'playback', file: 'client/party.js',
        find: "            if (peer) $gameSwitches.setValue(assistFlags[peer.ai], true);",
        put: "            void peer;",
    },
    'lobby-reconnect-host': {
        why: 'After a disconnect the joining page saw its call before the host saw the new ID.',
        suite: 'lobby', file: 'test/lobby.js',
        find: "        await waitFor(a, (id) => Coop.lobby.line.includes(id), 15000, 'Ann sees the new call', idNow);",
        put: '',
    },
    'helper-dialogue': {
        why: 'The parallel equipment event could leave the host waiting for confirmation before Quit to Title on a slow link.',
        suite: 'playback', file: 'test/playback.js',
        find: "        await a.keyboard.down('Enter');",
        put: '',
    },
    'wheel-park': {
        why: 'A parallel wheel left no main event running, so the next checkpoint captured a temporary UI.',
        suite: 'playback', file: 'client/recover.js',
        find: "if (!Coop.connected || !Coop.world.live || Coop.tableBusy()) return 0;",
        put: "if (!Coop.connected || !Coop.world.live) return 0;",
    },
    'wheel-bed': {
        why: 'Saving alongside a friend could persist the Hexen wheel without its controlling events.',
        suite: 'playback', file: 'client/save.js',
        find: "&& !Coop.tableBusy() && !SceneManager.isSceneChanging()",
        put: "&& !SceneManager.isSceneChanging()",
    },
    'host-return-card': {
        why: 'The retained New run pick replayed the opening instead of restoring unsaved items.',
        suite: 'hostresume', file: 'client/lobby.js', rests: ['test/lobbylib.js', 'client/recover.js'],
        find: "        if (cardAct === 'resume' || act === 'resume') {\n            Coop.resumeRun();",
        put: "        if (cardAct === 'resume' || act === 'resume') {\n            if (cardAct) say('join'); else Coop.resumeRun();",
    },
    'host-return-footer': {
        why: 'The host had a second misleading Rejoin button beside Resume.',
        suite: 'hostresume', file: 'client/lobby.js', rests: ['test/lobbylib.js', 'client/recover.js'],
        find: 'if (myChar && !resume) html +=', put: 'if (myChar) html +=',
    },
    'quit-resume': {
        why: 'Quitting to title while the partner played on discarded the current character.',
        suite: 'playback', file: 'client/recover.js',
        find: "if (Coop.world.live && Coop.connected && !Coop.dead && !Coop.battle && !Coop.tableBusy()",
        put: "if (false",
    },
    'presence-cost': {
        why: 'Presence serialized every update even when it was too soon to send.',
        suite: 'playback', file: 'client/presence.js',
        find: "        if (!force && now - lastTime < 40) return;\n        const snap = snapshot();\n        const text = JSON.stringify(snap);",
        put: "        const snap = snapshot();\n        const text = JSON.stringify(snap);\n        if (!force && now - lastTime < 40) return;",
    },
    'turn-name': {
        why: 'Without the player name in the battle row a shared command list can look unresponsive to the person waiting.',
        suite: 'battle', file: 'client/battle.js',
        find: '        this.drawText(label, x + offset, y, space - offset);',
        put: '',
    },
    'card-save': {
        why: 'The character card silently preferred a new character over the matching save.',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: " + matching + acts + ",
        put: " + acts + matching + ",
    },
    'pad-missed-a': {
        why: 'A short simulated A press ended before the title lobby sampled the controller.',
        suite: 'pad', file: 'test/pad.js',
        find: 'try { await sampled(start); } finally {',
        put: 'try { await sleep(150); } finally {',
    },
    'pad-card-focus': {
        why: 'Redrawing a confirmation lost the focused controller button and sent navigation back to the first card.',
        suite: 'pad', file: 'client/lobby.js',
        find: 'if (same) same.focus();',
        put: '',
    },
    'pad-confirm-stale': {
        why: 'Resuming instead of confirming a fresh start left the next visit one click away from losing progress.',
        suite: 'pad', file: 'client/lobby.js',
        find: "if (L.confirm) { L.confirm = null; setWhy(''); }",
        put: '',
    },
    'resume-fresh': {
        why: 'After a dropped connection one mistaken click started a new character instead of keeping the checkpoint.',
        suite: 'gaps', file: 'client/lobby.js',
        find: "if (Coop.resumeLabel && Coop.resumeLabel() && (!L.confirm || L.confirm.fresh !== charId)) {",
        put: "if (false) {",
    },
    'resume-pad': {
        why: 'The lobby swallowed RT instead of resuming from the title on a gamepad.',
        suite: 'pad', file: 'client/pad.js',
        find: "if (box.id === 'coop-lobby' && down(RT) && box.querySelector('[data-do=resume]')) {",
        put: "if (false) {",
    },
    // g19 (11/22 review): someone playing alone held the hounds and the call; a bed with no world was saved alongside
    'alone-says': {
        why: '11/22: a page refused into its own game said only up, so every page took it for someone on the way in',
        suite: 'houndhold', file: 'client/presence.js',
        find: "            const alone = Coop.world.otherRun || Coop.world.sameAs ? 1 : 0;",
        put: "            const alone = 0;",
    },
    'alone-no-bark': {
        why: '11/22: the yard and forest hounds waited for good on someone playing a game of their own',
        suite: 'houndhold', file: 'client/events.js',
        find: "            if (p.alone) continue; // playing a game of their own: not coming in\n",
        put: "",
    },
    'alone-off-line': {
        why: '11/22: called, then refused into a game of their own: the call waited on them for good (up never went off)',
        suite: 'lobbyroom', file: 'room.js',
        find: "            if (peer.named && !peer.live && msg.st === 'title' && (!msg.up || msg.alone) && this.inLine(peer)) {",
        put: "            if (peer.named && !peer.live && msg.st === 'title' && !msg.up && this.inLine(peer)) {",
    },
    'bed-no-world': {
        why: '11/22: the room could not keep a bed\'s world and said nothing; its saves would carry on into an empty world',
        suite: 'roomfix', file: 'room.js',
        find: "                this.send(peer, { t: 'savefail', stamp: Number(msg.stamp), why: writeWhy(e) });\n",
        put: "",
    },
    'bed-no-world-said': {
        why: '11/22: the page did not say a bed whose world the host could not keep',
        suite: 'roomfix', file: 'client/save.js',
        find: "        failSave(false);\n    });\n    function putBack(b) {\n",
        put: "    });\n    function putBack(b) {\n",
    },
    'save-no-char-said': {
        why: '11/24 review: the host choosing a save with no character in it got a buzz and nothing said',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: "                Coop.note('lobby: save ' + saveSlot + ' refused: ' + why);\n                setWhy(why);\n                if (Coop.toast) Coop.toast(why, 6000);\n",
        put: "                Coop.note('lobby: save ' + saveSlot + ' refused: ' + why);\n",
    },
    'bed-put-back': {
        why: '11/24 review: a bed whose world the host could not keep stayed in its slot over the good save, while the page said it did not write',
        suite: 'roomfix', file: 'client/save.js',
        find: "        if (before && Number(msg && msg.stamp) === before.stamp) putBack(before);\n",
        put: "",
    },
    'bed-put-back-stamp': {
        why: '11/24 review: the room\'s savefail did not say which bed, so the page could not put the slot back',
        suite: 'roomfix', file: 'room.js',
        find: "                this.send(peer, { t: 'savefail', stamp: Number(msg.stamp), why: writeWhy(e) });\n",
        put: "                this.send(peer, { t: 'savefail', why: writeWhy(e) });\n",
    },
    // g18 (11/22 save stamps on the host clock), from docs/grok/g18-twins.txt
    'host-now': {
        why: '11/22: hello did not carry the host clock, so a page set 15 minutes off stamped its own',
        suite: 'stamps', file: 'room.js',
        find: "        this.send(peer, { t: 'hello', id, peers: this.roster(), relayOnly: this.relayOnly, rules: this.rules, now: Date.now(), mayDecide: !!(peer.host && !this.hostPerson()), mcast: true, parkGz: true, parkParts: true });",
        put: "        this.send(peer, { t: 'hello', id, peers: this.roster(), relayOnly: this.relayOnly, rules: this.rules, mayDecide: !!(peer.host && !this.hostPerson()), mcast: true, parkGz: true, parkParts: true });",
    },
    'clock-offset': {
        why: '11/22: the page ignored the host clock on hello, so its beds stayed on its own clock',
        suite: 'stamps', file: 'client/net.js',
        find: "        Coop.clockOffset = typeof msg.now === 'number' ? msg.now - Date.now() : 0;",
        put: '        Coop.clockOffset = 0;',
    },
    'bed-clock': {
        why: '11/22: a bed in a run was stamped with the page clock',
        suite: 'stamps', file: 'client/save.js',
        find: '        const stamp = quiet && pending ? pending.stamp : (Coop.world.live ? Coop.now() : Date.now());',
        put: '        const stamp = quiet && pending ? pending.stamp : Date.now();',
    },
    // g16a (11/22 design review), from docs/grok/g16a-twins.txt
    'focus-join': {
        why: '11/22: a join link at the title focused Host online, so A or Enter hosted',
        suite: 'uifix', file: 'client/together.js',
        find: "        setTimeout(() => { const joinBtn = $('[data-do=join]'); const b = focusJoin && joinBtn && !joinBtn.closest('[hidden]') ? joinBtn : box.querySelector('button.big:not([hidden])'); if (b) b.focus(); }, 0);",
        put: "        setTimeout(() => { const b = box.querySelector('button.big:not([hidden])'); if (b) b.focus(); }, 0);",
    },
    'host-link': {
        why: '11/22: a joiner whose host was gone said "Trying again" for ever',
        suite: 'uifix', file: 'client/ui.js',
        find: '            hostLinkTimer = setTimeout(sayHostLink, 30000);',
        put: '            hostLinkTimer = setTimeout(sayHostLink, 3000000);',
    },
    'script-error': {
        why: '11/22: SceneManager.catchException drew the red screen and the log never saw the stack',
        suite: 'uifix', file: 'client/fixes.js',
        find: "        if (window.Coop && Coop.note) Coop.note(Coop._scriptError = 'script error: ' + text);",
        put: '',
    },
    'report-unread': {
        why: '11/22: a bug report whose server log could not be read still said it was copied',
        suite: 'uifix', file: 'client/together.js',
        find: "        const unread = 'The server log could not be read. Send server-*.log and launcher.log from your FearAndHungerTogether data folder.';",
        put: "        const unread = 'Bug report copied. Paste it into your message about the bug.';",
    },
    'report-state': {
        why: '11/22: the bug report said nothing about the line, the world or this PC\'s saves once the socket was down',
        suite: 'uifix', file: 'client/together.js',
        find: "        return [connection, world, 'saves: ' + saveList(), 'last error: ' + (Coop._scriptError || 'none')].join('\\n');",
        put: "        return '';",
    },
    'name-pad': {
        why: '11/22: a controller could not submit or leave the name box',
        suite: 'uifix', file: 'client/pad.js',
        find: "            // The title will not start without a name, and this box had no pad way out (11/22).\n            if (down(A)) send('keydown', ['Enter', 13, 'Enter'], document.activeElement);\n            if (down(B)) send('keydown', ['Escape', 27, 'Escape'], document.activeElement);",
        put: '',
    },
    'name-held': {
        why: '11/22: A on the name box would also have been OK in the game',
        suite: 'uifix', file: 'client/pad.js',
        find: '    Coop.padHeld = function () { return !!(panel() || chatOpen() || nameOpen()); };',
        put: '    Coop.padHeld = function () { return !!(panel() || chatOpen()); };',
    },
    'name-steam': {
        why: '11/22: after a controller, "Type a name first" did not say how a Steam Deck opens the keyboard',
        suite: 'uifix', file: 'client/ui.js',
        find: "            ? 'Type a name first (bottom left). Steam+X opens the keyboard on a Steam Deck.'",
        put: "            ? 'Type a name first (bottom left).'",
    },
    'name-mouse': {
        why: '11/22: New Game could run before the name box blurred, so a click started on an empty name',
        suite: 'uifix', file: 'client/ui.js',
        find: '        if (typed) Coop.setName(typed);',
        put: '        if (false) Coop.setName(typed);',
    },
    'banner-click': {
        why: '11/22: the carry-on line was pointer-events none, so a mouse could not take it',
        suite: 'uifix', file: 'client/recover.js',
        find: "    box.style.cssText = 'position:fixed;left:50%;top:9%;transform:translateX(-50%);z-index:56;pointer-events:auto;cursor:pointer;display:none;white-space:nowrap;'",
        put: "    box.style.cssText = 'position:fixed;left:50%;top:9%;transform:translateX(-50%);z-index:56;pointer-events:none;display:none;white-space:nowrap;'",
    },
    'banner-listen': {
        why: '11/22: the carry-on line had no click, so the mouse could not do what R does',
        suite: 'uifix', file: 'client/recover.js',
        find: "    box.addEventListener('click', carryOn);",
        put: '',
    },
    'banner-text': {
        why: '11/22: the carry-on line did not say a click would do it',
        suite: 'uifix', file: 'client/recover.js',
        find: "        box.textContent = 'You dropped out ' + (offer.ageSec < 90 ? 'a moment' : mins + ' minutes') + ' ago. Press ' + Coop.keyName('R') + ' to carry on from there. Or click here.';",
        put: "        box.textContent = 'You dropped out ' + (offer.ageSec < 90 ? 'a moment' : mins + ' minutes') + ' ago. Press ' + Coop.keyName('R') + ' to carry on from there.';",
    },
    'park-empty': {
        why: '11/22: R with an empty park did nothing',
        suite: 'uifix', file: 'client/recover.js',
        find: "            const said = 'Nothing was kept from that drop. The last bed save is the safe point.';",
        put: "            const said = '';",
    },
    'parkno': {
        why: '11/22: a park that did not write was only a silence',
        suite: 'uifix', file: 'client/recover.js',
        find: "        const said = 'Checkpoint failed. Try Resume if available, or Continue from a bed save.';",
        put: "        const said = '';",
    },
    'chat-keys': {
        why: '11/22: the chat line kept saying Enter and Esc after a controller was in use',
        suite: 'uifix', file: 'client/chat.js',
        find: "        input.placeholder = 'Say something (' + Coop.keyName('Enter') + ' sends, ' + Coop.keyName('Esc') + ' cancels)';",
        put: "        input.placeholder = 'Say something (Enter sends, Esc cancels)';",
    },
    'names-enter': {
        why: '11/22: Coop.keyName had no pad name for Enter, so prompts could not say A',
        suite: 'uifix', file: 'client/pad.js',
        find: "    const NAMES = { F: 'R3', Y: 'Start', R: 'RT', Esc: 'B', Tab: 'LT', F1: 'View', Enter: 'A' };",
        put: "    const NAMES = { F: 'R3', Y: 'Start', R: 'RT', Esc: 'B', Tab: 'LT', F1: 'View' };",
    },
    'help-keys': {
        why: '11/22: the help key column was written once, so it stayed on keyboard names after a controller',
        suite: 'uifix', file: 'client/ui.js',
        find: '        fillKeys();',
        put: '',
    },
    'help-f8': {
        why: '11/22: F8 has no pad button and the help did not say Together does the same thing',
        suite: 'uifix', file: 'client/ui.js',
        find: " or in Together on the title screen.", put: ".",
    },
    'help-g': {
        why: '11/22: G has no pad button and the help did not say the bag lays the trap too',
        suite: 'uifix', file: 'client/ui.js',
        find: " (also from the bag)", put: "",
    },
    'version-note': {
        why: '11/22: a version refusal was toasted on the joiner and not written down',
        suite: 'uifix', file: 'client/net.js',
        find: '        Coop.note(Coop.refused);',
        put: '',
    },
    'replaced': {
        why: '11/22: the tab that lost its token kept reconnecting and pushed the new one off',
        suite: 'uifix', file: 'client/net.js',
        find: "        Coop.refused = 'This game is open in another tab or window.';",
        put: '',
    },
    // g16b (11/22 design review), from docs/grok/g16b-twins.txt
    'bring-keeps-trying': {
        why: '11/22: a fight longer than 15 seconds left a brought character on the other run\'s map',
        suite: 'roomfix', file: 'client/state.js',
        find: '        if (!World._bringBy || !World.live) return;',
        put: '        if (Date.now() > World._bringBy || !World.live) { World._bringBy = 0; return; }',
    },
    'turned-told': {
        why: '11/22: the host\'s page was never told who had been turned away, or why',
        suite: 'roomfix', file: 'server.js',
        find: "        for (const p of room.peers.values()) if (p.host && !room.isBot(p)) room.send(p, { t: 'turned', text });",
        put: "        if (false) for (const p of room.peers.values()) if (p.host && !room.isBot(p)) room.send(p, { t: 'turned', text });",
    },
    'save-told': {
        why: '11/22: a save that did not write only buzzed',
        suite: 'roomfix', file: 'client/save.js',
        find: '        if (!ok && !quiet) failSave(false);',
        put: '        if (false) failSave(false);',
    },
    'save-alongside-told': {
        why: '11/22: the save made beside someone else\'s failed the same way, and said nothing',
        suite: 'roomfix', file: 'client/save.js',
        find: '        } else failSave(true);',
        put: '        } else if (false) failSave(true);',
    },
    'save-write-lives': {
        why: '11/22: a save write that threw killed the process (nothing handles uncaughtException)',
        suite: 'roomfix', file: 'server.js',
        find: "                console.error('could not write a save: ' + (e && e.message));",
        put: '                throw e;',
    },
    'world-write-lives': {
        why: '11/22: persisting the world threw the same way and killed the process',
        suite: 'roomfix', file: 'room.js',
        find: "        } catch (e) { console.error('could not save the world: ' + (e && e.message)); }",
        put: '        } catch (e) { throw e; }',
    },
    'bed-write-lives': {
        why: '11/22: keeping the world beside a save threw and killed the process',
        suite: 'roomfix', file: 'room.js',
        find: "                console.error('could not keep the save: ' + (e && e.message));",
        put: '                throw e;',
    },
    'saves-where': {
        why: '11/22: the readme still said saves live on the host\'s PC',
        suite: 'roomfix', file: 'README.md',
        find: "- Saves live in your user-data folder (`%APPDATA%\\FearAndHungerTogether\\saves` on Windows, `~/.local/share/fh-together/saves` on Linux) on each player's own PC, not in the game's own save folder.",
        put: "- Saves live in your user-data folder (`%APPDATA%\\FearAndHungerTogether\\saves` on Windows, `~/.local/share/fh-together/saves` on Linux) on the host's PC (a friend's saves too), not in the game's own save folder.",
    },
    'worldfail-answered': {
        why: '11/22: a world ask that threw was only logged, and the page stayed entering',
        suite: 'roomfix', file: 'room.js',
        find: "                if (msg.t === 'world?') this.send(peer, { t: 'worldfail', why: String(e && e.message || 'failed').slice(0, 180) });",
        put: "                if (false) this.send(peer, { t: 'worldfail', why: String(e && e.message || 'failed').slice(0, 180) });",
    },
    'park-told': {
        why: '11/22: a park that did not write was a line in the host\'s log and nothing on that player\'s page',
        suite: 'roomfix', file: 'room.js',
        find: "                this.send(peer, { t: 'parkno', why });",
        put: "                if (false) this.send(peer, { t: 'parkno', why });",
    },
    'slot-unread': {
        why: '11/22: a slot that could not be read left the success toast up and dropped the player on the title',
        suite: 'roomfix', file: 'client/state.js',
        find: '                if (Coop.toast) Coop.toast(unread, 9000);',
        put: '                if (false) Coop.toast(unread, 9000);',
    },
    'tab-replaced': {
        why: '11/22: the old tab was cut off before it could be told its own tab had come back',
        suite: 'roomfix', file: 'room.js',
        find: "                this.send(clash, { t: 'replaced' });",
        put: "                if (false) this.send(clash, { t: 'replaced' });",
    },
    'no-host-saves': {
        why: '11/22: a joiner with no save under a name was handed whatever the host still had filed there',
        suite: 'roomfix', file: 'server.js',
        find: '    handleStore(req, res, own);',
        put: `    if (req.method === 'GET' && !fs.existsSync(own)) {
            const headers = { 'x-forwarded-for': '203.0.113.9' };
            if (req.headers['x-fh-token']) headers['x-fh-token'] = req.headers['x-fh-token'];
            fetch(JOIN.origin + req.url, { headers }).then((r) => (r.ok ? r.arrayBuffer() : null)).then((buf) => {
                if (!buf) { res.writeHead(404); res.end(); return; }
                try { fs.mkdirSync(path.dirname(own), { recursive: true }); fs.writeFileSync(own, Buffer.from(buf)); } catch (err) { /* still answer */ }
                res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(Buffer.from(buf));
            }).catch(() => { if (!res.headersSent) { res.writeHead(404); res.end(); } });
            return;
        }
        handleStore(req, res, own);`,
    },
    // g16c (11/22 design review), from docs/grok/g16c-twins.txt
    'bark-held': {
        why: '11/22: the yard bark timer (variable 211) called the hounds while a friend was still in the opening',
        suite: 'houndhold', file: 'client/events.js',
        find: "        if (id === BARK && value > (this._data[id] || 0) && Ev.barkHeld() && [100, 180, 220].indexOf(this._data[id] || 0) < 0) return;",
        put: "        if (false) return;",
    },
    'flake-keeps-running': {
        why: 'Even three clean retries leave release blocked. Stop scheduling later modes.',
        suite: 'gatecheck', file: 'test/gate.js', rests: ['test/run.js', 'test/lock.js'],
        find: "if (bail && !modeOk(r)) {", put: "if (bail && r.broken.length) {",
    },
    'flaky-blocks': {
        why: '11/22 ruling: a suite that fails in the run and passes three times alone is flaky, and that blocks the release',
        suite: 'houndhold', file: 'test/gate.js',
        find: "    return !broken.length && !flaky.length;",
        put: "    return !broken.length;",
    },
    'one-tunnel': {
        why: '11/22: hosting online a second time replaced the key and link while already online',
        suite: 'houndhold', file: 'server.js',
        find: '        } else if (!online) {\n',
        put: '        } else if (true) {\n',
    },
    'deck-title': {
        why: 'A second launch selected an unrelated window by a word in its title.',
        suite: 'deck', file: 'play.sh',
        find: '        echo "Fear & Hunger Together is already running. Switch to its window."',
        put: '        wmctrl -a "Fear & Hunger" || true\n        echo "Fear & Hunger Together is already running. Switch to its window."',
    },
    'second-window': {
        why: '11/22: a second start while the server was up started another server instead of saying already running',
        suite: 'houndhold', file: 'play.sh',
        find: '    *\'"fh":"together\'*|*\'"fh": "together\'*)',
        put: '    __never_match_already_running__)',
    },
    'picker-waits': {
        why: '11/21 live: the picker held to the lobby\'s pick waited for a button; by touch on a Deck there was none ("stuck on enki")',
        suite: 'lobby', file: 'client/lobby.js',
        find: "                if (name === 'ok') return shown;", put: "                if (name === 'ok' && !shown) return false;",
    },
    'dead-brought': {
        why: 'advisor 11/22: a save made dead (alongside someone else\'s) was offered as a character to bring into a new run',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: "            if (!save || !save.char || save.dead) return;", put: "            if (!save || !save.char) return;",
    },
    'other-run-busy': {
        why: '11/21 ruling: a friend\'s save of another run was turned away (worldbusy); the host\'s run takes priority, nobody\'s save is blocked',
        suite: 'lobbysave', file: 'room.js',
        find: '            if (other && this.isBot(peer)) {', put: '            if (other) {',
    },
    'other-run-unlisted': {
        why: '11/21 live: only a save of the run being played showed; the friend\'s saves of other runs were nowhere on screen',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: '            for (const o of otherSaves()) otherByChar[o.char] = o;', put: '            for (const o of []) otherByChar[o.char] = o;',
    },
    'other-run-unasked': {
        why: 'his 11/22 "we should be clear": a save of another run was brought in without saying its run\'s progress stays behind',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: "            } else if (cardAct === 'other') {\n                const slot = Number(b.getAttribute('data-slot'));\n                const save = otherSaves().find((o) => o.slot === slot);\n                if (!save) return;\n                if (!L.confirm || L.confirm.slot !== save.slot) {",
        put: "            } else if (cardAct === 'other') {\n                const slot = Number(b.getAttribute('data-slot'));\n                const save = otherSaves().find((o) => o.slot === slot);\n                if (!save) return;\n                if (false) {",
    },
    'other-run-where': {
        why: 'a character brought from another run stood where that run left them, maybe floors past the host',
        suite: 'lobbysave', file: 'client/state.js',
        find: '        if (msg.other) {\n            World._bringBy = Date.now() + 15000;', put: '        if (msg.other) {\n            World._bringBy = 0;',
    },
    'other-run-worldwhen': {
        why: 'advisor 11/22: with worldbusy gone, a save of another run met the carried-on-moment check and bounced',
        suite: 'lobbyswitch', file: 'room.js',
        find: "if (this.founded && how === 'load' && !other && msg.runId", put: "if (this.founded && how === 'load' && msg.runId",
    },
    'grey-unnamed': {
        why: '11/21 live: a greyed character said nothing of whose it was ("Cahara blocked")',
        suite: 'lobby', file: 'client/lobby.js',
        find: "            } else if (taken) {\n                badge = 'Taken by ' + taken;", put: "            } else if (taken) {\n                badge = 'Taken';",
    },
    'start-unsaid': {
        why: 'his 11/21 "the menu system wasnt clear enough": a greyed Start did not say whom it waited on',
        suite: 'lobby', file: 'client/lobby.js',
        find: ">Start' + (wait.length ? ' (waiting on ' + esc(wait.join(', ')) + ')' : '') + '</button>'", put: ">Start</button>'",
    },
    'rechoose-stuck': {
        why: '11/22: choosing again while ready was refused (the room keeps a ready player\'s character): the ready goes first',
        suite: 'lobby', file: 'client/lobby.js',
        find: "        if (!isHost() && myRow().ready) say('ready', { on: false });\n", put: '',
    },
    'lobby-silent': {
        why: '11/21 live: the room dropped picks, readies and joins without a word, twice "nothing works"',
        suite: 'lobbyroom', file: 'room.js',
        find: '            this.send(peer, { t: \'lobbyno\', do: msg.do, why });\n', put: '',
    },
    'joiner-log': {
        why: '11/21 live: a joiner\'s PC logged nothing past "joined"; the evidence sat on the host\'s Deck',
        suite: 'lobbysave', file: 'server.js',
        find: '        if (!isBinary) keepNotes(data);\n', put: '',
    },
    'home-body': {
        why: 'his call 11/20: a living partner F8 sent home was thrown away; the next call was somebody new',
        suite: 'partner', file: 'room.js',
        find: 'else if (sent) this.keepHome(peer.name);', put: 'else if (sent) this.unpark(peer.name);',
    },
    'home-beside': {
        why: 'his call 11/20: a body called back after F8 came in where it had left, maybe floors away from the host',
        suite: 'partner', file: 'tools/bot-page.js',
        find: '            if (who && who.m && !near && !$gamePlayer.isTransferring()) { Coop.transferTo(who, 2); log(\'back from home; joining \' + who.name); }\n', put: '',
    },
    'home-fight': {
        why: 'advisor 11/20: F8 in a fight kept the body from before it, so a losing partner could be sent home and called back whole',
        suite: 'partner', file: 'room.js',
        find: '            if (sent && sent.fight && parked.at < sent.at && parked.droppedAs !== \'dead\') parked.droppedAs = sent.fight;\n', put: '',
    },
    'home-dead': {
        why: 'his call 11/20: a dead partner sent home kept its body only 20 minutes; then the next call was alive and fresh',
        suite: 'partner', file: 'room.js',
        find: '        if (peer.named && this.sentHome.has(peer.name.toLowerCase()) && !this.recallHolds(peer)) this.keepHome(peer.name);\n', put: '',
    },
    'home-dies-leaving': {
        why: 'review 11/21: F8 in a fight, killed in it before it left: it went to the title as if alive and came back at 1 HP',
        suite: 'partner', file: 'tools/bot.js',
        find: '                if (Coop.dead) return (Coop.parkNow && Coop.parkNow(true)) || \'\';\n', put: '',
    },
    'home-death-stays': {
        why: 'review 11/21: a park marked dead before the F8 press was turned into a fight drop (1 HP)',
        suite: 'partner', file: 'room.js',
        find: ' && parked.droppedAs !== \'dead\') parked.droppedAs = sent.fight;', put: ') parked.droppedAs = sent.fight;',
    },
    'home-taken': {
        why: 'a kept body whose character someone now plays was turned away at the door and spent',
        suite: 'partner', file: 'partners.js',
        find: ' || (row && new Set(initials || []).has(row[1]))', put: '',
    },
    'bot-dressing': {
        why: '10/21 marathons froze the host: the bot\'s change of clothes handed pieces back, each asking for another change',
        suite: 'ai', file: 'tools/bot-page.js',
        find: ' && Coop.world.live && !BOT.dressing) {', put: ' && Coop.world.live) {',
    },
    'log-late': {
        why: 'review 10/21: a second start (Play pressed twice) moved the running session\'s log away before finding the port taken',
        suite: 'meterline', file: 'server.js',
        find: 'let LOG = null;\n', put: 'let LOG = null;\nprocess.nextTick(() => openLog());\n',
    },
    'notes-cap': {
        why: 'review 10/21: a page throwing in a loop could fill the host\'s disk with notes',
        suite: 'meterline', file: 'room.js',
        find: '                if (peer.notesN > NOTES_PER_MIN) continue;\n', put: '',
    },
    'flatpak-partner': {
        why: 'his 10/21: a Steam Deck player could not call an AI partner in (its Chrome is a Flatpak)',
        suite: 'deck', file: 'tools/bot.js',
        find: "    ...(process.platform === 'linux' ? linuxBrowsers() : [])].find(", put: '    ].find(',
    },
    'second-rider': {
        why: 'field 11/11: the second of two players to ride the lift down stood hidden at the bottom for good (the switch was on already, so the arrival was never theirs)',
        suite: 'lift', file: 'client/state.js',
        find: "        } else if (after && byHand() && World.isShared('sw', id)) {", put: '        } else if (false) {',
    },
    'loot-claim': {
        why: 'itch 11/13: two players searching one crate while the first one\'s "You find" box was up both got its loot (the crate is marked taken only after the box)',
        suite: 'loot', file: 'client/state.js',
        find: '            if (mark && World.isShared(mark[0], mark[1])) {', put: '            if (false) {',
    },
    'loot-claim-jumps': {
        why: 'a chest\'s Open branch plays the coin flip, which jumps back to its own label: stopping at any jump left the chest open to a second player until the flip was over',
        suite: 'loot', file: 'client/state.js',
        find: '                    if (c.code === 119) { jumps.push(labels[c.parameters[0]]); continue; }', put: '                    if (c.code === 119) break;',
    },
    'loot-instanced-switch': {
        why: 'Instanced loot covered crates marked by their own letter but not the chests, shelves and crates marked by a shared switch (chest1, bookshelf1: 268 of them)',
        suite: 'loot', file: 'client/state.js',
        find: 'const swShared = (id) => worldSw.has(id) && !(Coop.rules.loot && lootSw.has(id));', put: 'const swShared = (id) => worldSw.has(id);',
    },
    'loot-instanced': {
        why: 'itch 11/13 ask: with the host\'s Instanced loot on, a crate one player took must still hold the other player\'s find',
        suite: 'loot', file: 'client/state.js',
        find: 'const ssLocal = (key) => privateSs.has(key) || (Coop.rules.loot && lootSs.has(key));', put: 'const ssLocal = (key) => privateSs.has(key);',
    },
    'loot-off-shares': {
        why: 'Grok g16: the host turning Instanced loot off left each player\'s taken crates full for the others, two worlds',
        suite: 'loot', file: 'client/state.js',
        find: "            for (const k of lootSs) if ($gameSelfSwitches._data[k]) queue('ss', k, 1);\n", put: '',
    },
    'follow-late-tileset': {
        why: 'gate 11/15: following through the Ancient city door before the partner\'s next word gave the follower the map\'s old walls',
        suite: 'follow', file: 'client/presence.js',
        find: "            && !$gamePlayer.isTransferring() && peer.ts && $gameMap.tilesetId() !== peer.ts) $gameMap.changeTileset(peer.ts);", put: '            && false) $gameMap.changeTileset(peer.ts);',
    },
    'loot-body': {
        why: 'his 11/15: guard and priest bodies still went to whoever searched first, with Instanced loot on or off (the census judged the whole page, soul stone and seed arms included)',
        suite: 'loot', file: 'client/census.json',
        find: '"swLoot":[1061,45,', put: '"swLoot":[1061,',
    },
    'loot-skip': {
        why: 'guard1 on three Entrance layouts: his search also turns his "dead" switch off, so with Instanced loot on the partner met him alive again',
        suite: 'loot', file: 'client/state.js',
        find: '                if (c && c.coopSkip) { this._index++; return true; }\n', put: '',
    },
    'loot-skip-reload': {
        why: 'advisor 11/16, before 0.1.21 shipped: the skips were tagged at map setup only, and back from the guard\'s fight (or the menu) the game loads the map\'s file again without one, so the search after his fight turned him alive for the partner',
        suite: 'loot', file: 'client/state.js',
        find: '        if (object === window.$dataMap) tagSkips();\n    };\n',
        put: '    };\n    const _setupTwin = Game_Map.prototype.setup;\n    Game_Map.prototype.setup = function (mapId) { _setupTwin.call(this, mapId); tagSkips(); };\n',
    },
    'loot-rules-restart': {
        why: 'Grok g16: a restarted server said Instanced loot was off to whoever came back before the host, whose finds then went into the shared world',
        suite: 'loot', file: 'room.js',
        find: '                if (saved) this.takeRules(saved.rules);\n', put: '',
    },
    'plate-is-no-ride': {
        why: 'Grok g13: a second player stepping on a plate that only turns a flag on was given the scene it opens (Francois: hidden, thrown into his fight)',
        suite: 'lift', file: 'client/state.js',
        find: 'ev._trigger <= 2 && carriesOff(this._interpreter._list);', put: 'ev._trigger <= 2;',
    },
    'still-in-a-scene': {
        why: 'field 11/11: enemies walked up to a player in a conversation and ringed him (alone, the game stops every event then)',
        suite: 'encounter', file: 'client/events.js',
        find: "        if (target.st === 'event') return;\n", put: '',
    },
    'whose-scene': {
        why: 'world switches started other players\' scenes on everyone (the hound, the elevator, Trortur)',
        suite: 'scenes', file: 'client/state.js',
        find: 'return leadsToActing(page, ev._mapId, ev._eventId, new Set());', put: 'return false;',
    },
    'passages-way-back': {
        why: 'a follower onto the Passages of Ma\'habre had no way back: map 0, black for good (11/02)',
        suite: 'mahabre', file: 'client/presence.js',
        find: '        keepWayBack(peer.m);\n', put: '',
    },
    'scene-steps': {
        why: 'the Beacon of the Depths ran its steps on a bystander: tint and light for good (11/02)',
        suite: 'mahabre', file: 'client/state.js',
        find: 'if (!yes && window.$dataMap && $dataMap.events) {', put: 'if (false) {',
    },
    'whoever-alone': {
        why: 'Le\'garde waited on the next plane only for whoever set his flag: the other stood there unseen, no menu (11/02)',
        suite: 'mahabre', file: 'client/state.js',
        find: "        if (WHOEVER_IS_THERE.has(ev._mapId + ',' + ev._eventId) && !Coop.peersHere().length) return false;\n", put: '',
    },
    'ending-of-this-run': {
        why: 'someone still in the credits pulled a fresh New Game back into the old ending (11/02)',
        suite: 'endpartner', file: 'client/death.js',
        find: '(!msg.run || msg.run === Coop.world.runId)', put: 'true',
    },
    'ending-exact': {
        why: 'the ending hand-off OR\'ed switches: a player partway along ending A got A when the partner walked out (Grok 11/02)',
        suite: 'endings', file: 'client/death.js', env: { FH_ENDINGS: 'mix-a' },
        find: '        setExactly(ENDINGS, e.sw || []);\n', put: '        for (const id of e.sw || []) $gameSwitches.setValue(id, true);\n',
    },
    'teller-of-s': {
        why: 'ending S told every machine its own story: Cahara\'s crown read to D\'arce as Le\'garde raised (11/02)',
        suite: 'endings', file: 'client/death.js', env: { FH_ENDINGS: 's-crown' },
        find: '            ini = tellerOfS();\n', put: '            ini = INITIALS.filter((id) => $gameSwitches.value(id));\n',
    },
    'teller-at-gate': {
        why: 'Grok 11/02: the crown flag stays on, so a later S (the god beaten, Le\'garde raised) was told as Cahara\'s crown',
        suite: 'endings', file: 'client/death.js', env: { FH_ENDINGS: 's-god-after-crown' },
        find: ' || $gameMap.mapId() !== GATE || Coop.world.mine.has', put: ' || Coop.world.mine.has',
    },
    'second-at-fight': {
        why: 'the second player at the Void\'s god of themselves skipped the fight and walked into ending D (Grok 11/02)',
        suite: 'endings', file: 'client/battle.js', env: { FH_ENDINGS: 'two-gods' },
        find: "                this.setWaitMode('coopFight');\n", put: '',
    },
    'run-after-ending': {
        why: 'a New Game while the partner was still in the credits joined the finished run (11/02)',
        suite: 'endpartner', file: 'room.js',
        find: "            if (how === 'new') for (const p of [...this.peers.values()]) if (p !== peer && p.live && p.last && p.last.m === 86) this.leaveWorld(p);\n", put: '',
    },
    'settle-start': {
        why: 'his 10/20: the Cave Mother, just won in Enki\'s fight, fought him again at full health and left him stuck',
        suite: 'refight', file: 'client/events.js',
        find: "        if (hold && hold.k === 'talk' && hold.won) return;\n", put: '',
    },
    'hold-flush': {
        why: 'the word that a beaten boss\'s scene was over could reach a partner before her "dead" switch',
        suite: 'refight', file: 'client/events.js',
        find: '        Coop.world.flush();\n        Coop.send(msg);', put: '        Coop.send(msg);',
    },
    'rules-cut': {
        why: 'playtest 11/14: the Options help of Balance changes and Instanced loot ran past the edge of its box, and "Set by the host" was never seen',
        suite: 'hostrun', file: 'client/pointer.js',
        find: 'coin has loot for each of you.\\nOFF:', put: 'coin has loot for each of you. OFF:',
    },
    'rules-faint': {
        why: 'his playtest 11/14: the friend\'s greyed run option boxes were too faint to read',
        suite: 'lobby', file: 'client/together.js',
        find: 'input.tabIndex = mine ? 0 : -1;', put: 'input.tabIndex = mine ? 0 : -1; input.disabled = !mine;',
    },
    'rules-clickable': {
        why: 'his playtest 11/14: on the friend\'s screen the run options looked like his to change, and a click did nothing',
        suite: 'lobby', file: 'client/coop.css',
        find: '#coop-together label.rule.theirs { pointer-events: none; }', put: '',
    },
    'ready-hidden': {
        why: 'his playtest 11/14: before the host chose the run the friend\'s screen did not clearly say it waited on the host',
        suite: 'lobby', file: 'client/lobby.js',
        find: "                ? 'Waiting for ' + esc(nameOf(L.host)) + ' to choose a run...'", put: "                ? 'Waiting...'",
    },
    'title-click': {
        why: 'his playtest 11/14: Together is worked with the mouse, and the title menu beneath it took no clicks',
        suite: 'lobby', file: 'client/fixes.js',
        find: 'if (event.button === 0 && mouseScene() && onPicture(event)) this._onLeftButtonDown(event);', put: '',
    },
    'title-point': {
        why: 'his playtest 11/14: pointing at a line of the title menu did not move the cursor there',
        suite: 'lobby', file: 'client/fixes.js',
        find: 'if (i >= 0 && i !== w.index() && w.isCursorMovable())', put: 'if (false)',
    },
    'ready-buzz': {
        why: 'his playtest 11/14: Ready with no character was greyed and only buzzed until "Come in as..." had been used',
        suite: 'lobby', file: 'client/lobby.js',
        find: "            } else if (cardAct === 'pick') {\n                claimSlot(charId, null);", put: "            } else if (cardAct === 'pick') {\n                say('ready', { on: true });",
    },
    'ready-after-pick': {
        why: 'Ready opened the character list, and the pick left the friend still not ready (11/22: choosing is the ready)',
        suite: 'lobby', file: 'client/lobby.js',
        find: "            say('claim', { pick: pick, has: 0, ready: !isHost() });\n", put: "            say('pick', { pick: pick });\n",
    },
    'lobby-heard-late': {
        why: 'gate 11/14: on a slow PC the room\'s word on the lobby came before lobby.js, and the friend sat out the lobby',
        suite: 'lobby', file: 'client/lobby.js',
        find: 'if (Coop.lastLobby) heard(Coop.lastLobby);', put: '',
    },
    'ready-old-pick': {
        why: 'Grok 11/14: a pick the room dropped (taken meanwhile) was followed by a Ready that stood as the earlier pick',
        suite: 'lobby', file: 'room.js',
        find: '            if (!this.asPicked(lob, msg)) break;\n            if (lob.away)', put: '            if (lob.away)',
    },
    'join-old-pick': {
        why: 'Grok 11/14: the same for Join, into the run as the earlier pick',
        suite: 'lobby', file: 'room.js',
        find: '            if (!this.asPicked(lob, msg)) break;\n            if (!this.founded)', put: '            if (!this.founded)',
    },
    'rules-stale-host': {
        why: 'Grok 11/14: a friend who hosted their own page and then joined by link showed their own run options, not the run\'s',
        suite: 'app', file: 'client/net.js',
        find: 'Coop.decides = null;', put: '',
    },
    'rules-untold': {
        why: 'playtest 11/14: the host changing Instanced loot mid-run told nobody, and F1 still said an emptied chest stays empty',
        suite: 'loot', file: 'client/state.js',
        find: 'if (say && said.length && World.live && Coop.toast)', put: 'if (false)',
    },
    'witch-fights': {
        why: 'his call 11/14: the black witch woke and fought on one machine only, invisible to the partner, and a room change sent her away on one screen and left her fighting on the other',
        suite: 'hounds', file: 'client/census.json',
        find: '"swFloor":[772,773,774,775,779,3451,3453,3454,3457]', put: '"swFloor":[772,773,774,775,779,3453,3454,3457]',
    },
    'witch-shows': {
        why: 'his call 11/14: the black witch\'s first page (3454) left on one machine after a room change: she stood on one screen only',
        suite: 'hounds', file: 'client/census.json',
        find: '"swFloor":[772,773,774,775,779,3451,3453,3454,3457]', put: '"swFloor":[772,773,774,775,779,3451,3453,3457]',
    },
    'crow-invisible': {
        why: 'live playthrough: CE 104 sets Crow_nextPhase (775) on room change so keeping 775 unsynced left Crow Mauler invisible on blank Page 12 for one player',
        suite: 'crow', file: 'client/census.json',
        find: '"swFloor":[772,773,774,775,779,3451,3453,3454,3457]', put: '"swFloor":[772,773,774,779,3451,3453,3454,3457]',
    },
    'battle-unequip-bag': {
        why: 'live playthrough: Crow Mauler Peck (CE 240) and limb loss unequip a guest\'s accessory/gear via changeEquipById -> tradeItemWithParty, which landed in the battle owner\'s bag instead of the guest\'s',
        suite: 'battle', file: 'client/battle.js',
        find: 'return withBagOf(this, () => _tradeItemWithParty.call(this, newItem, oldItem));',
        put: 'return _tradeItemWithParty.call(this, newItem, oldItem);',
    },
    'yellow-mage-dance': {
        why: 'live playthrough: Yellow Mage parallel overworld Hurting (EV176/172/300, sw 343) kept chopping limbs off a partner on the map while the other player was already fighting the Yellow Mage',
        suite: 'events', file: 'client/events.js',
        find: 'if (page && page.conditions && page.conditions.switch1Valid && page.conditions.switch1Id === YELLOW_DANCE && yellowMageHeld()) return;',
        put: 'if (false) return;',
    },
    'filter-strobe': {
        why: 'live playthrough: Map 101 EV54 forgot the sw 3520 (Filter Effects) gate, fighting CE 309 every frame and strobing the screen at 30 Hz when Filter Effects is off',
        suite: 'uifix', file: 'client/fixes.js',
        find: "if ((cmd === 'CREATEFILTER' || cmd === 'SETFILTER') && window.$gameSwitches && !$gameSwitches.value(3520)) return;",
        put: 'if (false) return;',
    },
    'host-saves-hidden-unsaid': {
        why: 'live playthrough: host returning to title while partner stayed in saw "Run under way: New run" and no saves with no explanation that everyone must return to title to load a save',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: "            else if (L.founded) {\n                const active = inRunNames();\n                const who = active.length ? active.join(', ') : 'Another player';\n                whyEl.textContent = isHost()\n                    ? who + ' is still in the run. To load a save or start over, everyone must return to the title screen \\u2014 or pick a character to rejoin.'\n                    : 'Run is already in progress (' + who + ' still in). Pick an available character to join, or have everyone return to the title to load a save.';\n            }",
        put: "            else if (L.founded) whyEl.textContent = 'Run is already in progress. Pick an available character to join.';",
    },
    'away-click-refused': {
        why: 'live playthrough: clicking a lobby card button while away sent claim before the 100ms tick sent away:false, getting refused with "You were away. Press any key and try again."',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: "    const touched = function () {\n        lastInput = Date.now();\n        if ((toldAway || myRow().away) && L.on && L.rows[Coop.id]) {\n            toldAway = false;\n            say('away', { on: false });\n        }\n    };",
        put: '    const touched = function () { lastInput = Date.now(); };',
    },
    'hexen-anywhere': {
        why: 'owner request: optional Hexen anywhere host run option opens the Hexen table on any map when pressing H',
        suite: 'hostrun', file: 'client/fixes.js',
        find: '        if (Coop.openHexen()) e.preventDefault();',
        put: '        if (false) e.preventDefault();',
    },
    'hexen-menu-entry': {
        why: 'owner request: Hexen anywhere must also be reachable from the pause menu for Steam Deck and controller users',
        suite: 'hostrun', file: 'client/fixes.js',
        find: "        if (!(Coop.rules && Coop.rules.hexen)) return;\n        const at = this._list.findIndex((c) => c.symbol === 'options');",
        put: "        if (true) return;\n        const at = this._list.findIndex((c) => c.symbol === 'options');",
    },
    'taken-husk-variant': {
        why: 'live playthrough: presence.js meetsConditions faked partner INITIAL_* switches on every page, hijacking compound protagonist-variant events (map 143 EV166, map 86 EV4)',
        suite: 'reports', file: 'client/presence.js',
        find: '        const taken = isTakenHidePage(page) ? Coop.takenCharacters() : [];',
        put: '        const taken = Coop.takenCharacters();',
    },
    'brief-hidden-enemy': {
        why: 'live playthrough: battleBrief included hidden second-phase parts in the enemy list',
        suite: 'battle', file: 'client/battle.js',
        find: '                if (e.isHidden()) return null;\n',
        put: '',
    },
    'brief-ko-end': {
        why: 'live playthrough: endsAt missed troop pages that end a fight with troop-wide Knockout (command 333)',
        suite: 'battle', file: 'client/battle.js',
        find: '            if (c.enemyValid && page.list.some((cmd) => (cmd.code === 331 && cmd.parameters[0] === -1 && cmd.parameters[1] === 1 && cmd.parameters[3] >= 999)\n                || (cmd.code === 333 && cmd.parameters[0] === -1 && cmd.parameters[1] === 0 && cmd.parameters[2] === 1))) {',
        put: '            if (c.enemyValid && page.list.some((cmd) => cmd.code === 331 && cmd.parameters[0] === -1 && cmd.parameters[1] === 1 && cmd.parameters[3] >= 999)) {',
    },
    'brief-jam-role': {
        why: 'live playthrough: battleBrief did not flag self-healing jam parts or exposed weakened main targets',
        suite: 'battle', file: 'client/battle.js',
        find: '                const jam = jamRole(i, actor);\n',
        put: "                const jam = '';\n",
    },
    'bot-jam-target': {
        why: 'live playthrough: fallbackPick ignored jam roles and kept hitting full-healing parts instead of the exposed main target',
        suite: 'plain', file: 'tools/bot-page.js',
        find: "        const jamHit = alive.find((e) => e.jam === 'hit');\n        if (jamHit) return { do: 'attack', target: jamHit.i };\n        const open = alive.filter((e) => e.jam !== 'skip');\n",
        put: '        const open = alive;\n',
    },
    'revive-burning': {
        why: 'live playthrough: reviving after a fire-trap death left switches 1811/1812/2086/202/410 on, menu disabled, and burning sprite stuck, instantly killing the player again on arrival',
        suite: 'death', file: 'client/death.js',
        find: '        for (const id of BURN_FLAGS) $gameSwitches.setValue(id, false);',
        put: '        for (const id of []) $gameSwitches.setValue(id, false);',
    },
    'map160-intro-private': {
        why: 'live playthrough: sharing map 160 EV483 self-switch A let the faster player finish the arrival fade-in and skip it on the partner, leaving them permanently black-screened and transparent',
        suite: 'reports', file: 'client/census.json',
        find: ',"184,336,A","160,483,A",',
        put: ',"184,336,A",',
    },
    'wipe-hidden-parts': {
        why: 'live playthrough: a troop-wide 9999 wipe (command 331) skipped hidden parts, so later appear commands (troop 191 p7 -> p10) brought parts into the fight alive after the body died',
        suite: 'reports', file: 'client/fixes.js',
        find: '        if (p[0] === -1 && p[1] === 1 && p[4] && this.operateValue(p[1], p[2], p[3]) <= -9999 && $gameTroop.isAllDead()) {\n',
        put: '        if (false) {\n',
    },
    'bot-out-of-reach': {
        why: 'live playthrough: fallbackPick swung at 0%-hit out-of-reach targets instead of guarding or hitting a reachable part',
        suite: 'plain', file: 'tools/bot-page.js',
        find: "        const reach = open.filter((e) => e.hit !== 0);\n        if (!reach.length && alive.length && alive.every((e) => e.hit === 0)) return { do: 'guard' };\n",
        put: '        const reach = open;\n',
    },
    'ending-no-prompt': {
        why: 'live playthrough: peerInReach and #coop-prompt still fired on map 86 and transparent cutscenes, showing the interact prompt over ending screens',
        suite: 'reports', file: 'client/presence.js',
        find: '        if ($gameMap.mapId() === 86 || $gamePlayer.isTransparent()) return null;\n',
        put: '',
    },
    'entered-presence': {
        why: 'gate rust lobbysoak: entering the world only cleared the local map cache without pushing live presence, leaving peers seeing title until the next animation frame',
        suite: 'reports', file: 'client/presence.js',
        find: "    Coop.on('entered', function () {\n        forgetHere();\n        Coop.reportPresence(true);\n    });",
        put: "    Coop.on('entered', forgetHere);",
    },
    'hexen-mouse': {
        why: 'live playthrough: Hexen Table ignored mouse hover and clicks because TouchInput only enabled mouse on title and load scenes',
        suite: 'hostrun', file: 'client/fixes.js',
        find: '                if (id && $gameVariables.value(166) !== id) {\n',
        put: '                if (false && id && $gameVariables.value(166) !== id) {\n',
    },
    'hexen-ask-mouse': {
        why: 'live playthrough 12/11: the Hexen table\'s question ("Use the Hexen", "Curse equipment", "Leave") ignored the mouse; only the table after it took it',
        suite: 'hostrun', file: 'client/fixes.js',
        find: '    const hexenMouse = () => hexenOpen() || hexenAsks();',
        put: '    const hexenMouse = () => hexenOpen();',
    },
    'four-map-return': {
        why: 'After a battle the death test could leave a loading map before its windows existed.',
        suite: 'four', file: 'test/four.js',
        find: 'T.onMap() && SceneManager.isCurrentSceneStarted() &&\n            !SceneManager.isSceneChanging() && !!SceneManager._scene._mapNameWindow',
        put: 'SceneManager._scene instanceof Scene_Map && !SceneManager.isSceneChanging()',
    },
    'hexen-scene-ready': {
        why: 'The menu test probed a Scene_Map before RPG Maker had constructed its choice window.',
        suite: 'hexen', file: 'test/hexen.js',
        find: 'SceneManager._scene._messageWindow?._choiceWindow?.isOpenAndActive() && new RegExp(pattern)',
        put: 'SceneManager._scene._messageWindow._choiceWindow.isOpenAndActive() && new RegExp(pattern)',
    },
    'hexen-menu-click': {
        why: 'Selecting the command from a script missed that the actual pause menu icon ignored the mouse.',
        suite: 'hexen', file: 'client/fixes.js',
        find: "if (i >= 0 && w.commandSymbol(i) === 'coopHexen')",
        put: 'if (false)',
    },
    'hexen-pause-click': {
        why: 'A fast click on the engraved message disappeared during the pause at the end of the text.',
        suite: 'hexen', file: 'client/fixes.js',
        find: '            if (message && message.pause && !message.isAnySubWindowActive()) message._waitCount = 0;',
        put: '',
    },
    'hexen-delayed-click': {
        why: 'A timed key press can expire before the table polls it, or select a different skill after the mouse moves.',
        suite: 'hexen', file: 'client/fixes.js',
        find: "                hexenClick = { key: node ? 'ok' : 'cancel', node, steps: 90 };",
        put: "                hexenClick = { key: node ? 'ok' : 'cancel', node, steps: 90 }; setTimeout(() => { hexenClick = null; }, 120);",
    },
    'hexen-switch-input': {
        why: 'Closing with B while pointing at a skill left a hand cursor on the map.',
        suite: 'hexen', file: 'client/fixes.js',
        find: '        if (hexenPointer && (!this.isActive() || !hexenReady())) {',
        put: '        if (false) {',
    },
    'hexen-walk': {
        why: 'live playthrough 12/11: with Hexen anywhere open the arrow keys walked him through the prison\'s west door, and the table came along without its events',
        suite: 'hexen', file: 'client/fixes.js',
        find: '        return !hexenOpen() && _hexenCanMove.call(this);',
        put: '        return _hexenCanMove.call(this);',
    },
    'hexen-lost-table': {
        why: 'live playthrough 12/11: a Hexen table carried to a map with no table events held the player, keys and Esc read by nothing',
        suite: 'hexen', file: 'client/fixes.js',
        find: '        if (hexenOpen() && this.isActive() && !$gameMap.isEventRunning() && !tableHere()) closeLostTable();\n',
        put: '',
    },
    'hexen-fight': {
        why: 'a fight with Hexen anywhere open: back on the map the file loaded again without its events, and the next refresh threw',
        suite: 'hexen', file: 'client/fixes.js',
        find: '            for (const id in pocketHexen.clones) object.events[id] = pocketHexen.clones[id];\n',
        put: '',
    },
    'hexen-tint': {
        why: 'live playthrough 12/11: closing Hexen anywhere on a tinted map crashed with "$gameScreen.startTone is not a function" (the engine calls it startTint)',
        suite: 'hostrun', file: 'client/fixes.js',
        find: '            $gameScreen.startTint(cur.tone, 15);',
        put: '            $gameScreen.startTone(cur.tone, 15);',
    },
    'spare-vars-drift': {
        why: 'live playthrough 12/11: every load of a prison map (the menu, a fight) numbered the bear-trap spares on from the last, and a save kept its running pages with the old numbers',
        suite: 'traps', file: 'client/fixes.js',
        find: '        let spare = gameVars;',
        put: '        let spare = $dataSystem.variables.length;',
    },
    'spare-vars-unnamed': {
        why: 'live playthrough 12/11: loading a save in the prisons stopped the game, Olivia_MetaControls reading the name of a spare this load never numbered',
        suite: 'traps', file: 'client/fixes.js',
        find: '        nameVars(id);\n        return _vaValue.call(this, id);',
        put: '        return _vaValue.call(this, id);',
    },
    'unstuck-tint': {
        why: 'the same misnamed call in Ctrl+Shift+U: unstuck on a black-tinted screen crashed instead of lifting the tint',
        suite: 'hostrun', file: 'client/fixes.js',
        find: '$gameScreen.startTint([0, 0, 0, 0], 30);',
        put: '$gameScreen.startTone([0, 0, 0, 0], 30);',
    },
    'witch-other-floor': {
        why: 'Grok 11/14, the known issue in the 0.1.20 and 0.1.21 notes: a wake on one of her floors woke the other floor\'s copy of the black witch for a partner standing there',
        suite: 'hounds', file: 'client/state.js',
        find: 'if (!$gameMap || $gameMap.mapId() !== mapId || !!$gameSwitches._data[id] === !!value) return false;',
        put: 'if (!$gameMap || !!$gameSwitches._data[id] === !!value) return false;',
    },
    'witch-arrival': {
        why: 'the fix weighed 11/14 and not built: her switches kept per floor with no reload on arrival, so a partner walking onto her floor while she was out was hunted by a witch they could not see',
        suite: 'hounds', file: 'client/state.js',
        find: '        if (World.live) showFloor(mapId);\n', put: '',
    },
    'recruit-flag': {
        why: 'Grok hunt 10/31 (#4): a solo save holding a recruit joined a run where her flag was off, and her cage showed her again, a second Girl on another machine',
        suite: 'buckman', file: 'client/state.js',
        find: "                if (kind === 'sw' && holdsRecruit(key)) { mine.push([kind, key, value]); continue; }\n", put: '',
    },
    'recruit-twice': {
        why: 'BUG HUNT 11/13 (tools/hunt/recruit.js): the flag that closes a recruit is set after the Add Actor, so two players on one skeleton\'s body, or the Void\'s recruits, a moment apart both raised it',
        suite: 'rules', file: 'client/state.js',
        find: 'if (add && add.code === 129 && add.parameters[1] === 0 && joinedElsewhere(', put: 'if (false && joinedElsewhere(',
    },
    'recruit-cage': {
        why: 'found 11/17 checking every recruit page: the Girl\'s cage opens (81) half a second before she joins, so a look only after the Add Actor missed the 28 cage pages',
        suite: 'rules', file: 'client/state.js',
        find: '            for (let j = i - 1; j >= 0 && list[j].indent >= d; j--) { const f = closes(list[j], d); if (f) return f; }\n', put: '',
    },
    'parallel-claim': {
        why: 'field 11/11: Enki pulled the Blue Sin without the book after pho\'s cave-in; its parallel page turned 3142 on again, the mine never came down on him, and the page rumbled every two seconds for good',
        suite: 'lift', file: 'client/state.js',
        find: '!World.live || !page || (page.trigger !== 3 && page.trigger !== 4)', put: '!World.live || !page || page.trigger !== 3',
    },
    'pit-gone': {
        why: 'known since 11/14, listed 11/20: a reload or a dropped line during the smash pit guard\'s blow left 2934 on, and he stood still for everyone for the rest of the run',
        suite: 'smashpit', file: 'client/death.js',
        find: '        $gameSwitches.setValue(2934, false);\n    };\n', put: '    };\n',
    },
    'autorun-claim': {
        why: 'advisor 11/20, the same rule for steps that start by themselves: B used the Beacon of the Depths as A\'s write of its next step landed first, and B was left standing in the city, the beacon shut to them',
        suite: 'lift', file: 'client/state.js',
        find: '!World.live || !page || (page.trigger !== 3 && page.trigger !== 4)', put: '!World.live || !page || page.trigger !== 4',
    },
    'chain-running-page': {
        why: 'advisor 11/20: whose step a write is goes by the page the interpreter runs; the event had already turned to the next step (A\'s), so the Beacon left B behind',
        suite: 'lift', file: 'client/state.js',
        find: '        const page = data && data.pages[it._coopPage];\n', put: '        const page = data && $gameMap.event(it._eventId) && $gameMap.event(it._eventId).page();\n',
    },
    'recruit-void': {
        why: 'Grok round 3 (11/17): the Void\'s two-at-once page closes both on 2611, so a partner taking 2 a moment before lost 7 for the run',
        suite: 'rules', file: 'client/state.js',
        find: '                if (own && own !== close) return own;\n', put: '',
    },
    'guest-row': {
        why: 'known since 11/01 (his report: a party mate\'s status "disappears or is inconsistent" in the menu): a mate who was a guest in someone\'s fight did not answer the lineup, so their row kept its copy from before the fight',
        suite: 'party', file: 'client/party.js',
        find: "        if (b && b.role === 'guest') { if (b.owner !== undefined) Coop.sendTo(b.owner, 'pactors?', { for: msg.from }); return; }\n",
        put: "        if (b && b.role === 'guest') return;\n",
    },
    'rename-hold': {
        why: 'his friend 10/20: dropped mid-fight as "Enki", back in the same tab as "Gandalf the Wizz"; nobody matched the new name to the fight, so its enemy stood frozen five minutes',
        suite: 'holds', file: 'client/events.js',
        find: "    Coop.on('was', function (msg) {\n",
        put: "    Coop.on('was', function (msg) {\n        return;\n",
    },
    'rename-told': {
        why: 'the room never said which old player a tab back under a new name was (the 10/20 rename freeze)',
        suite: 'lobbyroom', file: 'room.js',
        find: "            if (gone) { this.goneTabs.delete(token); this.tellWas(peer, gone); }\n",
        put: "            if (gone) this.goneTabs.delete(token);\n",
    },
    'rename-told-late': {
        why: 'a tab back under a new name before its old line was noticed dead was never matched to it',
        suite: 'lobbyroom', file: 'room.js',
        find: "            if (back) this.tellWas(back, peer);\n",
        put: "            if (back) { /* not told */ }\n",
    },
    'rename-duplicate': {
        why: 'Sonnet 11/17: a duplicated tab (Chrome copies the token) still playing was taken for the first one coming back, freeing the enemy of a fight that first tab was still in',
        suite: 'lobbyroom', file: 'room.js',
        find: ' && p.token === peer.token && peer.heard < p.at);', put: ' && p.token === peer.token);',
    },
    'decider-told': {
        why: 'known 11/14: the host person moving (two on the host\'s PC, the first gone) was never said; the second\'s Options never showed the run\'s options',
        suite: 'lobbyroom', file: 'room.js',
        find: "        if (now) this.send(now, { t: 'decides', on: true });\n", put: '',
    },
    'decider-stale': {
        why: 'Sonnet 11/17: the new host person sent their own saved options, which can predate the first one\'s change mid-run, and undid it for everyone',
        suite: 'app', file: 'client/state.js',
        find: '            ConfigManager.coopLoot = Coop.rules.loot;\n', put: '',
    },
    'witch-save': {
        why: 'Grok 11/17, round 1 of the floor switches: a save kept only the floor it stood on, so a run carried on from saves without the bed\'s world copy forgot the witch out on the other floor',
        suite: 'carry', file: 'client/state.js',
        find: ', el: el, fs: Object.keys(World.fs) };', put: ', el: el };',
    },
    'witch-load-overlay': {
        why: 'Grok 11/17, round 2: a load took the floor the save stood on from its switches, which after a door taken with the line down still showed the floor left, so the save lost her or woke the other floor\'s copy',
        suite: 'carry', file: 'client/state.js',
        find: '            for (const k of floors) if (/^\\d+,\\d+$/.test(k)) World.fs[k] = 1;\n',
        put: '            for (const k of floors) if (/^\\d+,\\d+$/.test(k)) World.fs[k] = 1;\n            const here = $gameMap.mapId();\n            if (here) for (const id of floorSw) if ($gameSwitches._data[id]) World.fs[here + \',\' + id] = 1; else delete World.fs[here + \',\' + id];\n',
    },
    'witch-line-back': {
        why: 'found designing the fix 11/17: a game that took a door while its line was down came back in still showing the witch of the floor it had left',
        suite: 'hounds', file: 'client/state.js',
        find: '        if (window.$gameMap && showFloor($gameMap.mapId())) changed = true;\n', put: '',
    },
    'pit-armed': {
        why: 'his call 11/14: the smash pit\'s guard armed himself by each machine\'s own timer and hunted one player while the partner saw him stand still',
        suite: 'smashpit', file: 'client/census.json',
        find: ',2932,2933,2934,', put: ',2932,2934,',
    },
    'pit-strikes': {
        why: 'his call 11/14: the smash pit\'s guard went on walking on the partner\'s screen while he struck the other player',
        suite: 'smashpit', file: 'client/census.json',
        find: ',2933,2934,2939,', put: ',2933,2939,',
    },
    'pit-blows': {
        why: 'the smash pit counted blows across both players (only ever turned on, so taken for world latches): one player\'s blow cost the other theirs',
        suite: 'smashpit', file: 'client/census.json',
        find: ',2933,2934,2939,', put: ',2933,2934,2937,2938,2939,',
    },
    'pit-death': {
        why: 'the third blow is a game over, so the pit never stood its guard down: in co-op the run goes on, and he stood frozen for the partner',
        suite: 'smashpit', file: 'client/death.js',
        find: 'for (const id of [2933, 2934, 2937, 2938]) $gameSwitches.setValue(id, false);', put: '',
    },
    'hounds-out': {
        why: 'report 11/13: the Fortress hounds came out on one machine only (each bark timer is its own), and invisible hounds fought the partner',
        suite: 'hounds', file: 'client/census.json',
        find: ',1780,1781,1783,', put: ',1780,1783,',
    },
    'knight-zone': {
        why: 'the level 5 knight spectre\'s zone switch stayed on the machine whose player stepped in',
        suite: 'hounds', file: 'client/census.json',
        find: ',359,360,361,', put: ',359,361,',
    },
    'knight-roll': {
        why: 'each player threw their own knight_random at the start, so the level 5 knight stood for one of them only',
        suite: 'hounds', file: 'room.js',
        find: "try { ONCE = JSON.parse(fs.readFileSync(path.join(__dirname, 'client', 'census.json'), 'utf8')).once || []; }",
        put: "try { ONCE = JSON.parse(fs.readFileSync(path.join(__dirname, 'client', 'census.json'), 'utf8')).once.filter((id) => id !== 61); }",
    },
    'crossed-writes': {
        why: 'fuzz 11/13: both players set Moonless\'s body down at once, and each screen ended with it at the other one\'s feet (a partner\'s write was applied over one of ours still on the way)',
        suite: 'crossed', file: 'client/state.js',
        find: '            if (inFlight.has(kind + key)) continue;\n', put: '',
    },
    'crossed-offline': {
        why: 'a write whose answer was lost with a broken line stayed counted on the way, so the partner\'s writes to that key were skipped for good',
        suite: 'crossed', file: 'client/state.js',
        find: '        inFlight.clear();\n', put: '',
    },
    'gnome-dead': {
        why: 'a cave gnome one player killed was alive for the other (its dead switch was kept on one machine)',
        suite: 'refight', file: 'client/census.json',
        find: ',302,303,304,305,306,307,', put: ',302,303,307,',
    },
    'beaten-scene': {
        why: 'a scene under way when its enemy was beaten in another fight started that fight again',
        suite: 'refight', file: 'client/battle.js',
        find: 'if (beaten && this._coopSince && this._coopSince <= beaten) {', put: 'if (false) {',
    },
    'meter-line': {
        why: 'his 10/21 "high ping": nothing measured the line to the host or kept either player\'s numbers',
        suite: 'meterline', file: 'room.js',
        find: "this.send(peer, { t: 'rtt', at: msg.at });", put: '',
    },
    'meter-relay': {
        why: 'the room kept players\' meters to its log and stopped passing them on: tools/stats.js heard nobody',
        suite: 'meterline', file: 'room.js',
        find: "            this.broadcast(msg, peer.id); // and passed on as before: tools/stats.js listens for it\n", put: '',
    },
    'host-notes': {
        why: 'players\' notes stayed in their own games: a session could not be read back from the host\'s PC (10/21)',
        suite: 'meterline', file: 'room.js',
        find: "                console.log(who + line.slice(0, 300).replace(/[\\r\\n]+/g, ' '));\n", put: '',
    },
    'log-rotate': {
        why: 'each start wrote over the last session\'s log, so his 10/20 session before the last one was gone',
        suite: 'meterline', file: 'server.js',
        find: "        try { fs.renameSync(n ? older(n) : LOG_FILE, older(n + 1)); } catch (e) { /* not there yet */ }\n", put: '',
    },
    'layout-once': {
        why: 'his 10/21: the Blood pit lizardman missing; any layout dice but three could be thrown again mid-run, changing a floor under everyone',
        suite: 'slips', file: 'room.js',
        find: "try { ONCE = JSON.parse(fs.readFileSync(path.join(__dirname, 'client', 'census.json'), 'utf8')).once || []; }", put: 'try { ONCE = [24, 25, 29]; }',
    },
    'player-route': {
        why: 'his friend 10/20: the lift\'s arrival walked the partner and left the cage hanging a tile up, unusable',
        suite: 'lift', file: 'client/state.js',
        find: 'if (c.code === 205 && c.parameters[0] === -1) { yes = true; break; }', put: '',
    },
    'walk-buffer': {
        why: 'his 10/21: a partner walking over a shaky line stopped between tiles whenever a step came late',
        suite: 'walk', file: 'client/presence.js',
        find: 'const WALK_DELAY = 200; // ms', put: 'const WALK_DELAY = 0; // ms',
    },
    'walk-tail': {
        why: 'An ordered but late step could stop a partner mid-walk even when random jitter passed.',
        suite: 'walk', file: 'client/presence.js',
        find: '            if (left < WALK_TAIL * d) return Math.max(d * 0.375, left / WALK_TAIL);',
        put: '',
    },
    'walk-restart': {
        why: 'After a short gap we added the entire starting delay to the next step.',
        suite: 'walk', file: 'client/presence.js',
        find: '            } else if (!q.length && this._stopCount >= WALK_TAIL) this._walking = false;',
        put: '            } else if (!q.length) this._walking = false;',
    },
    'snake-slip': {
        why: 'his 10/20: the Salmonsnake on map 184 moved him to map 11, away from his partner, into a fight they could not join',
        suite: 'slips', file: 'client/fixes.js',
        find: "const SNAKE_SLIP = { '39:263': 11, '184:263': 11 };", put: 'const SNAKE_SLIP = {};',
    },
    'paste-box': {
        why: 'the Together link box took no clicks (0.1.0 to 0.1.3)',
        suite: 'paste', file: 'client/fixes.js',
        find: "strip.textContent = '#ErrorPrinter { pointer-events: none; } #ErrorPrinter * { pointer-events: auto; }';", put: "strip.textContent = '';",
    },
    'just-guard': {
        why: 'a guest\'s Just Guard never counted, and the charge killed him',
        suite: 'ai', file: 'client/battle.js',
        find: 'if (asksProtagonistGuard(this) && playersGuarding()) {', put: 'if (asksProtagonistGuard(this) && false) {',
    },
    'missed-menu-tap': {
        why: 'A Confirm between two input polls left the battle driver waiting for a handoff at the target list.',
        suite: 'battle', file: 'test/common.js',
        find: 'if (await page.evaluate(() => Input.date) !== last) return;',
        put: 'return;',
    },
    'circle-spend-lost': {
        why: 'The caller spent the circle but the revived player never received the change.',
        suite: 'death', file: 'client/state.js', rests: ['client/death.js'],
        find: 'for (const [kind, key, value] of msg.w) {',
        put: "for (const [kind, key, value] of msg.w) { if (kind === 'sw' && Number(key) === 409 && value) continue;",
    },
    'circle-wanderer': {
        why: 'A roaming touch event started a fight while the caller waited at the circle.',
        suite: 'death', file: 'test/death.js',
        find: 'for (const e of $gameMap.events()) if (e.page() && (e._trigger === 1 || e._trigger === 2)) e.erase();',
        put: '',
    },
    'circle-wrong-label': {
        why: 'Choosing a ritual by index alone could spend the stones on an option with the wrong label.',
        suite: 'death', file: 'client/death.js', rests: ['test/common.js'],
        find: "['Call ' + name + ' back', 'Coop.circleAnswer(0)']",
        put: "['Step away', 'Coop.circleAnswer(0)']",
    },
    'blind-battle-confirm': {
        why: 'An empty Item list accepts no choice. Blindly repeating Confirm stranded the test on the same actor.',
        suite: 'humans', file: 'test/humans.js', rests: ['test/common.js'],
        find: "return tapLocal(owner, 'Escape', true);",
        put: "return tapLocal(owner, 'KeyZ', true);",
    },
    'held-battle-cancel': {
        why: 'The host held Escape past repeat after a drop and backed out of both the Item list and the actor commands.',
        suite: 'humans', file: 'test/common.js',
        find: "if (++polls === 4) send('keyup');",
        put: "if (++polls === (late ? Input.keyRepeatWait + 1 : 4)) send('keyup');",
    },
    'hidden-loop': {
        why: 'a minimised or covered window froze fights for everyone',
        suite: 'humans', file: 'client/fixes.js',
        find: 'if (document.hidden && othersHere()) nextBeat(go); else requestAnimationFrame(go);', put: 'requestAnimationFrame(go);',
    },
    'menu-trade': {
        why: 'nothing could be handed to a player standing in their own menu',
        suite: 'trade', file: 'client/trade.js',
        find: "const REACHABLE = ['map', 'event', 'menu'];", put: "const REACHABLE = ['map', 'event'];",
    },
    'version-gate': {
        why: 'another release of the game or the mod would share a world it cannot',
        suite: 'server', file: 'server.js',
        find: 'if (theirs.build !== BUILD.build || theirs.mod !== BUILD.mod) {', put: 'if (false) {',
    },
    'dns-wait': {
        why: 'links were handed out before Cloudflare published them',
        suite: 'publish', file: 'tools/tunnel.js',
        find: 'zoneServers().then(viaZone).catch(() => viaHttps());', put: 'done();',
    },
    'pending-invite': {
        why: 'the host was told they were online before the invite was usable',
        suite: 'publish', file: 'client/together.js',
        find: 'else if (online && !s.ready) status =', put: 'else if (false) status =',
    },
    'dns-timeout': {
        why: 'after 90 seconds an edge connection made an unpublished invite look ready',
        suite: 'publish', file: 'tools/tunnel.js',
        find: "if (dnsAnswer === 'no') return false;", put: "if (dnsAnswer === 'no') return slow() && this.registered;",
    },
    'dns-alias': {
        why: 'an alias without an address was enough to publish an unusable invite',
        suite: 'publish', file: 'tools/tunnel.js', rests: ['native/src/tunnel.rs'],
        find: 'r.resolve4(name).then', put: 'r.resolveAny(name).then',
    },
    'dns-authoritative': {
        why: 'links were held up to 90 s: asked too early, the public resolver remembered "no such name" for a minute',
        suite: 'publish', file: 'tools/tunnel.js',
        find: 'zoneServers().then(viaZone).catch(() => viaHttps());', put: 'viaHttps();',
    },
    'quiet-line': {
        why: 'a joiner\'s line that died without closing went unnoticed: his game played on alone for minutes',
        suite: 'quietline', file: 'server.js',
        find: 'if (Date.now() - heard > DEAD_AFTER) {', put: 'if (false) {',
    },
    'quiet-handshake': {
        why: 'a try to reach the host whose handshake a dead line swallowed waited forever, so the joiner never got back',
        suite: 'quietline', file: 'server.js',
        find: ", handshakeTimeout: 10000 }, JOIN.kind === 'code'", put: ", handshakeTimeout: 0 }, JOIN.kind === 'code'",
    },
    'own-ghost': {
        why: 'a joiner back before the host noticed its old line was dead took its own old self for another player and stayed out of the world',
        suite: 'quietline', file: 'client/state.js',
        find: 'if (Coop.name && String(peer.name).toLowerCase() === Coop.name.toLowerCase()) continue;', put: '',
    },
    'chat-resend': {
        why: 'a chat line said while the line was down, or into a line that had died, was lost',
        suite: 'chat', file: 'client/chat.js',
        find: "for (const l of unsent) Coop.send({ t: 'chat', text: l.text, id: l.id });", put: '',
    },
    'chat-once': {
        why: 'a chat line said again after a reconnect showed twice when it had arrived the first time',
        suite: 'chat', file: 'room.js',
        find: 'if (!id || !this.chatSeen.has(id)) this.broadcast(msg, peer.id);', put: 'this.broadcast(msg, peer.id);',
    },
    'service-address': {
        why: 'Cloudflare\'s own service, named in cloudflared\'s errors, became the link and the panel waited for nothing',
        suite: 'publish', file: 'tools/tunnel.js',
        find: '(?!api\\.)', put: '',
    },
    'drop-notice': {
        why: 'a host whose tunnel dropped was not told, and friends were left with a dead link',
        suite: 'publish', file: 'client/together.js',
        find: 'if (dropSeen !== null && s.droppedAt && s.mode === \'local\') {', put: 'if (false) {',
    },
    'hunger-rate': {
        why: 'hunger drained at the solo rate in co-op, where nobody can pause',
        suite: 'hunger', file: 'client/rules.js',
        find: 'if (this._waitCount > 0 && isHungerDrain(this._list) && Coop.playingTogether()) {', put: 'if (false) {',
    },
    'restart-host': {
        why: 'Stop hosting then Host online at once: the old cloudflared\'s exit took the new tunnel\'s place, and no link came',
        suite: 'publish', file: 'tools/tunnel.js',
        find: "if (this.proc !== proc) { reject(new Error('stopped')); return; }", put: '',
    },
    'name-trim': {
        why: 'the box added the letter under its cursor on Enter, "O LORD " was not the prayer, and a Steam Deck player got no Black orb',
        suite: 'scroll', file: 'client/fixes.js',
        find: 'return this._name.trim();', put: 'return this._name;',
    },
    'typed-key': {
        why: 'the space bar typed a space and also pressed the name box\'s OK: it finished the box when its cursor was on OK',
        suite: 'scroll', file: 'client/fixes.js',
        find: "for (const b of ['ok', 'cancel']) if (Input.isTriggered(b)) held[b] = true;", put: '',
    },
    'typing-enter': {
        why: 'Enter after a typed word put the letter under the name box\'s grid cursor in: "o lord" became "o lordA"',
        suite: 'scroll', file: 'client/fixes.js',
        find: 'if (this._coopTyping && this.character()) SoundManager.playBuzzer();', put: 'if (false) SoundManager.playBuzzer();',
    },
    'verse-case': {
        why: 'the scroll\'s verses were compared capitals and all: "o lord teach black orb" taught nothing',
        suite: 'scroll', file: 'client/fixes.js',
        find: 'actor.name().toUpperCase() === String(p[3]).toUpperCase();', put: 'actor.name() === String(p[3]);',
    },
    'slow-host': {
        why: 'a host who took over 25 s on their own move left the AI partner never asked for its turn',
        suite: 'plain', file: 'client/battle.js',
        find: '            if (newTurn) b.ctlAt = Date.now();\n            const who = controller(b);\n',
        put: '            const who = controller(b);\n            if (newTurn) b.ctlAt = Date.now();\n',
    },
    'chat-trim': {
        why: 'a chat line from a sender that is not Coop.say kept the spaces at its ends',
        suite: 'scroll', file: 'client/chat.js',
        find: "const text = String(msg.text || '').trim().slice(0, 200);", put: "const text = String(msg.text || '').slice(0, 200);",
    },
    'load-fade': {
        why: 'his 11/03: Continue from a fresh page into a run under way read the title\'s map for a shelf\'s home, the join threw, Enki stood "at the title"',
        suite: 'loadfade', file: 'client/state.js',
        find: 'return !!(window.$gameMap && window.$dataMap && $dataMap.events && dataMapId === $gameMap.mapId());',
        put: 'return !!(window.$gameMap && window.$dataMap && $dataMap.events);',
    },
    'title-ghost': {
        why: 'his 11/03: a join that broke kept Enki in the run for good, and pho could not load his own save',
        suite: 'ghost', file: 'room.js',
        find: "if (peer.live && msg.st === 'title') {", put: 'if (false) {',
    },
    'named-only': {
        why: 'his 11/03 ("only answer when named"): with Enki at the title the partner counted one person and answered every line',
        suite: 'plain', file: 'tools/bot-page.js',
        find: 'if (humans().filter((p) => p.st).length >= 2)', put: "if (humans().filter((p) => p.st && p.st !== 'title').length >= 2)",
    },
    'plays-pick': {
        why: 'his 11/03: pick who the partner plays',
        suite: 'setup', file: 'partners.js',
        find: 'const free = CAST.find((c) => c[0] === want && !used.has(c[1])) || CAST.find((c) => !used.has(c[1]));',
        put: 'const free = CAST.find((c) => !used.has(c[1]));',
    },
    'plays-home': {
        why: 'his 11/03 pick: a body sent home of another character came back instead of the one picked',
        suite: 'plays', file: 'partners.js',
        find: '(want && this.cast.get(home) && this.cast.get(home) !== want) || ', put: '',
    },
    'plays-name': {
        why: 'Grok 11/03: under a configured name, another pick took the parked body\'s name, read its park and spent it',
        suite: 'plays', file: 'partners.js',
        find: '            taken = new Set([...taken, home.toLowerCase()]);\n', put: '',
    },
    'ask-owner': {
        why: 'Grok 11/03: its question opened the reply window for whoever spoke to it last, not the one it asked',
        suite: 'plain', file: 'tools/bot-page.js',
        find: 'if (to && /\\?/.test(text)) BOT.askedYou = { id: to, until: Date.now() + 15000 };',
        put: 'if (/\\?/.test(text)) BOT.askedYou = { id: 0, until: Date.now() + 15000 };',
    },
    'way-choice': {
        why: 'field 11/06: a Cahara partner on a circle trip kept pressing the Blood pit\'s hole; its Jump down was left to the model, which looked instead',
        suite: 'pit', file: 'tools/bot-page.js', env: { FH_PIT: 'A' },
        find: 'const way = wayChoice();', put: 'const way = -1;',
    },
    'shut-corridor': {
        why: '11/06: the Caverns landing leads to a Mines corner where Nosramus blocks the circle; the plan by maps sent the partner down the hole anyway (since 11/08 anyone standing who does not step aside; without the wall A plans through the Caverns and finds no path)',
        suite: 'pit', file: 'tools/bot-page.js', env: { FH_PIT: 'A' },
        find: 'if (stands(page) && !door && !(sets && stepsAside(ev, page, sets, on))) wall[y * w + x] = 1;', put: 'if (false) wall[y * w + x] = 1;',
    },
    'clear-way': {
        why: 'his call 11/08 ("what would players want"): Nosramus in the Mines corridor left the partner no way to the circle; a player waits for him to walk away',
        suite: 'pit', file: 'tools/bot-page.js', env: { FH_PIT: 'B' },
        find: 'await Nav.plan(isGoal, { clear: e.kind === \'circle\' });', put: 'await Nav.plan(isGoal, { clear: false });',
    },
    'clear-choice': {
        why: '11/08: walking up to Nosramus, the question that sends him off is the trip\'s to answer ("Wait", never "Show yourself"), not the model\'s',
        suite: 'pit', file: 'tools/bot-page.js', env: { FH_PIT: 'B' },
        find: 'const clear = clearChoice();', put: 'const clear = -1;',
    },
    'locked-door-walk': {
        why: 'his call 11/06: the long way to Level 1\'s circle stopped at the Level 2 basement\'s locked door, a wall to the partner\'s walking',
        suite: 'pitc', file: 'tools/bot-page.js', rests: ['test/pit.js'],
        find: '|| (force ? Nav.search(goalX, goalY, eventId, adjacentOk, false, true) : null);', put: ';',
    },
    'locked-door-answer': {
        why: '11/06: at a locked door on a circle trip the question went to the model (which can say Leave)',
        suite: 'pitc', file: 'tools/bot-page.js', rests: ['test/pit.js'],
        find: 'const door = doorChoice();', put: 'const door = null;',
    },
    'fight-through': {
        why: 'his call 11/06 "fight thru": a monster left standing in a corridor ended a circle trip for minutes',
        suite: 'pitc', file: 'tools/bot-page.js', rests: ['test/pit.js'],
        find: '!(force && (lockedDoor(ev) || foe(ev)))', put: '!(force && lockedDoor(ev))',
    },
    'sight-mid-transfer': {
        why: '11/06: the partner\'s remark timer read its surroundings while a transfer had the next map\'s data in: an event id that map has not got, a crash that halted its game',
        suite: 'pitc', file: 'tools/bot-page.js', rests: ['test/pit.js'],
        find: "    function sightList() {\n        if (!window.$gameMap || !window.$dataMap || !(SceneManager._scene instanceof Scene_Map) || $gamePlayer.isTransferring()) return [];",
        put: "    function sightList() {\n        if (!window.$gameMap || !window.$dataMap || !(SceneManager._scene instanceof Scene_Map)) return [];",
    },
    // The lobby's rules at the room (spec/Lobby.tla): one twin per guard a night depends on.
    'lob-rename-line': {
        why: 'Grok g14: a name changed while called in left the old name loading for ever (the partner never came in) and freed their character',
        suite: 'lobbyroom', file: 'room.js',
        find: 'if (this.lobby.line.delete(was)) this.lobby.line.add(name.toLowerCase());', put: '',
    },
    'lob-hold-call': {
        why: 'Grok g14: a line that dropped during the opening lost the call; a third person could take the character and the first was refused at the door',
        suite: 'lobbyroom', file: 'room.js',
        find: 'if (!here && !cancel && this.lobby.line.has(who)) {', put: 'if (false) {',
    },
    'lob-hold-door': {
        why: 'Grok g14: a held character is held at the door too, against a game that never asked the lobby',
        suite: 'lobbyroom', file: 'room.js',
        find: "                || (!called && [...this.lobby.held.values()].find((hold) => ini.indexOf(hold.char) >= 0));\n", put: ';\n',
    },
    'lob-hold-ends': {
        why: 'a call held for someone who never comes back would keep the partner out for ever',
        suite: 'lobbyroom', file: 'room.js',
        find: 'const timer = setTimeout(() => { this.holdEnds(who); this.lobbyTell(); }, LINE_HOLD);', put: 'const timer = setTimeout(() => {}, LINE_HOLD);',
    },
    'lob-rename-entered': {
        why: 'Grok g14: a name changed after leaving a run let that person\'s old save back into it (their body from the past)',
        suite: 'lobbyroom', file: 'room.js',
        find: 'if (this.entered.has(was)) this.entered.add(name.toLowerCase());', put: '',
    },
    'lob-all-ready': {
        why: 'his rule 11/08: Start only when every person here is ready',
        suite: 'lobbyroom', file: 'room.js',
        find: '            if (waiting.length) { no(', put: '            if (false) { no(',
    },
    'lob-away': {
        why: 'his rule 11/08: someone idle at the title is away and does not hold Start up',
        suite: 'lobbyroom', file: 'room.js',
        find: 'this.atTitle(p) && !(p.lob && p.lob.away) && !(p.lob && p.lob.ready)', put: 'this.atTitle(p) && !(p.lob && p.lob.ready)',
    },
    'lob-host-founds': {
        why: 'called by the host\'s Start, a joiner done loading first went on alone after two minutes and founded the run',
        suite: 'lobbyroom', file: 'room.js',
        find: 'if (now - peer.hostWaitSince < HOST_WAIT || this.inLine(host)) {', put: 'if (now - peer.hostWaitSince < HOST_WAIT) {',
    },
    'lob-one-each': {
        why: 'two saves of one character both ready: the second is refused only after loading',
        suite: 'lobbyroom', file: 'room.js',
        find: 'if (others.some((p) => (p === host || (p.lob && p.lob.ready)) && this.lobbyChar(p) === mine)) { no(taken(mine)); break; }', put: '',
    },
    'lob-pick-taken': {
        why: 'a character someone here has picked, or someone in the run plays, could be picked again',
        suite: 'lobbyroom', file: 'room.js',
        find: '            if (want && (others.some((p) => this.lobbyChar(p) === want) || this.lobbyBusy().has(want))) { no(taken(want)); break; }\n', put: '',
    },
    'lob-ready-holds': {
        why: 'ready says what that person will load: no other pick while ready',
        suite: 'lobbyroom', file: 'room.js',
        find: '            if (lob.ready) { no(', put: '            if (false) { no(',
    },
    'lob-save-turns': {
        why: 'a ready person whose save turned out to be another character stayed ready for the first',
        suite: 'lobbyroom', file: 'room.js',
        find: '            if (!lob.pick) lob.ready = false;\n', put: '',
    },
    'lob-run-resets': {
        why: 'another run chosen: ready and picks given for the last one carried into it',
        suite: 'lobbyroom', file: 'room.js',
        find: '            this.lobbyReset();\n            const run = msg.run || {};\n', put: '            const run = msg.run || {};\n',
    },
    'lob-host-drop': {
        why: '11/08 design hole: the host\'s game dropped during the start and the start went on without them',
        suite: 'lobbyroom', file: 'room.js',
        find: 'if (cancel) this.lobbyReset();', put: '',
    },
    'lob-called-off': {
        why: 'a game called by a start that was then called off founded a run on its way back to the title',
        suite: 'lobbyroom', file: 'room.js',
        find: 'if (peer.calledOff && !this.founded) {', put: 'if (false) {',
    },
    'lob-run-lost': {
        why: '11/11 (spec): the run ended under someone called in by Join, and their game founded a run of its own',
        suite: 'lobbyroom', file: 'room.js',
        find: '        for (const p of this.peers.values()) if (p.named && this.inLine(p)) p.calledOff = true;\n', put: '',
    },
    'lob-line-title': {
        why: 'called in and never started: everyone (or the partner) waited on them for ever',
        suite: 'lobbyroom', file: 'room.js',
        find: 'else if (Date.now() - peer.lineSince > LINE_TITLE) {', put: 'else if (false) {',
    },
    'lob-bot-waits': {
        why: 'an AI partner came in before the people called, and could take the character one of them had picked',
        suite: 'lobbyroom', file: 'room.js',
        find: 'if (this.isBot(peer) && this.lobby.line.size) {', put: 'if (false) {',
    },
    'lob-bot-founds': {
        why: '11/11 (spec): a partner still loading when the only person in dropped founded a run of its own, and that person\'s game was refused its own run',
        suite: 'lobbyroom', file: 'room.js',
        find: 'if (this.isBot(peer) && !this.founded && !msg.lead) {', put: 'if (false) {',
    },
    'lob-uncalled': {
        why: '11/11 (spec): an uncalled game arrived as a called person\'s character, and the called one was refused at the door',
        suite: 'lobbyroom', file: 'room.js',
        find: ': !called && this.inLine(p) && ini.indexOf(this.lobbyChar(p)) >= 0))', put: ': false))',
    },
    'lob-other-night': {
        why: '11/11 (spec): a run founded by someone uncalled left the others ready and picked for the night that never started',
        suite: 'lobbyroom', file: 'room.js',
        find: '            if (founded && !called) this.lobbyReset();\n            else if (founded) this.lobby.run = null;\n', put: '            if (founded) this.lobby.run = null;\n',
    },
    // ...and on the page (client/lobby.js), through the real title.
    'lob-game-up': {
        why: '11/10, the first browser run: presence said "title" through the opening, so the start was called off after 15 s',
        suite: 'lobby', file: 'client/presence.js',
        find: 'const up = scene && !(scene instanceof Scene_Title || scene instanceof Scene_Boot || scene instanceof Scene_Load || scene instanceof Scene_Options) ? 1 : 0;', put: 'const up = 0;',
    },
    'lob-picker': {
        why: 'his rule 11/08: the game\'s own select screen plays, held to the character picked in the lobby',
        suite: 'lobby', file: 'client/lobby.js',
        find: '            if (picking()) {\n', put: '            if (false) {\n',
    },
    'lob-bounce': {
        why: 'the host\'s game dropped during the start: the friend\'s game played on into a run that would never be',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: "{ World._bounce = true; if (Coop.toast) Coop.toast('The start was called off. Back to the title.', 6000); }", put: '{ }',
    },
    'locked-door-order': {
        why: '11/06: force first (free, the door never strikes back); a key is spent only once forcing failed',
        suite: 'pitc', file: 'tools/bot-page.js', rests: ['test/pit.js'],
        find: "const o = pick('open') || (d.forced ? pick('item') || pick('force') : pick('force') || pick('item'));", put: "const o = pick('open') || pick('item') || pick('force');",
    },
    // 11/27: Chrome/Edge 158's GPU process dies now and then; the page reloads and carries on by itself
    'gpu-reload': {
        why: '11/27: a lost WebGL context stopped the game ("Reload this page"); drawing on in place stays black',
        suite: 'gpulost', file: 'client/fixes.js',
        find: '                if (!n || (Coop._parkAck || 0) >= n || Date.now() - begin > 3000) location.reload();\n',
        put: '                if (false) location.reload();\n',
    },
    'gpu-park-first': {
        why: '11/27: the reload came back at the last 30 s park, not where the player stood',
        suite: 'gpulost', file: 'client/fixes.js',
        find: "            const n = window.Coop && Coop.parkNow ? (Coop.parkNow() || Coop.parkNow('leaving')) : 0;",
        put: '            const n = 0;',
    },
    'gpu-third-stops': {
        why: '11/27: a GPU dying again and again would reload the game for ever',
        suite: 'gpulost', file: 'client/fixes.js',
        find: '            if (times.length >= 2) {\n', put: '            if (false) {\n',
    },
    'gpu-no-webgl-said': {
        why: '11/27: a browser that blocked WebGL after the crash brought the game back as people on a black map',
        suite: 'gpulost', file: 'client/fixes.js',
        find: '            if (losses().length) {\n', put: '            if (false) {\n',
    },
    'gpu-carry-on': {
        why: '11/27: after the reload the player sat at the title until they found R',
        suite: 'gpulost', file: 'client/recover.js',
        find: '        if (gpuBack && offer && onTitle && !SceneManager.isSceneChanging()) {\n', put: '        if (false) {\n',
    },
    'carry-parks-again': {
        why: '11/27: carrying on used the park up and the next came 30 s later; a fight lost in between kept nothing',
        suite: 'gpulost', file: 'client/recover.js',
        find: '        lastSent = 0;\n', put: '        lastSent = Date.now();\n',
    },
    // v2 architecture & unified stream twins
    'claim-taken': {
        why: 'v2: atomic claim in #coop-lobby must reject characters already taken by another player',
        suite: 'v2-e2e', file: 'room.js',
        find: '            if (others.some((p) => (p === host || (p.lob && p.lob.ready)) && this.lobbyChar(p) === want) || this.lobbyBusy().has(want)) {',
        put: '            if (false) {',
    },
    'relay-report-code': {
        why: 'a guest shared live and refused room codes when copying a bug report',
        suite: 'v2-e2e', file: 'server.js',
        find: "return j.kind === 'code' ? 'relay room' : j.origin;",
        put: "return j.kind === 'code' ? j.code : j.origin;",
    },
    'relay-code-parse': {
        why: 'v2: 6-character room codes must route through the configured relay server',
        suite: 'v2-e2e', file: 'tools/relay-client.js',
        find: "    if (code && !raw.includes('://') && !raw.includes('.')) {",
        put: '    if (false) {',
    },
    'appstate-offer-push': {
        why: 'v2: an offered join link/code must push immediately over WebSocket appstate',
        suite: 'uifix', file: 'server.js',
        find: "        try { offer = parseJoin(body.link).link; offerAt = Date.now(); } catch (e) { reply(200, { error: 'not a link' }); return; }\n        broadcastAppState();",
        put: "        try { offer = parseJoin(body.link).link; offerAt = Date.now(); } catch (e) { reply(200, { error: 'not a link' }); return; }",
    },
    'stream-cancel-key': {
        why: 'v2 stream.js: battle guest cancel (KeyX) must send escape and not pollute state with menu: 1',
        suite: 'softlocks', file: 'client/stream.js',
        find: '        for (const name in Input._currentState) if (Input._currentState[name]) state[name] = 1;',
        put: "        for (const name in Input._currentState) if (Input._currentState[name]) state[name] = 1;\n        if (state.escape) state.menu = 1;",
    },
    'stream-ages': {
        why: 'v2 stream.js: WebCodecs VP9 decoder must stamp wall-clock ages so slowlink measures frame freshness',
        suite: 'slowlink', file: 'client/stream.js',
        find: '                    if (Viewer.ages) Viewer.ages.push(Date.now() - frame.timestamp / 1000);',
        put: '',
    },
    'stream-deaf-pace': {
        why: 'v2 stream.js: one stalled watcher must not halve VP9 bitrate for active watchers',
        suite: 'deafwatch', file: 'client/stream.js',
        find: '            if (Clip.enc && Clip.want.has(id) && !Array.from(Clip.want).some(heard)) clipRate(Clip.rate * 0.65, now);',
        put: '            if (Clip.enc && Clip.want.has(id)) clipRate(Clip.rate * 0.65, now);',
    },
    'midfight-lastframe': {
        why: 'v2 stream.js: Viewer.show initializes lastFrameAt so joining mid-fight does not immediately warn No picture',
        suite: 'midfight', file: 'client/stream.js',
        find: '        Viewer.frames = 0;\n        Viewer.lastFrameAt = Date.now();\n        Viewer.clip = false;',
        put: '        Viewer.frames = 0;\n        Viewer.lastFrameAt = 0;\n        Viewer.clip = false;',
    },
    'stream-av1-444': {
        why: 'streamopt: 0.2.5 battle streaming must negotiate AV1 4:4:4 quantizer mode with compatible viewers',
        suite: 'streamopt', file: 'client/stream.js',
        find: '        if (encAv1Q && ids.length && ids.every((id) => Clip.caps.get(id) && Clip.caps.get(id).has(CLIP_AV1))) {',
        put: '        if (false && encAv1Q && ids.length && ids.every((id) => Clip.caps.get(id) && Clip.caps.get(id).has(CLIP_AV1))) {',
    },
    'stream-input-latch': {
        why: 'streamopt: rapid battle input transitions must queue edges rather than overwriting unpolled taps',
        suite: 'streamopt', file: 'client/battle.js',
        find: '                if (!g.edges) g.edges = [];\n                if (g.edges.length >= 8) g.edges.shift();\n                g.edges.push(next);',
        put: '',
    },
    'stream-mcast': {
        why: 'streamopt: host room must fan out kind=3 multicast frames across multiple watchers',
        suite: 'streamopt', file: 'room.js', rests: ['native/src/room.rs'],
        find: '        if (raw[0] === 3) {',
        put: '        if (false && raw[0] === 3) {',
    },
    'stream-qp-fallback': {
        why: 'streamopt: quantizer encode failure must fall back to VP9 VBR rather than disabling video',
        suite: 'streamopt', file: 'client/stream.js',
        find: '        if (wasQ && encVp9Vbr) {',
        put: '        if (false && wasQ && encVp9Vbr) {',
    },
    'stream-dec-fallback': {
        why: 'streamopt: AV1 decode failure must fall back to VP9 cleanly via vcan',
        suite: 'streamopt', file: 'client/stream.js',
        find: '        if (wasAv1 && canDecodeVp9) {',
        put: '        if (false && wasAv1 && canDecodeVp9) {',
    },
    'stream-ack-coalesce': {
        why: 'streamopt: receiver must coalesce delta fseen ACKs instead of replying 1:1 per frame',
        suite: 'streamopt', file: 'client/stream.js',
        find: '        if (key || Dec.waiting || Dec.codec !== codec || Dec.ackCount >= 3 || now - Dec.ackAt >= 50) {',
        put: '        if (true || key || Dec.waiting || Dec.codec !== codec || Dec.ackCount >= 3 || now - Dec.ackAt >= 50) {',
    },
    'walk-hound-refresh': {
        why: 'An event page reset the walk fixture and a hound took the next tile during a remote step.',
        suite: 'hounds', file: 'test/common.js', rests: ['test/farfriend.js'],
        find: '        e.updateSelfMovement = function () {};',
        put: '        e._moveType = 0;',
    },
    'stream-held-escape': {
        why: 'A stalled driver held Escape past repeat and backed out to the party menu before testing guest taps.',
        suite: 'streamopt', file: 'test/common.js', rests: ['test/farfriend.js'],
        find: "if (++polls === 4) send('keyup');",
        put: "if (++polls === (late ? Input.keyRepeatWait + 1 : 4)) send('keyup');",
    },
    'stream-out-of-turn-clear': {
        why: 'streamopt: out-of-turn guest input edges must be cleared on owner turn so taps do not leak',
        suite: 'streamopt', file: 'client/battle.js',
        find: '            for (const g of b.guests.values()) if (g.edges) g.edges.length = 0;',
        put: '            for (const g of b.guests.values()) if (false && g.edges) g.edges.length = 0;',
    },
    'stream-sync-keydown': {
        why: 'streamopt: guest keydown must flush bin immediately without waiting for the next animation frame',
        suite: 'streamopt', file: 'client/stream.js',
        find: '    Input._onKeyDown = function () {\n        _onKeyDown.apply(this, arguments);\n        if (Viewer.active && Viewer._keyKind) flushKeys();\n    };',
        put: '    Input._onKeyDown = function () {\n        _onKeyDown.apply(this, arguments);\n    };',
    },
    'unnamed-host-rules-hello': {
        why: '0.2.0 live install: before entering a name on their own PC, the local host was locked out of Run options until hello carried mayDecide',
        suite: 'uifix', file: 'room.js',
        find: "        this.send(peer, { t: 'hello', id, peers: this.roster(), relayOnly: this.relayOnly, rules: this.rules, now: Date.now(), mayDecide: !!(peer.host && !this.hostPerson()), mcast: true, parkGz: true, parkParts: true });",
        put: "        this.send(peer, { t: 'hello', id, peers: this.roster(), relayOnly: this.relayOnly, rules: this.rules, now: Date.now(), mcast: true, parkGz: true, parkParts: true });",
    },
    'unnamed-host-rules-ui': {
        why: '0.2.0 live install: Together treated Coop.decides === null as another player\'s run even when Coop.canEditRules() was true',
        suite: 'uifix', file: 'client/together.js',
        find: '        const mine = Coop.canEditRules ? Coop.canEditRules() : !!Coop.decides;',
        put: '        const mine = !!Coop.decides;',
    },
    'save-full-overwrite': {
        why: '0.2.1: when all 20 save slots belonged to other runs, slotFor() fell through and overwrote wanted instead of skipping',
        suite: 'roomfix', file: 'client/save.js',
        find: '        for (let i = 1; i <= DataManager.maxSavefiles(); i++) if (usable(i)) return i;\n        return 0;',
        put: '        for (let i = 1; i <= DataManager.maxSavefiles(); i++) if (usable(i)) return i;\n        return wanted;',
    },
    'save-hint-during-resume': {
        why: 'The title still exists as the map loads. A delayed name hint covered why a returning fighter had 1 HP.',
        suite: 'lifecycle', file: 'client/save.js',
        find: 'if (!(SceneManager._scene instanceof Scene_Title) || SceneManager.isSceneChanging() || !Coop.toast) {',
        put: 'if (!(SceneManager._scene instanceof Scene_Title) || !Coop.toast) {',
    },
    'whose-saves-disk': {
        why: '0.2.1: on a fresh browser profile after an upgrade, tellWhoseSaves needed savedPlayers from disk',
        suite: 'roomfix', file: 'client/save.js',
        find: "        if (!savedAs && Coop.lastAppState && Array.isArray(Coop.lastAppState.savedPlayers)) {\n            const names = Coop.lastAppState.savedPlayers.filter((n) => String(n).toLowerCase() !== accepted.toLowerCase());\n            if (names.length) savedAs = names.join(', ');\n        }",
        put: '',
    },
    'offer-boot-drop': {
        why: '0.2.1: an invite offer arriving during Scene_Boot or off-title consumed offered and was dropped on return to title',
        suite: 'uifix', file: 'client/together.js',
        find: "        if (!window.SceneManager || !SceneManager._scene || SceneManager._scene instanceof Scene_Boot) return;\n        if (!s || !s.offer || s.offerAt === offered) return;\n        // Not taken yet: back at the title, Together opens with the link in.\n        if (!onTitle()) {\n            if (warnedOffer !== s.offerAt) { warnedOffer = s.offerAt; Coop.toast('A link to join a friend arrived. Go back to the title screen to join.', 8000); }\n            return;\n        }\n        offered = s.offerAt;",
        put: "        if (!s || !s.offer || s.offerAt === offered) return;\n        offered = s.offerAt;\n        if (!onTitle()) {\n            Coop.toast('A link to join a friend arrived. Go back to the title screen to join.', 8000);\n            return;\n        }",
    },
    'refused-reconnect': {
        why: '0.2.1: clicking Leave after a refusal did not clear Coop.refused or reconnect a closed socket',
        suite: 'uifix', file: 'client/together.js',
        find: "        } else if (what === 'leave') {\n            Coop.refused = null;\n            run('', api('/leave', { fromTitle: onTitle() }), () => { if (Coop.reconnectNow) Coop.reconnectNow(); });",
        put: "        } else if (what === 'leave') {\n            run('', api('/leave', { fromTitle: onTitle() }));",
    },
    'claim-go-order': {
        why: '0.2.1: founded claim sent go before lobbyTell and omitted pick/has from go',
        suite: 'lobbyroom', file: 'room.js',
        find: "                this.trace('ClaimJoin', peer, { p: wantPick, h: wantPick ? 0 : wantHas });\n                called.push(peer);\n                break;",
        put: "                this.trace('ClaimJoin', peer, { p: wantPick, h: wantPick ? 0 : wantHas });\n                this.trace('BeginLoad', peer);\n                this.send(peer, { t: 'go' });\n                break;",
    },
    'unnamed-host-wait': {
        why: '0.2.1: while the host on their own PC was still unnamed, a remote joiner founded the run ahead of them',
        suite: 'lobbyroom', file: 'room.js',
        find: "            const host = this.hostPerson() || [...this.peers.values()].find((p) => p.host && !p.deadWait && !this.isBot(p));",
        put: "            const host = this.hostPerson();",
    },
    'stale-ws-close': {
        why: '0.2.1: an older closing WebSocket could fire onclose and clear Coop.connected on a newer active socket',
        suite: 'uifix', file: 'client/net.js',
        find: '    ws.onclose = function (ev) {\n        if (Coop._ws !== ws) return;',
        put: '    ws.onclose = function (ev) {',
    },
    'relay-default': {
        why: 'requiring explicit configuration sent fresh installs and upgrades straight to Cloudflare',
        suite: 'relaydefault', file: 'server.js',
        find: "const preferTunnel = configuredRelay.toLowerCase() === 'cloudflare';",
        put: "const preferTunnel = !configuredRelay || configuredRelay.toLowerCase() === 'cloudflare';",
    },
    'relay-fallback': {
        why: 'an unavailable default relay must still let the host send a private Cloudflare link',
        suite: 'relaydefault', file: 'server.js', rests: ['client/together.js'],
        find: 'if (customRelay) throw e;',
        put: 'throw e;',
    },
    'relay-custom': {
        why: 'a failed custom relay must never move a host to Cloudflare without consent',
        suite: 'relaydefault', file: 'server.js',
        find: 'if (customRelay) throw e;',
        put: 'if (false) throw e;',
    },
    'relay-stop': {
        why: 'a stopped room request must not start the backup when the pending socket closes',
        suite: 'relaydefault', file: 'server.js', rests: ['tools/relay-client.js'],
        find: 'if (hosting !== job) return;\n            if (relayHost) { relayHost.stop(); relayHost = null; }',
        put: 'if (relayHost) { relayHost.stop(); relayHost = null; }',
    },
    'relay-wrong-room': {
        why: 'the probe must confirm the exact code the guest entered',
        suite: 'relaydefault', file: 'server.js',
        find: 'if (!info || info.ok !== true || info.code !== j.code)',
        put: 'if (!info || info.ok !== true)',
    },
    'optimize-equip-lock': {
        why: '0.2.6 playthrough #1: Optimize must skip TRAIT_EQUIP_LOCK cursed gear (Ring of the still-blood, Penance armor)',
        suite: 'playthrough', file: 'client/fixes.js',
        find: 'function isEquipLocked(item) {\n        return !!(item && item.traits && item.traits.some((t) => t.code === Game_BattlerBase.TRAIT_EQUIP_LOCK));\n    }',
        put: 'function isEquipLocked() { return false; }',
    },
    'skipped-battle-cleanup': {
        why: '0.2.6 playthrough #2: intercepted battles and post-spectate must clear stale 410/202, reserve CE 66, and restore pitch-black screen',
        suite: 'playthrough', file: 'client/battle.js',
        find: '    function cleanupSkippedBattle(interp, fromIndex) {\n        restorePreBattleScreen();',
        put: '    function cleanupSkippedBattle() { return;\n        restorePreBattleScreen();',
    },
    'forced-route-overwrite': {
        why: '0.2.6 playthrough #2: remote event moves must not overwrite an event mid-forced move route',
        suite: 'playthrough', file: 'client/events.js',
        find: '        if (ev._locked || ev._starting || ev._moveRouteForcing) { // this player is using or force-moving it; catch up after',
        put: '        if (ev._locked || ev._starting) { // this player is using or force-moving it; catch up after',
    },
    'wall-phantom-bump': {
        why: '0.2.6 playthrough #3: enemies cannot trigger touch combat through impassable walls or bars',
        suite: 'playthrough', file: 'client/events.js',
        find: '        return ev.isThrough() || ev.isMapPassable(ev.x, ev.y, dir);\n    }\n    Ev.canReachTile = canReachTile;',
        put: '        return true;\n    }\n    Ev.canReachTile = canReachTile;',
    },
    'stale-evbump-accept': {
        why: '0.2.6 playthrough #3: non-owners must reject stale evbump packets when the enemy is visually far away',
        suite: 'playthrough', file: 'client/events.js',
        find: '        // Reject stale bumps when the enemy is visually far away or the player already moved out of reach.\n        if (Math.abs(ev._realX - msg.x) + Math.abs(ev._realY - msg.y) > 1.5\n            || Math.abs(ev.x - msg.x) + Math.abs(ev.y - msg.y) > 1) return;',
        put: '        // Reject stale bumps when the enemy is visually far away or the player already moved out of reach.\n        if (false) return;',
    },
    'stream-qp-ceiling': {
        why: '0.2.6 playthrough #4: AV1/VP9 quantizer must stay sharp instead of dropping to 220 mush on high-RTT lines',
        suite: 'slowlink', file: 'client/stream.js',
        find: '        if (codec === CLIP_AV1) {\n            const delta = Math.round(52 + t * 64);\n            return key ? Math.min(136, delta + 20) : delta;\n        }\n        const delta = Math.round(42 + t * 66);\n        return key ? Math.min(126, delta + 18) : delta;',
        put: '        if (codec === CLIP_AV1) return 220;\n        return 200;',
    },
    'stream-rate-reset': {
        why: '0.2.6 playthrough #4: ending a battle must reset Clip.rate to CLIP_START_RATE for the next fight',
        suite: 'slowlink', file: 'client/stream.js',
        find: '        // Start every fresh battle/spectate stream crisp instead of inheriting a prior fight\'s dip.\n        Clip.rate = CLIP_START_RATE;',
        put: '        // Start every fresh battle/spectate stream crisp instead of inheriting a prior fight\'s dip.',
    },
    'room-binary-cap': {
        why: '0.2.6 playthrough #4: room binary fanout must drop video once receiver binary buffer exceeds 512 KB',
        suite: 'unit', file: 'room.js', rests: ['native/src/room.rs', 'relay/server.js', 'native/src/relay.rs'],
        find: '        if (binaryBuffered(target.ws) > 512000) return; // receiver is behind; drop video before bloating control traffic',
        put: '        if (binaryBuffered(target.ws) > 3000000) return; // receiver is behind; drop video before bloating control traffic',
    },
    'solid-tile-nudge': {
        why: '0.2.6 playthrough #5: players trapped by remote solid switches must be nudged to the nearest walkable tile',
        suite: 'playthrough', file: 'client/fixes.js',
        find: '    Coop.nudgeOutOfSolid = function (manual) {\n        if (!(SceneManager._scene instanceof Scene_Map) || !window.$gameMap || !window.$gamePlayer) return false;',
        put: '    Coop.nudgeOutOfSolid = function () { return false;\n        if (!(SceneManager._scene instanceof Scene_Map) || !window.$gameMap || !window.$gamePlayer) return false;',
    },
    'online-collision-merge': {
        why: '0.2.6 playthrough #6: simultaneous online battle entry must merge higher ID into lower ID without two fights',
        suite: 'playthrough', file: 'client/battle.js',
        find: '        if (Coop.id > msg.from && early) {\n            b.mergingTo = msg.from;',
        put: '        if (false && Coop.id > msg.from && early) {\n            b.mergingTo = msg.from;',
    },
    'post-win-btransfer': {
        why: '0.2.6 playthrough #6: IF_WIN map transfers (Map 136 EV6 -> Map 137) must bring joined guests across',
        suite: 'playthrough', file: 'client/battle.js',
        find: '                for (const gid of pwt.guests) {\n                    if (Coop.peers.has(gid)) Coop.sendTo(gid, \'btransfer\', transferMsg);\n                }',
        put: '                for (const gid of pwt.guests) { void gid; }',
    },
    'troop-only-sw-sync': {
        why: '0.2.6 playthrough #7: switches touched exclusively inside Troops.json (e.g. 1807) must not sync across peers',
        suite: 'playthrough', file: 'client/census.json', rests: ['tools/census.js'],
        find: ',1806,1809,',
        put: ',1806,1807,1809,',
    },
    'boss-cluster-hold': {
        why: '0.2.6 playthrough #8: multi-tile stationary boss triggers (Map 160 EV504/EV505) must join the active fight',
        suite: 'playthrough', file: 'client/events.js',
        find: '    Ev.sameCluster = function (idA, idB, troopId) {\n        if (!idA || !idB) return false;\n        if (idA === idB) return true;',
        put: '    Ev.sameCluster = function (idA, idB) {\n        return !!idA && idA === idB;\n        if (!idA || !idB) return false;\n        if (idA === idB) return true;',
    },
    'throne-legarde-guard': {
        why: '0.2.6 playthrough #9: 2748 No_Legarde must be suppressed while a living teammate carries Le\'garde',
        suite: 'playthrough', file: 'client/state.js',
        find: '    function teammateHasLegarde() {\n        if (!World.live) return null;\n        return Coop.others().find((p) => p.st && p.st !== \'title\' && p.st !== \'dead\' && Array.isArray(p.pa) && p.pa.indexOf(6) >= 0) || null;\n    }',
        put: '    function teammateHasLegarde() { return null; }',
    },
    'post-win-ambush-guard': {
        why: '0.2.6 playthrough #10: returning guests on Map 160 must be protected from EV140 blight ambush during the ending cutscene',
        suite: 'playthrough', file: 'client/events.js',
        find: '    Ev.postWinProtected = function () {\n        const g = Ev._postWin;',
        put: '    Ev.postWinProtected = function () { return false;\n        const g = Ev._postWin;',
    },
    'lobby-save-latest': {
        why: '0.2.6 playthrough #11: host save picker must mark newest save Latest with playtime/clock metadata',
        suite: 'lobbysave', file: 'client/lobby.js',
        find: '                savesHtml += \'<button data-save-slot="\' + s.slot + \'"\' + (active ? \' class="on"\' : \'\') + \'>\'\n                    + (latest ? \'<span class="save-latest">Latest</span> \' : \'\')\n                    + \'<span class="save-main">\' + esc(main) + \'</span>\'\n                    + \'<span class="save-meta">\' + esc(parts.join(\' \\u00b7 \')) + \'</span>\'\n                    + \'</button>\';',
        put: '                savesHtml += \'<button data-save-slot="\' + s.slot + \'"\' + (active ? \' class="on"\' : \'\') + \'>\' + esc(main) + \'</button>\';',
    },
    'terrax-lights-private': {
        why: '0.2.6 playthrough #12a: TerraxLighting conditional light self-switches (Map 125 EV360..371 D) must be ssPrivate',
        suite: 'playthrough', file: 'client/census.json', rests: ['tools/census.js'],
        find: ',"125,360,D","125,361,D",',
        put: ',"125,361,D",',
    },
    'flee-stun-immunity': {
        why: '0.2.6 playthrough #12b: fleeing as non-owner must stun the enemy on the map owner and grant local flee immunity',
        suite: 'playthrough', file: 'client/events.js',
        find: '        if (msg.fled) Ev.stunUntil.set(key, Date.now() + 1800);',
        put: '        if (false && msg.fled) Ev.stunUntil.set(key, Date.now() + 1800);',
    },
    'post-win-door-leak': {
        why: '0.2.7 review #1: postWinTransfer must only fire for the winning battle event or autorun, never an unrelated normal door',
        suite: 'playthrough', file: 'client/battle.js',
        find: 'const fromBattleOrAuto = activeId === postWinTransfer.eventId || (activeEv && activeEv._trigger === 3);',
        put: 'const fromBattleOrAuto = true;',
    },
    'skipped-battle-branch-leak': {
        why: '0.2.7 review #3: intercepting command301 must clear _branch[_indent] so stale Show Choices 0 does not run IF_WIN',
        suite: 'playthrough', file: 'client/battle.js',
        find: '            this._branch[this._indent] = -1;\n            cleanupSkippedBattle(this);\n            // A fight with no won/lost branches',
        put: '            cleanupSkippedBattle(this);\n            // A fight with no won/lost branches',
    },
    'owner-bump-reset': {
        why: '0.2.7 review #5: changing map owner on the same map must reset _ownerHasBump for mixed-version 0.2.6 owners',
        suite: 'playthrough', file: 'client/events.js',
        find: '        if (window.$gameMap && msg.mapId === $gameMap.mapId() && prev !== msg.id) Ev._ownerHasBump = false;',
        put: '',
    },
    'vkey-stale-freeze': {
        why: '0.2.7 Opus sweep: stale high-RTT vkey retries arriving after a newer keyframe must not re-add the watcher to Clip.need',
        suite: 'slowlink', file: 'client/stream.js',
        find: '            if (staleNew || staleOld) return;',
        put: '            if (false && (staleNew || staleOld)) return;',
    },
    'sendto-envelope-order': {
        why: '0.2.7 gate catch: Coop.sendTo must place { t, to, k } after body so payload fields can never clobber the wire envelope',
        suite: 'slowlink', file: 'client/net.js',
        find: "    Coop.send(Object.assign({}, body, { t: 'to', to: id, k: kind }));",
        put: "    Coop.send(Object.assign({ t: 'to', to: id, k: kind }, body));",
    },
    'void-legarde-recovery': {
        why: '0.2.7 Opus sweep: a player in the Void (Map 160/185) must recover switch 2748 if the teammate carrying Le\'garde dies or leaves',
        suite: 'playthrough', file: 'client/state.js',
        find: '        World.flush();\n        checkVoidLegarde();',
        put: '        World.flush();',
    },
    'late-bjoin-bend-meta': {
        why: '0.2.7 badlink catch: a late to:bjoin or in-flight b.invited guest must still receive won/ev/evMap on to:bend when the fight ends over high RTT',
        suite: 'playthrough', file: 'client/battle.js',
        find: "            Coop.sendTo(msg.from, 'bend', recent ? recent.meta : { aborted: true });",
        put: "            Coop.sendTo(msg.from, 'bend', { aborted: true });",
    },
    'room-text-drops-video': {
        why: '0.2.8 #1: large queued text (world snapshot/save chunk) must not trigger the 512 KB binary video drop check',
        suite: 'unit', file: 'room.js', rests: ['native/src/room.rs', 'server.js', 'relay/server.js', 'tools/relay-client.js'],
        find: 'function binaryBuffered(ws) {\n    if (!ws) return 0;\n    if (typeof ws.binaryBufferedAmount === \'number\') return ws.binaryBufferedAmount;\n    return ws._fhBinBytes || 0;\n}',
        put: 'function binaryBuffered(ws) {\n    return ws ? ws.bufferedAmount : 0;\n}',
    },
    'stream-slow-start': {
        why: '0.2.8 #2: narrow (~1 Mbps) links must slow-start subsequent fights from a bounded decayed link estimate instead of slamming 2.5 Mbps',
        suite: 'slowlink', file: 'client/stream.js',
        find: '    function clipSeedRate(ids) {\n        const now = Date.now();',
        put: '    function clipSeedRate(ids) { return CLIP_START_RATE;\n        const now = Date.now();',
    },
    'vbr-quality-floor': {
        why: '0.2.8 #3: VP9 VBR fallback must hold a 1.2 Mbps quality floor so battle text does not blur to 450 kbps',
        suite: 'streamopt', file: 'client/stream.js',
        find: '        const minRate = (Clip.enc && !Clip.qmode) ? CLIP_VBR_MIN_RATE : CLIP_MIN_RATE;',
        put: '        const minRate = CLIP_MIN_RATE;',
    },
    'quantizer-fallback-recovery': {
        why: '0.2.8 #3: transient quantizer encode errors must recover quantizer mode on the next battle instead of staying stuck in VP9 VBR until reload',
        suite: 'streamopt', file: 'client/stream.js',
        find: '    function clipResetFallbacks() {\n        if (supAv1Q && !encAv1Q && av1ZeroFails < 2) encAv1Q = true;',
        put: '    function clipResetFallbacks() { return;\n        if (supAv1Q && !encAv1Q && av1ZeroFails < 2) encAv1Q = true;',
    },
    'same-cluster-independent-enemies': {
        why: '0.2.8 #4: independent stationary enemies sharing a troop must not be grouped by sameCluster when they have distinct death switches or visible NPC sprites',
        suite: 'playthrough', file: 'client/events.js',
        find: '                if (!ma.sharedWrites.length && !mb.sharedWrites.length && !ma.writesSs && !mb.writesSs\n                    && !ma.img && !mb.img && ma.trig === mb.trig && ma.condKey === mb.condKey) return true;',
        put: '                if (!ma.writesSs && !mb.writesSs) return true;',
    },
    'nudge-wall-crossing': {
        why: '0.2.8 #5: nudgeOutOfSolid must respect map-passable edges so solid events next to walls (Map 111 EV269/270, Map 113 EV239) never push players across walls',
        suite: 'playthrough', file: 'client/fixes.js',
        find: '                    if (respectWalls && !mapEdgePassable(x, y, d)) continue;',
        put: '                    if (false && respectWalls && !mapEdgePassable(x, y, d)) continue;',
    },
    'post-battle-immediate-map': {
        why: '0.2.8 #6: leaving battle or spectate must emit st:"map" immediately on Scene_Map.start without a stale intermediate state',
        suite: 'playthrough', file: 'client/battle.js', rests: ['client/presence.js'],
        find: '        if (needMapPresence) {\n            needMapPresence = false;\n            if (SceneManager._scene === this && !SceneManager.isSceneChanging()) Coop.reportPresence(true);\n        }',
        put: '        if (needMapPresence) needMapPresence = false;',
    },
    'nashrah-burn-sync': {
        why: '0.2.8 #7: Nas\'hrah personal burn switch 2086 must stay private so angering Nas\'hrah never kills the partner on 11 maps',
        suite: 'playthrough', file: 'client/census.json', rests: ['tools/census.js'],
        find: ',2084,2092,',
        put: ',2084,2086,2092,',
    },
    'battle-ce-sw-sync': {
        why: '0.2.8 #7: battle-only CE+Troop switches (Blood Golem 373/374/376-379, wizard_summon 80, Escape_plan! 2766) must stay private',
        suite: 'playthrough', file: 'client/census.json', rests: ['tools/census.js'],
        find: ',372,381,',
        put: ',372,373,381,',
    },
    'parallel-battle-event-id': {
        why: '0.2.8 #13: parallel-event battles (Map 124 EV100 Black Witch dream room, Map 160 EV140) must record eventId so holds and IF_WIN transfers work',
        suite: 'playthrough', file: 'client/battle.js',
        find: '            eventId: pendingBattleEventId || $gameMap._interpreter.eventId() || 0,',
        put: '            eventId: $gameMap._interpreter.eventId(),',
    },
    'ending-a-girl-guard': {
        why: '0.2.8 #14: Map 142 altar EV25..31 and switch 1899 must wait while a living teammate carries The Girl so Ending A is not overwritten by Ending B',
        suite: 'playthrough', file: 'client/events.js', rests: ['client/state.js'],
        find: '            if ($gameMap.mapId() === 142 && [25, 27, 29, 30, 31].indexOf(this._eventId) >= 0',
        put: '            if (false && $gameMap.mapId() === 142 && [25, 27, 29, 30, 31].indexOf(this._eventId) >= 0',
    },
    'skipped-battle-vis-menu': {
        why: '0.2.8 #2: skipped or aborted pre-battle cutscenes that hid the player or disabled the menu before code 301 must restore visibility and menu access',
        suite: 'playthrough', file: 'client/battle.js',
        find: '        if (restoreVis && window.$gamePlayer && $gamePlayer.isTransparent()) $gamePlayer.setTransparent(false);\n        if (restoreMenu && window.$gameSystem && !$gameSystem.isMenuEnabled()) $gameSystem.enableMenu();',
        put: '        if (false && restoreVis && window.$gamePlayer && $gamePlayer.isTransparent()) $gamePlayer.setTransparent(false);\n        if (false && restoreMenu && window.$gameSystem && !$gameSystem.isMenuEnabled()) $gameSystem.enableMenu();',
    },
    'vcan-clears-inflight': {
        why: '0.2.8 A1: to:vcan must clear out.bytes and out.q so a pre-Viewer.show keyframe does not stall Fight 2 for 2 s behind the 36 KB startup ramp',
        suite: 'streamopt', file: 'client/stream.js',
        find: '            if (out) { out.bytes = 0; out.q.length = 0; out.keySeq = 0; out.keyAt = 0; }',
        put: '            if (out) { out.keySeq = 0; out.keyAt = 0; }',
    },
    'decoder-fallback-recovery': {
        why: '0.2.8 B3: transient AV1+VP9 decoder errors must not permanently black out later relayed battles until reload',
        suite: 'streamopt', file: 'client/stream.js',
        find: '    function decResetFallbacks() {\n        if (supDecodeAv1 && !canDecodeAv1 && decAv1ZeroFails < 2) canDecodeAv1 = true;',
        put: '    function decResetFallbacks() { return;\n        if (supDecodeAv1 && !canDecodeAv1 && decAv1ZeroFails < 2) canDecodeAv1 = true;',
    },
    'stream-ack-ramp': {
        why: '0.2.8 #2: clipAheadFor must cap the un-ACKed frame-0 burst to 56 KB before opening to full BDP by ACK 2',
        suite: 'slowlink', file: 'client/stream.js',
        find: '        if (acks === 0) return Math.min(target, 56000);',
        put: '        if (false && acks === 0) return Math.min(target, 56000);',
    },
    'altar-late-undo': {
        why: '0.2.8 A2: refusing sw 1899 after Map 142 EV25 already disabled the menu and faded black must undo those locks so the player is never stranded',
        suite: 'playthrough', file: 'client/state.js',
        find: '                if (window.$gameSystem && !$gameSystem.isMenuEnabled()) $gameSystem.enableMenu();\n                if (window.$gameScreen) $gameScreen.startTint([0, 0, 0, 0], 15);',
        put: '                if (false && window.$gameSystem && !$gameSystem.isMenuEnabled()) $gameSystem.enableMenu();\n                if (false && window.$gameScreen) $gameScreen.startTint([0, 0, 0, 0], 15);',
    },
    'altar-bot-skip': {
        why: '0.2.8 A5: teammateHasActor must exclude AI bots so an AI carrying The Girl cannot permanently block the Map 142 altar',
        suite: 'playthrough', file: 'client/state.js',
        find: '        return Coop.others().find((p) => !p.bot && p.st && p.st !== \'title\' && p.st !== \'dead\' && Array.isArray(p.pa) && p.pa.indexOf(actorId) >= 0) || null;',
        put: '        return Coop.others().find((p) => p.st && p.st !== \'title\' && p.st !== \'dead\' && Array.isArray(p.pa) && p.pa.indexOf(actorId) >= 0) || null;',
    },
    'parallel-battle-overlap': {
        why: '0.2.8 A3: pendingBattleEventId must take precedence over $gameMap._interpreter.eventId() when a parallel battle fires while another event is active',
        suite: 'playthrough', file: 'client/battle.js',
        find: '            eventId: pendingBattleEventId || $gameMap._interpreter.eventId() || 0,',
        put: '            eventId: $gameMap._interpreter.eventId() || pendingBattleEventId || 0,',
    },
    'parallel-merge-interp': {
        why: '0.2.8 A4: merged parallel battles must clean up b.interp rather than hijacking an unrelated $gameMap._interpreter',
        suite: 'playthrough', file: 'client/battle.js',
        find: '            let interp = b.interp || ($gameMap && $gameMap._interpreter);',
        put: '            let interp = $gameMap && $gameMap._interpreter;',
    },
    'revive-clears-hidden': {
        why: '0.2.8 B2/P1: revival must clear invisibility, bed-ambush 997, death-trap latches, and restore START (79)',
        suite: 'playthrough', file: 'client/death.js',
        find: '        Coop.transferTo(msg, 2); // with the caller\'s tileset there\n        $gamePlayer.setTransparent(false);',
        put: '        Coop.transferTo(msg, 2); // with the caller\'s tileset there',
    },
    'revive-second-dead': {
        why: '0.2.8 B4: ritual circles must offer every dead player as a choice instead of locking onto dead[0]',
        suite: 'playthrough', file: 'client/death.js',
        find: '        if (n >= 0 && n < o.peers.length) {\n            const peer = Coop.peers.get(o.peers[n]);',
        put: '        if (n === 0) {\n            const peer = Coop.peers.get(o.peerId);',
    },
    'death-trap-sw-sync': {
        why: '0.2.8 P1: permanent death-trap switches (Lizardman_skinning2 351, ROLL_CRUSH 3038, Alone_in_dorm 2794, Francois burn, Trortur torture) must stay private',
        suite: 'playthrough', file: 'client/census.json', rests: ['tools/census.js'],
        find: ',348,352,',
        put: ',348,351,352,',
    },
    'boss-curse-sync': {
        why: '0.2.8 B5: Valteil/Gro-goroth in-battle curse switches (1728..1746) and variables (261..278) cleared by CE 66 must stay private',
        suite: 'playthrough', file: 'client/census.json', rests: ['tools/census.js'],
        find: ',1725,1747,',
        put: ',1725,1728,1747,',
    },
};

// The twin's source for `file` (repo-relative, forward slashes), or null when the twin is not for it.
function twinSource(name, file, text) {
    const t = TWINS[name];
    if (!t || t.file !== file) return null;
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    const find = t.find.split('\n').join(nl), put = t.put.split('\n').join(nl);
    const at = text.indexOf(find);
    if (at < 0 || text.indexOf(find, at + 1) >= 0) throw new Error(`twin ${name}: its code in ${file} is gone or not unique; update test/twins.js`);
    // Each page and server that got the twin says so: a run where nothing did is no run.
    try { fs.mkdirSync(OUT, { recursive: true }); fs.appendFileSync(path.join(OUT, name + '.applied'), file + '\n'); } catch (e) { /* counted elsewhere */ }
    return text.slice(0, at) + put + text.slice(at + find.length);
}

function check() {
    let bad = 0;
    for (const [name, t] of Object.entries(TWINS)) {
        const text = fs.readFileSync(path.join(ROOT, t.file), 'utf8').split('\r\n').join('\n');
        const n = text.split(t.find).length - 1;
        if (n !== 1) { bad++; console.log(`FAIL twin ${name}: found ${n} times in ${t.file} (needs exactly 1)`); }
        if (!fs.existsSync(path.join(__dirname, t.suite + '.js'))) { bad++; console.log(`FAIL twin ${name}: no suite test/${t.suite}.js`); }
    }
    return bad;
}

const LOGS = process.env.FH_TEST_LOGS_DIR || OUT;

// One suite, with a twin in place or none. Its whole output goes to LOGS.
function runSuite(suite, twin, log, vars) {
    return new Promise((resolve) => {
        const env = Object.assign({}, process.env, vars || {});
        if (twin) env.FH_TWIN = twin;
        // The suite too: a check that calls the mod's own code directly gets the twin.
        const hook = twin ? ['-r', path.join(__dirname, 'twin-hook.js')] : [];
        const child = spawn(process.execPath, [...hook, path.join(__dirname, suite + '.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', killed = false;
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        const timer = setTimeout(() => {
            killed = true;
            out += '\nkilled after 10 minutes';
            if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
            else child.kill();
        }, 600000);
        child.on('close', (code) => {
            clearTimeout(timer);
            fs.mkdirSync(LOGS, { recursive: true });
            fs.writeFileSync(path.join(LOGS, log + '.txt'), out);
            resolve({ code, out, killed });
        });
    });
}

// What a twin's verdict rests on: its own definition, the file it breaks and the suite that
// has to notice (and what that suite is built on: rests, pitc on pit.js). While none of them has changed
// since it was last caught, the verdict stands (FH_TWINS_CHANGED=1, the gate: 55 twins one at a time
// were 15 minutes of every run).
const PROVEN = path.join(__dirname, 'out', 'twins-proven.json');
function stampOf(name) {
    const t = TWINS[name];
    const h = require('crypto').createHash('sha1');
    h.update(JSON.stringify(t));
    for (const f of [t.file, 'test/' + t.suite + '.js'].concat(t.rests || [])) h.update(fs.readFileSync(path.join(ROOT, f)));
    return h.digest('hex');
}

const clean = {};
async function runTwin(name) {
    const t = TWINS[name];
    const started = Date.now();
    // The control: the suite passes as shipped, here and now. Otherwise its failure with the
    // twin says nothing. (The gate has just run every suite clean, and says so.)
    // A twin's env: the way of playing its suite must run in (a real tunnel, say).
    const key = t.suite + (t.env ? ' ' + JSON.stringify(t.env) : '');
    if (!process.env.FH_TWINS_CLEAN_RUN && clean[key] === undefined) {
        const r = await runSuite(t.suite, null, t.suite + '.clean', t.env);
        clean[key] = r.code === 0 && /^all [1-9]\d* passed$/m.test(r.out);
    }
    if (clean[key] === false) {
        console.log(`FAIL ${name.padEnd(16)} ${t.suite.padEnd(9)} the suite fails without the twin too: no verdict (log ${t.suite}.clean.txt)`);
        return false;
    }
    const applied = path.join(OUT, name + '.applied');
    fs.rmSync(applied, { force: true });
    const { code, out, killed } = await runSuite(t.suite, name, name, t.env);
    let times = 0;
    try { times = fs.readFileSync(applied, 'utf8').trim().split('\n').filter(Boolean).length; } catch (e) { /* never applied */ }
    // Caught = the suite's own checks failed with the twin in place: a FAIL line, not a
    // crash or a run killed for taking too long. The line is shown, to read that it failed
    // for the right reason.
    const reason = out.split('\n').find((l) => /^FAIL /.test(l)) || '';
    const caught = code !== 0 && times > 0 && !!reason && !killed;
    const secs = Math.round((Date.now() - started) / 1000);
    const verdict = times === 0 ? 'NOT APPLIED' : killed ? 'TIMED OUT' : caught ? 'caught' : code !== 0 ? 'NO FAIL LINE' : 'MISSED';
    console.log(`${caught ? 'ok  ' : 'FAIL'} ${name.padEnd(16)} ${t.suite.padEnd(9)} ${secs}s  ${verdict}${times ? ' (applied ' + times + 'x)' : ''}  ${reason.trim().slice(0, 160)}`);
    if (!caught) console.log(`       the fix: ${t.why}`);
    return caught;
}

module.exports = { TWINS, twinSource };

if (require.main === module) {
    const args = process.argv.slice(2);
    if (args[0] === '--check') {
        const bad = check();
        console.log(bad ? `${bad} twin problem(s)` : `all ${Object.keys(TWINS).length} passed`);
        process.exit(bad ? 1 : 0);
    }
    if (process.env.FH_TWIN) { console.error('FH_TWIN is set in this shell: unset it first.'); process.exit(2); }
    let names = args.length ? args : Object.keys(TWINS);
    let proven = {};
    try { proven = JSON.parse(fs.readFileSync(PROVEN, 'utf8')); } catch (e) { /* none caught yet */ }
    let stood = 0;
    if (process.env.FH_TWINS_CHANGED && !args.length) {
        const all = names.length;
        names = names.filter((n) => proven[n] !== stampOf(n));
        stood = all - names.length;
        console.log(stood + ' twin(s) stand as last caught (nothing they rest on changed); ' + names.length + ' to run');
    }
    for (const n of names) if (!TWINS[n]) { console.error('no such twin: ' + n + ' (' + Object.keys(TWINS).join(', ') + ')'); process.exit(2); }
    if (check()) process.exit(1);
    if (!require('./lock')()) { console.error('Another test run is using the ports (test/out/run.lock). Wait for it, or end it.'); process.exit(2); }
    (async () => {
        const started = Date.now();
        const missed = [];
        // Each runs a whole suite with its usual ports, and every suite has ports of its own (run.js runs six
        // at once), so the twins of different suites run side by side and one suite's twins one after another
        // (11/20: 81 twins one at a time were two and a half hours of the gate). Only run.js's suites are kept
        // apart; any other (endings: its cases sit on lift's, publish's, quietline's ports) runs alone, after:
        // a twin failing on a taken port would pass for caught.
        const jobs = Math.max(1, Number(process.env.FH_TEST_JOBS) || Math.min(6, Math.floor(require('os').cpus().length / 2)));
        const inRun = new Set((fs.readFileSync(path.join(__dirname, 'run.js'), 'utf8').match(/const ALL = \[([^\]]*)\]/)[1].match(/'[\w-]+'/g) || []).map((s) => s.slice(1, -1)));
        const bySuite = new Map();
        for (const n of names) bySuite.set(TWINS[n].suite, (bySuite.get(TWINS[n].suite) || []).concat(n));
        const lanes = [...bySuite.values()].filter((g) => inRun.has(TWINS[g[0]].suite)).sort((a, b) => b.length - a.length);
        const alone = [...bySuite.values()].filter((g) => !inRun.has(TWINS[g[0]].suite)).flat();
        const one = async (n) => {
            if (await runTwin(n)) proven[n] = stampOf(n); else { missed.push(n); delete proven[n]; }
            fs.writeFileSync(PROVEN, JSON.stringify(proven, null, 1));
        };
        await Promise.all(Array.from({ length: Math.min(jobs, lanes.length) }, async () => {
            while (lanes.length) for (const n of lanes.shift()) await one(n);
        }));
        for (const n of alone) await one(n);
        const secs = Math.round((Date.now() - started) / 1000);
        console.log(missed.length ? `${missed.length} twin(s) not caught (${secs}s): ${missed.join(' ')}` : names.length ? `all ${names.length} passed (${secs}s): every twin was caught` : 'no twin to run: all ' + stood + ' stand');
        if (process.env.FH_TEST_RESULT) fs.writeFileSync(process.env.FH_TEST_RESULT, JSON.stringify({ suites: names.length, stood, broken: missed, flaky: [], secs }));
        process.exit(missed.length ? 1 : 0);
    })();
}
