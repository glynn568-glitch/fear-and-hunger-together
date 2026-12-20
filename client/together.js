//=============================================================================
// fh-coop: "Together" on the title screen. Host online, join a friend's
// game by code or link, or call in an AI partner. The server
// on this PC does the switching (/coop/app in server.js); the page then
// reconnects through whatever it has become.
//=============================================================================
(function () {
    const box = document.createElement('div');
    box.id = 'coop-together';
    box.className = 'coop-modal';
    box.innerHTML = '<div class="tog-head"><h2>Together</h2>'
        + '<label data-part="name">Your name <input type="text" maxlength="16" spellcheck="false" autocomplete="off" placeholder="Pick a name" data-field="name"></label></div>'
        + '<div class="status"></div>'
        + '<div data-part="host"><h3>Host a game</h3>'
        + '<div class="row"><button class="big" data-do="online">Create room code</button><button data-do="offline" hidden>Stop hosting</button>'
        + '<label><input type="checkbox" data-do="private"> Hide my IP address</label>'
        + '<button class="backup" data-do="more" aria-controls="backup-link" aria-expanded="false">Other ways to host</button></div>'
        + '<div class="row backup-pane" id="backup-link" hidden><button data-do="cloudflare">Cloudflare link</button>Use a link if your friends can\'t join by code.</div>'
        + '<div data-part="link" hidden><div class="row"><div class="code-banner" data-field="code" hidden></div>'
        + '<input type="text" readonly data-field="link"><button data-do="copy">Copy</button></div></div></div>'
        + '<div data-part="join"><h3>Join a friend</h3>'
        + '<div class="row"><input type="text" spellcheck="false" autocomplete="off" placeholder="Enter a friend\'s room code or link" aria-label="Friend\'s room code or link" aria-describedby="invite-feedback" data-field="join">'
        + '<button class="big" data-do="join">Join</button></div></div>'
        + '<div data-part="leave" hidden><div class="row"><button data-do="leave">Leave their game</button></div></div>'
        + '<div class="why" role="status" id="invite-feedback"></div>'
        + '<div data-part="rules"><h3>Run options<small data-field="rulesby"></small></h3>'
        + '<label class="rule"><input type="checkbox" data-rule="loot"> Instanced loot<span>Each player gets their own loot from chests, crates, bodies and coins.</span></label>'
        + '<label class="rule"><input type="checkbox" data-rule="balance"> Balance changes<span>Weapons match their descriptions. Two soul stones can revive a partner.</span></label>'
        + '<label class="rule"><input type="checkbox" data-rule="hexen"> Hexen anywhere<span>Press H on the map to open the Hexen table.</span></label></div>'
        + '<div data-part="import"><h3>Single-player saves</h3><button data-do="import">Import saves</button></div>'
        + '<div data-part="partner"><h3>AI partner</h3><button data-do="partner">Call in</button><button data-do="home">Send home</button><button data-do="mind">Partner settings</button></div>'
        + '<div data-part="tools" class="row" style="justify-content: space-between"><button data-do="report">Copy a bug report</button><button data-do="close">Close</button></div>';
    (document.body ? Promise.resolve() : new Promise((r) => window.addEventListener('DOMContentLoaded', r))).then(() => document.body.appendChild(box));
    const $ = (sel) => box.querySelector(sel);
    const why = $('.why');
    const joinField = $('[data-field=join]');
    function syncJoin() {
        $('[data-do=join]').disabled = !joinField.value.trim() || busy === 'join';
    }
    joinField.addEventListener('input', function () {
        syncJoin();
        if (!busy) why.textContent = '';
    });
    function backup(open) {
        $('#backup-link').hidden = !open;
        $('[data-do=more]').setAttribute('aria-expanded', String(open));
    }
    function feedback(part) {
        why.classList.remove('bad');
        $('[data-part=' + part + ']').before(why);
    }
    let state = { mode: 'local' };
    let busy = false;
    let requestId = 0;
    const connecting = () => busy === 'online' || busy === 'cloudflare';
    let copyWhenReady = false;
    // Only the panel that started this connection may give way to the lobby.
    // Join replaces the socket, so the lobby can arrive before or after the HTTP reply.
    let entering = '';
    function lobbyReady() {
        if (!entering || busy || entering !== state.mode || !Coop.connected || !Coop.name || Coop.refused) return;
        if (entering === 'online' && !state.ready) return;
        if (box.matches(':active') || document.activeElement === $('[data-field=name]') || document.querySelector('#coop-setup.open')) return;
        close();
    }
    Coop.on('refused', () => { entering = ''; });

    function api(pathname, body) {
        return fetch('coop/app' + pathname, {
            method: body ? 'POST' : 'GET',
            headers: body ? { 'x-fh-app': '1', 'Content-Type': 'application/json' } : { 'x-fh-app': '1' },
            body: body ? JSON.stringify(body) : undefined,
        }).then((r) => r.json().then((j) => { if (!r.ok || j.error) throw new Error(j.error || 'Something went wrong.'); return j; }));
    }

    function show(s) {
        state = s;
        const joined = s.mode === 'joined', online = s.mode === 'online';
        let status = 'Just you, on this PC.';
        if (joined) status = 'You are in a friend\'s game.';
        else if (connecting()) status = busy === 'cloudflare' ? 'Starting Cloudflare...' : 'Going online...';
        else if (online && !s.ready) status = (s.cloudflareFallback ? 'Room codes are unavailable. ' : '') + 'Waiting for Cloudflare to publish your link. If it takes several minutes, try hosting again later.';
        else if (online && s.cloudflareFallback) status = 'Room codes are unavailable. Send your friends this Cloudflare link.';
        else if (online) status = s.code ? 'Online. Send your friends this room code.' : 'Online. Send your friends the link.';
        $('.status').textContent = status;
        const nameEl = $('[data-field=name]');
        if (nameEl && document.activeElement !== nameEl) nameEl.value = Coop.name || Coop.loadName() || '';
        $('[data-part=host]').hidden = joined;
        $('[data-part=join]').hidden = joined || online || connecting();
        $('[data-part=leave]').hidden = !joined;
        $('[data-part=partner]').hidden = joined;
        $('[data-do=online]').hidden = online || connecting();
        $('[data-do=online]').textContent = s.cloudflareDefault ? 'Create Cloudflare link' : 'Create room code';
        $('[data-do=more]').hidden = joined || online || connecting() || !!s.cloudflareDefault;
        if ($('[data-do=more]').hidden) backup(false);
        syncJoin();
        $('[data-do=offline]').hidden = !online && !connecting();
        $('[data-part=link]').hidden = !online || !s.ready;
        $('[data-field=code]').textContent = s.code || '';
        $('[data-field=code]').hidden = !online || !s.ready || !s.code;
        $('[data-field=link]').value = online && s.ready ? s.link || '' : '';
        $('[data-field=link]').hidden = !!s.code;
        $('[data-do=copy]').textContent = s.code ? 'Copy code' : 'Copy link';
        $('[data-do=private]').checked = !!s.private;
        $('[data-do=private]').disabled = online || connecting();
        showRules();
    }

    // Run options. The host's ticks are the host's saved choices (pointer.js), which are the
    // run's (state.js sends them); everyone else sees the run's, ticked as the host sees them.
    const RULE_SYMBOL = { loot: 'coopLoot', balance: 'coopBalance', hexen: 'coopHexen' };
    function showRules() {
        const mine = Coop.canEditRules ? Coop.canEditRules() : !!Coop.decides;
        for (const input of box.querySelectorAll('[data-rule]')) {
            const name = input.getAttribute('data-rule');
            input.checked = mine ? !!ConfigManager[RULE_SYMBOL[name]] : !!(Coop.rules && Coop.rules[name]);
            input.hidden = !mine;
            input.parentNode.dataset.value = input.checked ? 'On' : 'Off';
            input.tabIndex = mine ? 0 : -1;
            input.parentNode.classList.toggle('theirs', !mine);
        }
        $('[data-field=rulesby]').textContent = mine ? '' : 'set by the host';
    }
    box.addEventListener('change', function (e) {
        const name = e.target.getAttribute && e.target.getAttribute('data-rule');
        if (!name) return;
        if (Coop.canEditRules ? Coop.canEditRules() : Coop.decides) {
            ConfigManager[RULE_SYMBOL[name]] = e.target.checked;
            ConfigManager.save();
        }
        showRules();
    });
    function commitTogetherName() {
        const nameEl = $('[data-field=name]');
        if (!nameEl) return;
        const next = nameEl.value.trim();
        if (next !== (Coop.name || '')) Coop.setName(next);
        nameEl.value = Coop.name || '';
        const corner = document.querySelector('#coop-name input');
        if (corner) { corner.value = Coop.name || ''; corner.classList.toggle('need', !Coop.name); }
    }
    $('[data-field=name]').addEventListener('change', commitTogetherName);
    $('[data-field=name]').addEventListener('blur', commitTogetherName);
    for (const type of ['rules', 'nameok', 'nametaken', 'decides', 'online']) Coop.on(type, function () {
        if (type === 'nameok' || type === 'nametaken') {
            const nameEl = $('[data-field=name]');
            if (nameEl && document.activeElement !== nameEl) nameEl.value = Coop.name || '';
            if (entering && type === 'nametaken' && !Coop.name) nameEl.focus();
            if (entering === 'joined' && !busy) joinHint();
        }
        if (box.classList.contains('open')) showRules();
    });

    // Saves from playing alone (the game's own save folder) copied into free
    // slots here, once each. Loading one starts a co-op run from that moment.
    async function importSaves() {
        if (!onTitle()) throw new Error('Go back to the title screen first.');
        if (!Coop.name) throw new Error('Enter your name above to find your saves.');
        const get = (file) => fetch('coop/solo/' + file, { cache: 'no-store' }).then((r) => (r.ok ? r.text() : ''), () => '');
        let theirs = null;
        try { theirs = JSON.parse(LZString.decompressFromBase64(await get('global'))); } catch (e) { /* none */ }
        if (!Array.isArray(theirs) || !theirs.some(Boolean)) return 'No single-player saves were found in the game\'s folder.';
        const mine = DataManager.loadGlobalInfo() || [];
        const max = DataManager.maxSavefiles();
        const had = new Set(mine.filter(Boolean).map((i) => i.coopFrom).filter(Boolean));
        let brought = 0, already = 0, full = 0;
        for (let i = 1; i < theirs.length; i++) {
            const info = theirs[i];
            if (!info) continue;
            const from = i + ':' + info.timestamp;
            if (had.has(from)) { already++; continue; }
            let slot = 1;
            while (slot <= max && mine[slot]) slot++;
            if (slot > max) { full++; continue; }
            let json = '';
            try { json = LZString.decompressFromBase64(await get('file' + i)) || ''; } catch (e) { /* unreadable */ }
            if (!json) continue;
            StorageManager.save(slot, json);
            mine[slot] = Object.assign({}, info, { coopFrom: from });
            brought++;
        }
        if (brought) DataManager.saveGlobalInfo(mine);
        if (!brought && already) return 'Those saves are already here. Continue lists them.';
        if (!brought && full) return 'No free save slot is left here for them.';
        if (!brought) return 'No single-player saves could be read.';
        return 'Brought in ' + brought + ' save' + (brought > 1 ? 's' : '') + '. Continue lists ' + (brought > 1 ? 'them' : 'it') + '.' + (full ? ' ' + full + ' did not fit.' : '');
    }

    function joinHint() {
        feedback('rules');
        why.textContent = Coop.name ? 'Waiting for the lobby.' : 'Enter your name above to join the lobby.';
    }

    function act(what) {
        if (busy && !(what === 'offline' && connecting())) return;
        if (what === 'more') { backup($('#backup-link').hidden); return; }
        if (what === 'mind') { Coop.openPartnerSetup(); return; }
        if (what === 'close') { close(); return; }
        feedback(['online', 'cloudflare', 'offline', 'copy'].includes(what) ? 'join'
            : ['report', 'import', 'partner', 'home'].includes(what) ? 'tools' : 'rules');
        const run = (text, p, after) => {
            const id = ++requestId;
            entering = '';
            if (box.classList.contains('open') && !(Coop.lobby && Coop.lobby.isOpen())) {
                if (what === 'join') entering = 'joined';
                if (what === 'online' || what === 'cloudflare') entering = 'online';
            }
            busy = what;
            syncJoin();
            why.textContent = text;
            if (connecting()) show({ ...state, private: $('[data-do=private]').checked });
            p.then((s) => {
                if (id !== requestId) return;
                busy = false;
                why.textContent = '';
                show(s);
                if (after) after(s);
                if ((entering || what === 'join') && !Coop.name && box.classList.contains('open')) $('[data-field=name]').focus();
            }).catch((e) => {
                if (id !== requestId) return;
                entering = '';
                busy = false;
                show(state);
                why.textContent = e.message;
                why.classList.add('bad');
                if (box.classList.contains('open')) why.scrollIntoView({ block: 'nearest' });
                if (what === 'leave' && !box.classList.contains('open')) Coop.toast(e.message, 6000);
                Coop.note('Together: ' + e.message);
            });
        };
        if (what === 'online' || what === 'cloudflare') {
            commitTogetherName();
            const cloudflare = what === 'cloudflare';
            run('', api('/online', {
                on: true, private: $('[data-do=private]').checked, cloudflare,
            }), (s) => {
                copyWhenReady = s.mode === 'online' && !s.ready;
                if (s.ready) copy(s.link, s.code ? 'Room code copied.' : 'Link copied.');
            });
        } else if (what === 'offline') {
            copyWhenReady = false;
            run('', api('/online', { on: false, private: $('[data-do=private]').checked }));
        } else if (what === 'copy') {
            if (state.mode === 'online' && state.ready) copy(state.link, 'Copied.');
        } else if (what === 'join') {
            commitTogetherName();
            const link = $('[data-field=join]').value.trim();
            if (!link) { why.textContent = 'Enter a room code or paste your friend\'s link first.'; return; }
            Coop.refused = null;
            run('Joining...', api('/join', { link, fromTitle: onTitle() }), () => {
                if (Coop.reconnectNow) Coop.reconnectNow();
                if (box.classList.contains('open')) joinHint();
            });
        } else if (what === 'leave') {
            Coop.refused = null;
            run('', api('/leave', { fromTitle: onTitle() }), () => { if (Coop.reconnectNow) Coop.reconnectNow(); });
        } else if (what === 'partner') {
            Coop.send({ t: 'partner', on: true });
        } else if (what === 'home') {
            Coop.send({ t: 'partner', on: false });
        } else if (what === 'import') {
            busy = true;
            why.classList.remove('bad');
            why.textContent = 'Looking for your saves...';
            importSaves().then((said) => { busy = false; why.textContent = said; }, (e) => { busy = false; why.textContent = e.message; why.classList.add('bad'); });
        } else if (what === 'report') {
            bugReport().then((said) => { why.classList.remove('bad'); why.textContent = said; });
        }
    }

    // The four protagonists, by the switch the opening sets (the same list as the lobby).
    const CHAR_AT = [[661, 'Cahara'], [662, "D'arce"], [663, 'Enki'], [664, 'Ragnvaldr']];
    function characterOf(slot, info) {
        try {
            const json = StorageManager.load(slot);
            if (json) {
                const sw = JsonEx.parse(json).switches;
                const data = sw && sw._data;
                if (data) for (let i = 0; i < CHAR_AT.length; i++) if (data[CHAR_AT[i][0]]) return CHAR_AT[i][1];
            }
        } catch (e) { /* the slot is still listed */ }
        const ch = info && info.characters && info.characters[0];
        return (ch && ch[0]) || '';
    }
    function saveList() {
        let info = [];
        try { info = DataManager.loadGlobalInfo() || []; } catch (e) { return '(could not be read)'; }
        const rows = [];
        for (let slot = 1; slot < info.length; slot++) {
            const i = info[slot];
            if (!i) continue;
            rows.push('slot ' + slot + ', run ' + (i.coopRun || '') + ', stamp ' + (i.coopStamp || 0) + ', character ' + characterOf(slot, i));
        }
        return rows.join('; ') || '(none)';
    }
    // What the page knows while the line is down: the close is not written into the log until the socket is back (11/22).
    function gameStateLines() {
        const w = Coop.world || {};
        const d = Coop._drop;
        const down = d && d.at ? ((Date.now() - d.at) / 1000).toFixed(1) : '0';
        const connection = 'connection: refused ' + (Coop.refused ? String(Coop.refused) : 'no') + ', connected ' + (Coop.connected ? 'yes' : 'no')
            + (d ? ', closed ' + (d.code || 0) + ', down ' + down + 's, hostdown ' + (d.hostdown ? 'yes' : 'no') : ', drop none');
        const world = 'world: live ' + !!w.live + ', entering ' + !!w._entering + ', hostWait ' + (w.hostWait || 'none') + ', waiting ' + !!w.waiting + ', otherRun ' + !!w.otherRun;
        return [connection, world, 'saves: ' + saveList(), 'last error: ' + (Coop._scriptError || 'none')].join('\n');
    }

    // Versions, this PC's logs (from the server, keys taken out) and what the
    // game is doing, on the clipboard to paste into a bug report.
    function bugReport() {
        const scene = SceneManager._scene;
        const here = [
            'scene: ' + (scene ? scene.constructor.name : '?') + (window.$gameMap && $gameMap.mapId() ? ', map ' + $gameMap.mapId() + ' at ' + $gamePlayer.x + ',' + $gamePlayer.y : ''),
            'this player: ' + (Coop.name || '(no name)') + (window.$gameParty && $gameParty._actors ? ', party ' + $gameParty._actors.join(',') : '') + (Coop.dead ? ', dead' : ''),
            'others: ' + Array.from(Coop.peers.values()).map((p) => p.name + ' (' + p.st + (p.m ? ' map ' + p.m : '') + ')').join(', '),
            gameStateLines(),
            'browser: ' + navigator.userAgent,
            '', '--- this game (end) ---', Coop.log.slice(-120).join('\n'),
        ].join('\n');
        const unread = 'The server log could not be read. Send server-*.log and launcher.log from your FearAndHungerTogether data folder.';
        const finish = (server, said) => {
            const text = (server + '\n\n' + here).replace(/([?&]k=)[0-9a-zA-Z]+/g, '$1(key)');
            return writeClipboard(text).then(() => said, () => said === unread ? unread : 'Could not copy. The logs are in your FearAndHungerTogether data folder.');
        };
        return fetch('coop/app/report', { headers: { 'x-fh-app': '1' } }).then((r) => {
            if (!r.ok) throw new Error('unread');
            return r.text();
        }).then(
            (server) => finish(server, 'Bug report copied. Paste it into your message about the bug.'),
            () => finish('(the server log could not be read)', unread)
        );
    }
    function writeClipboard(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text).catch(() => fallback());
        return fallback();
        function fallback() {
            const area = document.createElement('textarea');
            area.value = text;
            area.style.cssText = 'position:fixed;left:-9999px;top:0;';
            document.body.appendChild(area);
            area.select();
            const ok = document.execCommand('copy');
            area.remove();
            return ok ? Promise.resolve() : Promise.reject(new Error('copy refused'));
        }
    }
    // In the middle of a game: Ctrl+Shift+B.
    window.addEventListener('keydown', function (e) {
        if (!(e.ctrlKey && e.shiftKey && e.code === 'KeyB') || e.repeat) return;
        e.preventDefault();
        bugReport().then((said) => Coop.toast(said, 6000));
    });
    Coop.bugReport = bugReport;

    const onTitle = () => SceneManager._scene instanceof Scene_Title;

    // App state pushed over the local WS (no HTTP polling). A clicked fhtogether:// link
    // or a dropped tunnel arrives here as soon as server.js broadcasts it.
    let offered = 0;
    let warnedOffer = 0; // the link a toast already pointed at the title for
    let dropSeen = null; // null until the first answer: a drop from before this page loaded is old news
    function checkOffer(s) {
        if (!window.SceneManager || !SceneManager._scene || SceneManager._scene instanceof Scene_Boot) return;
        if (!s || !s.offer || s.offerAt === offered) return;
        // Not taken yet: back at the title, Together opens with the link in.
        if (!onTitle()) {
            if (warnedOffer !== s.offerAt) { warnedOffer = s.offerAt; Coop.toast('A link to join a friend arrived. Go back to the title screen to join.', 8000); }
            return;
        }
        offered = s.offerAt;
        if (s.mode === 'joined') {
            if (s.joined === s.offer) return;
            open(false);
            feedback('rules');
            why.textContent = 'A new invite arrived. Leave your current game first, then paste it to join.';
            return;
        }
        // Focus Join, not the hosting button: A or Enter would otherwise start hosting (11/22).
        open(true);
        joinField.value = s.offer;
        syncJoin();
        feedback('rules');
        why.textContent = 'Press Join to play in your friend\'s game.';
    }
    function applyAppState(s) {
        if (!s) return;
        const wasRelay = state.relay;
        state = s;
        if (box.classList.contains('open') && !busy) show(s);
        // The tunnel or code was slow to publish, and works now.
        if (copyWhenReady && s.mode === 'online' && s.ready) {
            copyWhenReady = false;
            const copied = s.code ? 'Room code copied. Send it to your friends.' : 'Link copied. Send it to your friends.';
            const ready = s.code ? 'Your room code is ready. Select Copy code.' : 'Your link is ready. Select Copy link.';
            const readyToast = s.code ? 'Your room code is ready. Open Together and select Copy code.' : 'Your link is ready. Open Together and select Copy link.';
            writeClipboard(s.link || s.code).then(
                () => { feedback('join'); why.textContent = copied; Coop.toast(copied, 8000); },
                () => { feedback('join'); why.textContent = ready; Coop.toast(readyToast, 10000); }
            );
        }
        if (s.mode !== 'online') copyWhenReady = false;
        // The tunnel dropped: the link friends have is dead, and only the host can make a new one.
        if (s.droppedAt !== dropSeen) {
            if (dropSeen !== null && s.droppedAt && s.mode === 'local') {
                entering = '';
                const said = wasRelay ? 'Your room disconnected. Create a new room code and send it to your friends.' :
                    'Your link stopped working. Create a new invite and send it to your friends.';
                Coop.toast(said, 15000);
                if (box.classList.contains('open')) { feedback('join'); why.classList.add('bad'); why.textContent = said; }
            }
            dropSeen = s.droppedAt;
        }
        checkOffer(s);
    }
    Coop.on('appstate', function (msg) { applyAppState(msg && msg.state); });
    if (Coop.lastAppState) applyAppState(Coop.lastAppState);
    api('').then(applyAppState).catch(function () {});

    function copy(text, said) {
        if (!text) return;
        const done = (message) => { if (state.link === text) why.textContent = message; };
        writeClipboard(text).then(() => done(said), () => done('Could not copy. Select the invite and copy it manually.'));
    }

    function open(focusJoin) {
        entering = '';
        why.textContent = '';
        feedback('rules');
        backup(false);
        box.classList.add('open');
        box.scrollTop = 0;
        Input.clear();
        show(state); // the last known state at once, then the server's answer
        api('').then(applyAppState).catch(() => {});
        // A link that just arrived asks them to Join. The first big button starts hosting (11/22).
        setTimeout(() => { const joinBtn = $('[data-do=join]'); const b = focusJoin && joinBtn && !joinBtn.closest('[hidden]') ? joinBtn : box.querySelector('button.big:not([hidden])'); if (b) b.focus(); }, 0);
    }
    function close() {
        entering = '';
        box.classList.remove('open');
        if (document.activeElement) document.activeElement.blur();
        Input.clear();
        const scene = SceneManager._scene;
        const menu = scene instanceof Scene_Title && scene._commandWindow;
        if (menu && menu.visible && !(Coop.lobby && Coop.lobby.isOpen && Coop.lobby.isOpen())) menu.activate();
    }
    Coop.together = { open, close, isOpen: () => box.classList.contains('open'), act, lobbyReady, writeClipboard };

    box.addEventListener('click', function (e) {
        const b = e.target.closest('button');
        if (b) act(b.getAttribute('data-do'));
    });
    // Keys typed here never reach the game.
    for (const type of ['keydown', 'keyup', 'keypress']) {
        box.addEventListener(type, function (e) {
            e.stopPropagation();
            if (type !== 'keydown') return;
            const el = document.activeElement;
            if (e.key === 'Escape') close();
            else if (e.key === 'Enter' && !e.isComposing && el === $('[data-field=name]')) el.blur();
            else if (e.key === 'Enter' && el && el.getAttribute('data-field') === 'join') act('join');
        });
    }
    // A partner's arrival or refusal is said here too while the panel is open.
    Coop.on('partnernote', function (msg) { if (box.classList.contains('open')) why.textContent = String(msg.text || ''); });

    // The title menu: New Game, Continue, Together.
    const _makeList = Window_TitleCommand.prototype.makeCommandList;
    Window_TitleCommand.prototype.makeCommandList = function () {
        _makeList.call(this);
        this.addCommand('Together', 'together');
    };
    const _createCommand = Scene_Title.prototype.createCommandWindow;
    Scene_Title.prototype.createCommandWindow = function () {
        _createCommand.call(this);
        this._commandWindow.setHandler('together', open);
    };
    const _titleStart = Scene_Title.prototype.start;
    Scene_Title.prototype.start = function () {
        _titleStart.call(this);
        checkOffer(state);
    };
})();
