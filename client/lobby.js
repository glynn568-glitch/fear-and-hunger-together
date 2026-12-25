//=============================================================================
// fh-coop: the lobby modal. With two or more people at the title, the host
// picks a New run or Continue (directly from their saves) and everyone clicks
// one of the four character cards (or brings their save) to claim who they
// come in as. room.js (lobbySay) validates and broadcasts every state change.
//=============================================================================
(function () {
    const World = Coop.world;
    const CHARS = Coop.CHARS;
    const charOfId = Coop.charOfId;
    const charName = Coop.charName;
    const esc = Coop.esc;

    const L = Coop.lobby = {
        on: false, // two or more people here, and a host or a run to join
        run: null, // what the host chose, or the run under way as this player may join it
        host: 0, // the host's player number
        founded: false,
        line: [], // player numbers called in and not in yet
        held: [], // characters kept for someone called whose line dropped
        rows: {}, // player number -> { ready, pick, has, away }
        going: false, // called in: this game is starting
        locked: 0, // the character this game's opening is held to
        own: null, // this player's own save of the run: { slot, char, map, runId, stamp, level }
        mine: null, // the save this player would load: their own of the run, or one of another run
        confirm: null, // a save of another run waiting for one confirmation click
        awayAfter: 300000,
    };

    let mapNames = {};
    fetch('coop/mapnames.json').then((r) => (r.ok ? r.json() : {})).then((names) => { mapNames = names || {}; render(); }).catch(() => {});

    const myRow = () => L.rows[Coop.id] || {};
    const isHost = () => L.host === Coop.id;
    const onTitle = () => SceneManager._scene instanceof Scene_Title;
    const charOf = (row) => (row && (row.pick || row.has)) || 0;
    const nameOf = (id) => (id === Coop.id ? (Coop.name || 'You') : ((Coop.peers.get(id) || {}).name || 'someone'));
    const say = (what, more) => Coop.send(Object.assign({ t: 'lobby', do: what }, more || {}));
    const place = (map) => (mapNames[map] ? ' \u00b7 ' + mapNames[map] : (map === 73 ? ' \u00b7 Intro' : ''));

    //--- DOM shell -------------------------------------------------------------
    const box = document.createElement('div');
    box.id = 'coop-lobby';
    box.className = 'coop-modal';
    box.innerHTML = ''
        + '<div class="lob-top">'
        + '  <h2>Fear &amp; Hunger Together</h2>'
        + '  <div class="lob-top-acts">'
        + '    <span class="lob-code" data-field="code" hidden></span>'
        + '    <button data-do="copy" hidden>Copy</button>'
        + '    <button data-do="together">Together</button>'
        + '    <button data-do="leave" hidden>Leave</button>'
        + '  </div>'
        + '</div>'
        + '<div class="lob-run" data-part="run"></div>'
        + '<div class="lob-grid" data-part="grid"></div>'
        + '<div class="lob-foot">'
        + '  <div class="lob-why" data-field="why"></div>'
        + '  <div class="lob-acts" data-part="acts"></div>'
        + '</div>';
    (document.body ? Promise.resolve() : new Promise((r) => window.addEventListener('DOMContentLoaded', r))).then(() => document.body.appendChild(box));
    const $ = (sel) => box.querySelector(sel);

    let lastWhy = '';
    function setWhy(text) {
        lastWhy = text || '';
        const el = $('[data-field=why]');
        if (el) el.textContent = lastWhy;
    }

    //--- saves -----------------------------------------------------------------
    function readSave(slot) {
        try {
            const c = JsonEx.parse(StorageManager.load(slot));
            const sw = c.switches._data;
            const char = CHARS.find((ch) => sw[ch.id]);
            const lead = c.party && c.party._actors && c.actors && c.actors._data ? c.actors._data[c.party._actors[0]] : null;
            return { slot, char: char ? char.id : 0, map: c.map._mapId, runId: (c.coop && c.coop.runId) || '', stamp: (c.coop && c.coop.stamp) || 0, level: (lead && lead._level) || 0, dead: !!(c.coop && c.coop.dead) };
        } catch (e) { return null; }
    }

    function saveOf(run) {
        if (!run || run.kind !== 'save' || !run.runId || !Coop.name) return null;
        const slots = World.slotsOf(run.runId);
        let stamp = slots[run.stamp] ? run.stamp : 0;
        if (!stamp) for (const s of Object.keys(slots).map(Number)) if (s < run.stamp && s > stamp) stamp = s;
        return stamp ? readSave(slots[stamp]) : null;
    }

    let othersKey = '', othersList = [];
    function otherSaves() {
        const runId = (L.run && L.run.runId) || '';
        const info = DataManager.loadGlobalInfo() || [];
        const key = runId + '|' + Coop.name + '|' + info.map((i) => (i ? i.timestamp || 1 : 0)).join(',');
        if (key === othersKey) return othersList;
        othersKey = key;
        const best = {};
        info.forEach((i, slot) => {
            if (!i || !slot || (runId && i.coopRun === runId)) return;
            const save = readSave(slot);
            if (!save || !save.char || save.dead) return;
            const at = i.timestamp || 0;
            if (!best[save.char] || at > best[save.char].at) best[save.char] = Object.assign(save, { other: true, at });
        });
        othersList = CHARS.map((c) => best[c.id]).filter(Boolean);
        return othersList;
    }

    let hostSavesKey = '', hostSavesList = [];
    function hostSaves() {
        const info = DataManager.loadGlobalInfo() || [];
        const key = Coop.name + '|' + info.map((i) => (i ? (i.timestamp || 1) + ':' + (i.playtime || '') : 0)).join(',');
        if (key === hostSavesKey) return hostSavesList;
        hostSavesKey = key;
        const list = [];
        info.forEach((i, slot) => {
            if (!i || !slot) return;
            const save = readSave(slot);
            const meta = { at: i.timestamp || 0, playtime: i.playtime || '' };
            if (!save || !save.char) list.push(Object.assign({ slot, char: 0, map: 0, runId: '', stamp: 0, level: 0 }, meta));
            else list.push(Object.assign(save, meta));
        });
        list.sort((a, b) => (b.at || 0) - (a.at || 0) || a.slot - b.slot);
        hostSavesList = list;
        return hostSavesList;
    }

    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    function formatSaveTime(at) {
        if (!at) return '';
        const d = new Date(at);
        if (isNaN(d.getTime())) return '';
        const now = new Date();
        const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
        const hh = d.getHours();
        const clock = ((hh % 12) || 12) + ':' + String(d.getMinutes()).padStart(2, '0') + ' ' + (hh >= 12 ? 'PM' : 'AM');
        return sameDay ? clock : MONTHS[d.getMonth()] + ' ' + d.getDate() + ', ' + clock;
    }

    //--- the room's word -------------------------------------------------------
    let runKey = '';
    let heardKey = '';
    let pendingStart = null;
    function heard(msg) {
        const said = JSON.stringify([msg.on, msg.run, msg.host, msg.founded, msg.line, msg.held, msg.rows]);
        if (said !== heardKey) {
            heardKey = said;
            const rows = Object.keys(msg.rows || {}).map((id) => {
                const r = msg.rows[id];
                return id + ':' + [r.pick && 'pick ' + charName(r.pick), r.has && 'has ' + charName(r.has), r.ready && 'ready', r.away && 'away'].filter(Boolean).join(' ');
            }).join(', ');
            Coop.note('lobby: ' + (msg.on ? 'on' : 'off') + ', host ' + (msg.host || 0) + ', run ' + (msg.run ? msg.run.kind + (msg.run.runId ? ' ' + msg.run.runId : '') : 'none')
                + (msg.founded ? ', under way' : '') + (msg.line && msg.line.length ? ', called ' + msg.line.join('/') : '')
                + (msg.held && msg.held.length ? ', held ' + msg.held.map(charName).join('/') : '') + '; rows ' + rows);
        }
        L.on = !!msg.on;
        L.run = msg.run || null;
        L.host = msg.host || 0;
        L.founded = !!msg.founded;
        L.line = msg.line || [];
        L.held = msg.held || [];
        L.rows = msg.rows || {};
        const key = L.run ? [L.run.kind, L.run.runId, L.run.stamp, Coop.name].join('|') : '';
        if (key !== runKey) {
            runKey = key;
            if (!(isHost() && L.run && L.run.kind === 'save' && L.mine && L.mine.runId === L.run.runId && L.mine.stamp === L.run.stamp)) L.mine = saveOf(L.run);
            L.own = L.mine;
            L.confirm = null;
        }
        const has = L.mine ? L.mine.char : 0;
        if (L.on && L.rows[Coop.id] && (L.rows[Coop.id].has || 0) !== has) say('has', { has });
        if (L.going && !World.live && !L.founded && !L.line.length) {
            L.going = false;
            L.locked = 0;
            pendingStart = null;
            World.hostWait = '';
            clearTimeout(World._hostTimer);
            if (!onTitle() || SceneManager.isSceneChanging()) { World._bounce = true; if (Coop.toast) Coop.toast('The start was called off. Back to the title.', 6000); }
        }
        if (!L.on) L.confirm = null;
        render();
    }
    Coop.on('lobby', heard);
    Coop.on('lobbyno', function (msg) {
        Coop.note('lobby: ' + msg.do + ' refused: ' + msg.why);
        setWhy(msg.why || '');
        if (Coop.toast) Coop.toast(String(msg.why || ''), 7000);
    });
    Coop.on('offline', function () { L.on = false; L.rows = {}; L.line = []; L.held = []; pendingStart = null; runKey = ''; render(); });
    Coop.on('entered', function () { L.going = false; pendingStart = null; close(); });
    for (const t of ['worldbusy', 'worldclash', 'worldstale', 'worldwhen']) Coop.on(t, function () { L.going = false; pendingStart = null; render(); });
    Coop.on('go', function (msg) {
        // The host can found the run before the next title tick. That refreshes
        // the suggested save, but must not replace the slot this player chose.
        const pick = msg.pick == null ? myRow().pick : Number(msg.pick);
        const slot = !pick && L.mine && (!msg.has || msg.has === L.mine.char) ? L.mine.slot : 0;
        pendingStart = { pick, slot };
        L.going = true;
        render();
    });
    for (const t of ['rules', 'nameok', 'decides', 'online', 'appstate', 'peers', 'peerjoin', 'peerleft']) Coop.on(t, render);

    //--- starting the game the lobby settled on --------------------------------
    function begin(scene) {
        const { pick, slot } = pendingStart;
        pendingStart = null;
        if (Coop.together && Coop.together.isOpen()) Coop.together.close();
        close();
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        if (pick) {
            L.locked = pick;
            scene.commandNewGame();
            return;
        }
        if (slot && DataManager.isThisGameFile(slot)) {
            L.autoLoad = slot;
            scene.commandContinue();
            return;
        }
        L.going = false;
        say('leave');
        if (Coop.toast) Coop.toast('Your save of this run could not be found. Pick a character to come in as.', 8000);
    }

    const _loadStart = Scene_Load.prototype.start;
    Scene_Load.prototype.start = function () {
        _loadStart.call(this);
        if (!L.autoLoad) return;
        const slot = L.autoLoad;
        L.autoLoad = 0;
        this._listWindow.select(slot - 1);
        this.onSavefileOk();
    };

    const _loadOk = Scene_Load.prototype.onSavefileOk;
    Scene_Load.prototype.onSavefileOk = function () {
        if (!L.choosing) return _loadOk.call(this);
        const slot = this.savefileId();
        const save = DataManager.isThisGameFile(slot) ? readSave(slot) : null;
        if (!save || !save.char) {
            const why = save ? 'That save has no character in it yet. Pick another.' : 'That save could not be read. Pick another.';
            SoundManager.playBuzzer();
            Coop.note('lobby: save ' + slot + ' refused: ' + why);
            if (Coop.toast) Coop.toast(why, 6000);
            this.activateListWindow();
            return;
        }
        L.choosing = false;
        L.mine = save;
        SoundManager.playOk();
        say('run', { run: { kind: 'save', runId: save.runId, stamp: save.stamp, map: save.map }, has: save.char });
        this.popScene();
    };
    const _loadTerminate = Scene_Load.prototype.terminate;
    Scene_Load.prototype.terminate = function () {
        _loadTerminate.call(this);
        L.choosing = false;
    };

    //--- the opening, held to the character picked in the lobby ----------------
    function picking() {
        return L.locked && window.$gameMap && $gameMap.mapId() === 10 && $gameSwitches.value(296) && !$gameSwitches.value(214)
            && SceneManager._scene instanceof Scene_Map;
    }
    for (const fn of ['isPressed', 'isTriggered', 'isRepeated']) {
        const orig = Input[fn];
        Input[fn] = function (name) {
            if (picking()) {
                const shown = $gameVariables.value(9) === charOfId(L.locked).picker;
                if (name === 'left') return false;
                if (name === 'right') return !shown;
                if (name === 'ok') return shown;
            }
            return orig.call(this, name);
        };
    }
    const _setSwitch = Game_Switches.prototype.setValue;
    Game_Switches.prototype.setValue = function (id, value) {
        if (id === 214 && value && L.locked && window.$gameMap && $gameMap.mapId() === 10) {
            for (const c of CHARS) this._data[c.chosen] = c.id === L.locked;
        }
        _setSwitch.call(this, id, value);
        if (L.locked && value && charOfId(id)) L.locked = 0;
    };

    //--- state helpers ---------------------------------------------------------
    function takenBy(id) {
        for (const key in L.rows) if (Number(key) !== Coop.id && charOf(L.rows[key]) === id) return nameOf(Number(key));
        for (const p of Coop.others()) if (p.st && p.st !== 'title' && p.ini && p.ini.indexOf(id) >= 0) return p.name;
        if (L.held.indexOf(id) >= 0) return 'on the way in';
        return '';
    }
    function clashName() {
        const mine = charOf(myRow());
        if (!mine) return '';
        if (L.held.indexOf(mine) >= 0) return charName(mine);
        for (const key in L.rows) {
            const row = L.rows[key];
            if (Number(key) !== Coop.id && charOf(row) === mine && (row.ready || Number(key) === L.host || L.line.indexOf(Number(key)) >= 0)) return charName(mine);
        }
        for (const p of Coop.others()) if (p.st && p.st !== 'title' && p.ini && p.ini.indexOf(mine) >= 0) return charName(mine);
        return '';
    }
    function waitingOn() {
        const out = [];
        for (const p of Coop.others()) {
            const row = L.rows[p.id];
            if (!row || p.id === L.host) continue;
            if ((p.st || 'title') !== 'title' || p.up || row.away) continue;
            if (!row.ready) out.push(p.name);
        }
        return out;
    }
    function inRunNames() {
        return Coop.others().filter((p) => p.st && p.st !== 'title').map((p) => p.name);
    }

    function saveWords(save) {
        const source = save.other ? (save.runId ? 'Other run' : 'Solo save')
            : L.run && save.stamp === L.run.stamp ? 'Your save from this run' : 'Earlier save from this run';
        return source + ' · Slot ' + save.slot;
    }
    const playSave = (save) => 'Play as ' + charName(save.char) + (save.level ? ' · Lv ' + save.level : '');
    const bringSave = (save) => (save.runId ? 'Other run' : 'Solo save') + ' · Slot ' + save.slot + (save.level ? ' · Lv ' + save.level : '');

    //--- rendering -------------------------------------------------------------
    function renderTop() {
        const app = Coop.lastAppState || {};
        const codeEl = $('[data-field=code]');
        const copyBtn = $('[data-do=copy]');
        const leaveBtn = $('[data-do=leave]');
        const banner = app.code || (app.mode === 'online' && app.ready ? app.link : '');
        if (codeEl) {
            codeEl.hidden = !banner;
            codeEl.textContent = banner || '';
        }
        if (copyBtn) copyBtn.hidden = !(app.mode === 'online' && app.ready && (app.link || app.code));
        if (leaveBtn) leaveBtn.hidden = app.mode !== 'joined';
    }

    let lastRunHtml = '';
    function renderRun() {
        const el = $('[data-part=run]');
        if (!el) return;
        const mine = Coop.canEditRules ? Coop.canEditRules() : !!Coop.decides;
        const lootOn = mine ? !!ConfigManager.coopLoot : !!(Coop.rules && Coop.rules.loot);
        const balOn = mine ? !!ConfigManager.coopBalance : !!(Coop.rules && Coop.rules.balance);
        const hexOn = mine ? !!ConfigManager.coopHexen : !!(Coop.rules && Coop.rules.hexen);
        const rules = [['loot', 'Instanced loot', lootOn], ['balance', 'Balance changes', balOn], ['hexen', 'Hexen anywhere', hexOn]];
        const rulesHtml = '<div class="lob-rules">' + rules.map(([key, label, on]) => mine
            ? '<label><input type="checkbox" data-rule="' + key + '"' + (on ? ' checked' : '') + '> ' + label + '</label>'
            : '<span>' + label + ' <b>' + (on ? 'on' : 'off') + '</b></span>').join('') + '</div>';

        let html;
        if (!isHost() || L.founded) {
            const active = L.founded ? inRunNames() : [];
            const summary = !L.run
                ? 'Waiting for ' + esc(nameOf(L.host)) + ' to choose a run...'
                : L.founded
                    ? 'Run under way' + (active.length ? ' (' + esc(active.join(', ')) + ' still in)' : '') + (L.run.kind === 'save' ? ' \u00b7 Continue' + esc(place(L.run.map)) : '')
                    : esc(nameOf(L.host)) + ' chose ' + (L.run.kind === 'new' ? 'New run' : 'Continue' + esc(place(L.run.map)));
            html = '<div>' + summary + '</div>' + (L.run ? rulesHtml : '');
        } else {
            const saves = hostSaves();
            const isNew = L.run && L.run.kind === 'new';
            let savesHtml = '<button data-run="new"' + (isNew ? ' class="on"' : '') + '>New run</button>';
            for (let idx = 0; idx < saves.length; idx++) {
                const s = saves[idx];
                const active = L.run && L.run.kind === 'save' && L.mine && L.mine.slot === s.slot;
                const latest = idx === 0 && s.at > 0;
                const main = s.char ? (charName(s.char) + place(s.map) + (s.level ? ' \u00b7 Lv ' + s.level : '')) : 'Save';
                const parts = ['Slot ' + s.slot];
                if (s.playtime) parts.push(s.playtime);
                const when = formatSaveTime(s.at);
                if (when) parts.push(when);
                savesHtml += '<button data-save-slot="' + s.slot + '"' + (active ? ' class="on"' : '') + '>'
                    + (latest ? '<span class="save-latest">Latest</span> ' : '')
                    + '<span class="save-main">' + esc(main) + '</span>'
                    + '<span class="save-meta">' + esc(parts.join(' \u00b7 ')) + '</span>'
                    + '</button>';
            }
            html = '<div>Choose a run</div><div class="lob-saves">' + savesHtml + '</div>' + rulesHtml;
        }
        if (html !== lastRunHtml) {
            lastRunHtml = html;
            el.innerHTML = html;
        }
    }

    let lastGridHtml = '';
    function renderGrid() {
        const grid = $('[data-part=grid]');
        if (!grid) return;
        const me = myRow();
        const myChar = charOf(me);
        const hostLockedToSave = isHost() && L.run && L.run.kind === 'save' && !L.founded;
        const hostReturn = isHost() && L.founded && myChar && Coop.resumeLabel && Coop.resumeLabel();
        const otherByChar = {};
        if (L.run && !isHost()) {
            for (const o of otherSaves()) otherByChar[o.char] = o;
        }

        let html = '';
        for (const ch of CHARS) {
            const taken = takenBy(ch.id);
            const isMine = myChar === ch.id;
            const fresh = L.confirm && L.confirm.fresh === ch.id ? 'Confirm new' : 'Join as New';
            const cls = 'coop-card' + (isMine ? ' mine' : taken ? ' taken' : '');
            const own = L.own && L.own.char === ch.id ? L.own : null;
            let badge = own ? saveWords(own) : 'Available';
            if (isMine && hostReturn) {
                badge = 'Your character';
            } else if (isMine) {
                badge = me.pick ? 'New character' : L.mine ? saveWords(L.mine) : 'Your pick';
                if (!isHost() && me.ready) badge = 'Ready · ' + badge;
            } else if (taken) {
                badge = 'Taken by ' + taken;
            } else if (hostLockedToSave) {
                badge = 'Available to friends';
            }

            // Mouse, Tab and D-pad all use the first available action on the card.
            let matching = '', acts = '';
            if (!taken) {
                if (isHost()) {
                    if (L.founded) {
                        if (isMine && hostReturn) acts += '<button class="big" data-card-act="resume" data-char="' + ch.id + '">Resume</button>';
                        else if (isMine) acts += '<button class="big" data-card-act="rejoin" data-char="' + ch.id + '">Rejoin</button>';
                        else if (!myChar) {
                            acts += '<button class="big" data-card-act="join" data-char="' + ch.id + '">' + fresh + '</button>';
                            if (own) matching = '<button data-card-act="joinown" data-char="' + ch.id + '" data-slot="' + L.own.slot + '">' + esc(playSave(own)) + '</button>';
                        }
                    } else if (!hostLockedToSave) {
                        acts += '<button' + (isMine ? ' class="big"' : '') + ' data-card-act="hostpick" data-char="' + ch.id + '">' + (isMine ? 'Picked' : 'Pick') + '</button>';
                    }
                } else if (L.run) {
                    if (L.founded) {
                        acts += '<button class="big" data-card-act="join" data-char="' + ch.id + '">' + fresh + '</button>';
                        if (own) {
                            matching = '<button class="big" data-card-act="joinown" data-char="' + ch.id + '" data-slot="' + L.own.slot + '">' + esc(playSave(own)) + '</button>';
                        }
                        const other = otherByChar[ch.id];
                        if (other && (!L.own || L.own.slot !== other.slot)) {
                            const confirming = L.confirm && L.confirm.slot === other.slot;
                            acts += '<button data-card-act="joinother" data-char="' + ch.id + '" data-slot="' + other.slot + '">' + esc(confirming ? 'Confirm import' : bringSave(other)) + '</button>';
                        }
                    } else {
                        const ready = isMine && me.ready;
                        acts += '<button' + (ready && me.pick ? ' class="big"' : '') + ' data-card-act="pick" data-char="' + ch.id + '">' + (ready && me.pick ? 'Picked' : (own || otherByChar[ch.id] || L.run.kind === 'save' ? 'Start fresh' : 'Pick')) + '</button>';
                        if (own) {
                            const confirmed = ready && !me.pick && L.mine && L.mine.slot === own.slot;
                            matching = '<button' + (confirmed ? ' class="big"' : '') + ' data-card-act="own" data-char="' + ch.id + '" data-slot="' + own.slot + '">' + esc(playSave(own)) + '</button>';
                        }
                        const other = otherByChar[ch.id];
                        if (other && (!L.own || L.own.slot !== other.slot)) {
                            const confirming = L.confirm && L.confirm.slot === other.slot;
                            acts += '<button data-card-act="other" data-char="' + ch.id + '" data-slot="' + other.slot + '">' + esc(confirming ? 'Confirm import' : bringSave(other)) + '</button>';
                        }
                    }
                }
            }

            html += '<div class="' + cls + '" data-char="' + ch.id + '">'
                + '<div class="card-head"><span class="card-name">' + esc(ch.name) + '</span><span class="card-role">' + esc(ch.role) + '</span></div>'
                + '<div class="card-badge">' + esc(badge) + '</div>'
                + '<div class="card-acts">' + matching + acts + '</div>'
                + '</div>';
        }
        if (html !== lastGridHtml) {
            lastGridHtml = html;
            // The confirmation replaces the whole grid. Keep focus only if the
            // exact action still exists. Never move it to a different character.
            const active = grid.contains(document.activeElement) ? document.activeElement.dataset : null;
            grid.innerHTML = html;
            if (active && active.cardAct) {
                const same = Array.from(grid.querySelectorAll('button')).find(({ dataset: d }) =>
                    d.cardAct === active.cardAct && d.char === active.char && d.slot === active.slot);
                if (same) same.focus();
            }
        }
    }

    let lastActsHtml = '';
    function renderFoot() {
        const acts = $('[data-part=acts]');
        if (!acts) return;
        const me = myRow();
        const myChar = charOf(me);
        const wait = L.run && !L.founded ? waitingOn() : [];
        const resume = L.founded && Coop.resumeLabel && Coop.resumeLabel();
        let html = resume ? '<button class="big" data-do="resume">' + esc(resume) + ' (' + Coop.keyName('R') + ')</button>' : '';
        if (isHost()) {
            if (L.founded) {
                if (myChar && !resume) html += '<button class="big" data-do="joinrun">Rejoin run</button>';
            } else {
                const canStart = !!L.run && !!myChar && !wait.length;
                html += '<button class="big" data-do="start"' + (canStart ? '' : ' disabled') + '>Start' + (wait.length ? ' (waiting on ' + esc(wait.join(', ')) + ')' : '') + '</button>';
            }
        } else if (!L.founded && me.ready) {
            html += '<button data-do="unready">Unready</button>';
        }
        if (html !== lastActsHtml) {
            lastActsHtml = html;
            acts.innerHTML = html;
        }

        const clash = clashName();
        const whyEl = $('[data-field=why]');
        if (whyEl) {
            if (clash) whyEl.textContent = clash + ' is already taken. Pick another character.';
            else if (lastWhy) whyEl.textContent = lastWhy;
            else if (resume) whyEl.textContent = 'Resume keeps your current character. Join as New starts over.';
            else if (L.founded) {
                const active = inRunNames();
                const who = active.length ? active.join(', ') : 'Another player';
                whyEl.textContent = isHost()
                    ? who + ' is still in the run. To load a save or start over, everyone must return to the title screen \u2014 or pick a character to rejoin.'
                    : 'Run is already in progress (' + who + ' still in). Pick an available character to join, or have everyone return to the title to load a save.';
            }
            else if (!isHost() && !L.run) whyEl.textContent = 'You can pick a character once the host chooses a run.';
            else if (!isHost() && me.ready) whyEl.textContent = 'Waiting for ' + nameOf(L.host) + ' to start.';
            else if (!isHost()) whyEl.textContent = 'Choose a character to tell the host you\'re ready.';
            else if (!L.run) whyEl.textContent = 'Pick a character for a new run or choose a save above.';
            else if (!myChar) whyEl.textContent = 'Pick your character.';
            else if (wait.length) whyEl.textContent = 'Waiting on ' + wait.join(', ') + ' to pick.';
            else whyEl.textContent = 'Everyone is ready.';
        }
    }

    let lastModalNote = '';
    function render() {
        // Everyone receives lobby messages. Only the open modal needs save
        // previews, which can require synchronous reads from the host.
        if (!box.classList.contains('open')) { lastModalNote = ''; return; }
        renderTop();
        renderRun();
        renderGrid();
        renderFoot();
        if (L.on) {
            const summary = Array.from(box.querySelectorAll('.coop-card')).map((c) => {
                const name = (c.querySelector('.card-name') || {}).textContent || '';
                const badge = (c.querySelector('.card-badge') || {}).textContent || '';
                const acts = Array.from(c.querySelectorAll('.card-acts button')).map((b) => b.textContent).join('/');
                return name + '[' + badge + (acts ? ': ' + acts : '') + ']';
            }).join(' | ');
            if (summary !== lastModalNote) {
                lastModalNote = summary;
                Coop.note('lobby modal: ' + summary);
            }
        } else {
            lastModalNote = '';
        }
    }

    //--- user actions in #coop-lobby -------------------------------------------
    function ensureName() {
        if (Coop.name) return true;
        const corner = document.querySelector('#coop-name input');
        if (corner && corner.value.trim()) Coop.setName(corner.value.trim());
        if (Coop.name) return true;
        setWhy('Type your name first (bottom left).');
        if (Coop.toast) Coop.toast('Type a name first (bottom left).', 4000);
        if (corner) corner.focus();
        return false;
    }

    function claimSlot(pick, save) {
        if (!ensureName()) return;
        setWhy('');
        L.confirm = null;
        if (!isHost() && myRow().ready) say('ready', { on: false });
        if (save) {
            L.mine = save;
            say('claim', { pick: 0, has: save.char, ready: !isHost() });
        } else {
            L.mine = L.own;
            say('claim', { pick: pick, has: 0, ready: !isHost() });
        }
    }

    box.addEventListener('change', function (e) {
        const rule = e.target.getAttribute && e.target.getAttribute('data-rule');
        if (!rule) return;
        if (!(Coop.canEditRules ? Coop.canEditRules() : Coop.decides)) return;
        if (rule === 'loot') ConfigManager.coopLoot = e.target.checked;
        if (rule === 'balance') ConfigManager.coopBalance = e.target.checked;
        if (rule === 'hexen') ConfigManager.coopHexen = e.target.checked;
        ConfigManager.save();
        renderRun();
    });

    box.addEventListener('click', function (e) {
        touched();
        if (Coop.resuming || SceneManager.isSceneChanging()) return;
        const b = e.target.closest('button');
        if (!b) {
            const card = e.target.closest('.coop-card');
            if (!card || card.classList.contains('taken')) return;
            const firstBtn = card.querySelector('.card-acts button:not(:disabled)');
            if (firstBtn) firstBtn.click();
            return;
        }

        const runAct = b.getAttribute('data-run');
        if (runAct === 'new') {
            setWhy('');
            L.confirm = null;
            const me = myRow();
            const myPick = me.pick || (L.mine && L.mine.char) || (CHARS.find((c) => !takenBy(c.id)) || CHARS[0]).id;
            say('run', { run: { kind: 'new' }, pick: myPick });
            return;
        }

        const saveSlot = b.getAttribute('data-save-slot');
        if (saveSlot) {
            setWhy('');
            L.confirm = null;
            const save = DataManager.isThisGameFile(Number(saveSlot)) ? readSave(Number(saveSlot)) : null;
            if (!save || !save.char) {
                const why = save ? 'That save has no character in it yet. Pick another.' : 'That save could not be read. Pick another.';
                if (window.SoundManager) SoundManager.playBuzzer();
                Coop.note('lobby: save ' + saveSlot + ' refused: ' + why);
                setWhy(why);
                if (Coop.toast) Coop.toast(why, 6000);
                return;
            }
            L.mine = save;
            say('run', { run: { kind: 'save', runId: save.runId, stamp: save.stamp, map: save.map }, has: save.char });
            return;
        }

        const cardAct = b.getAttribute('data-card-act');
        const act = b.getAttribute('data-do');
        // The room retains the host's original pick. Sending join for it starts
        // the opening again. Never fall back to that if a return expires.
        if (cardAct === 'resume' || act === 'resume') {
            Coop.resumeRun();
            return;
        }
        if (cardAct === 'rejoin' || act === 'joinrun') {
            if (!ensureName()) return;
            setWhy('');
            if (Coop.resumeLabel && Coop.resumeLabel()) Coop.resumeRun();
            else say('join');
            return;
        }
        if (cardAct) {
            const charId = Number(b.getAttribute('data-char'));
            if (cardAct === 'hostpick') {
                if (!ensureName()) return;
                setWhy('');
                if (!L.run) say('run', { run: { kind: 'new' }, pick: charId });
                else say('claim', { pick: charId, has: 0, ready: false });
            } else if (cardAct === 'pick') {
                claimSlot(charId, null);
            } else if (cardAct === 'own') {
                const slot = Number(b.getAttribute('data-slot'));
                const save = L.own && L.own.slot === slot ? L.own : readSave(slot);
                if (save) claimSlot(0, save);
            } else if (cardAct === 'other') {
                const slot = Number(b.getAttribute('data-slot'));
                const save = otherSaves().find((o) => o.slot === slot);
                if (!save) return;
                if (!L.confirm || L.confirm.slot !== save.slot) {
                    L.confirm = save;
                    setWhy(charName(save.char) + ' keeps their level, gear, items and wounds. The other run\'s progress stays behind.');
                    renderGrid();
                } else {
                    claimSlot(0, save);
                }
            } else if (cardAct === 'join') {
                if (!ensureName()) return;
                setWhy('');
                if (Coop.resumeLabel && Coop.resumeLabel() && (!L.confirm || L.confirm.fresh !== charId)) {
                    L.confirm = { fresh: charId };
                    setWhy('Confirm new to start over, or Resume to keep your character.');
                    renderGrid();
                    return;
                }
                L.confirm = null;
                say('claim', { pick: charId, join: true });
            } else if (cardAct === 'joinown') {
                if (!ensureName()) return;
                const slot = Number(b.getAttribute('data-slot'));
                const save = L.own && L.own.slot === slot ? L.own : readSave(slot);
                if (!save) return;
                setWhy('');
                L.mine = save;
                say('claim', { pick: 0, has: save.char, join: true });
            } else if (cardAct === 'joinother') {
                if (!ensureName()) return;
                const slot = Number(b.getAttribute('data-slot'));
                const save = otherSaves().find((o) => o.slot === slot);
                if (!save) return;
                if (!L.confirm || L.confirm.slot !== save.slot) {
                    L.confirm = save;
                    setWhy(charName(save.char) + ' keeps their level, gear, items and wounds. The other run\'s progress stays behind.');
                    renderGrid();
                } else {
                    setWhy('');
                    L.confirm = null;
                    L.mine = save;
                    say('claim', { pick: 0, has: save.char, join: true });
                }
            }
            return;
        }

        if (act === 'start') {
            if (!ensureName()) return;
            setWhy('');
            say('start');
        } else if (act === 'unready') {
            setWhy('');
            say('ready', { on: false });
        } else if (act === 'together') {
            if (Coop.together) Coop.together.open();
        } else if (act === 'copy') {
            const app = Coop.lastAppState || {};
            const text = app.link || app.code || '';
            if (text && Coop.together) {
                Coop.together.writeClipboard(text).then(() => Coop.toast('Copied to clipboard.', 2500),
                    () => Coop.toast('Could not copy. Select the invite and copy it manually.', 6000));
            }
        } else if (act === 'leave') {
            if (Coop.together) Coop.together.act('leave');
        }
    });

    for (const type of ['keydown', 'keyup', 'keypress']) {
        box.addEventListener(type, function (e) {
            e.stopPropagation();
            if (type === 'keydown' && e.key === 'Escape' && L.confirm) {
                L.confirm = null;
                setWhy('');
                renderGrid();
            }
        });
    }

    function open() {
        if (!box.classList.contains('open')) {
            box.classList.add('open');
            Input.clear();
        }
        render();
    }
    function close() {
        if (box.classList.contains('open')) {
            if (L.confirm) { L.confirm = null; setWhy(''); }
            box.classList.remove('open');
            if (box.contains(document.activeElement)) document.activeElement.blur();
            Input.clear();
        }
    }
    L.open = open;
    L.close = close;
    L.isOpen = () => box.classList.contains('open');
    L.render = render;

    //--- sync modal + Scene_Title command window & away tracking ---------------
    let lastInput = Date.now();
    let toldAway = false;
    const touched = function () {
        lastInput = Date.now();
        if ((toldAway || myRow().away) && L.on && L.rows[Coop.id]) {
            toldAway = false;
            say('away', { on: false });
        }
    };
    for (const type of ['keydown', 'mousedown', 'touchstart']) document.addEventListener(type, touched, true);

    function syncTitle(scene) {
        // The room broadcasts the line before it sends go. A title update in
        // between must not let Confirm choose Continue instead of the lobby pick.
        const called = L.going || L.line.includes(Coop.id);
        const wantLobby = L.on && !called && !L.choosing;
        const w = scene._commandWindow;
        if (wantLobby) {
            open();
            if (L.rows[Coop.id] && Coop.together) Coop.together.lobbyReady();
        } else close();
        if (!w) return;
        if (wantLobby || called) {
            w.visible = false;
            w.deactivate();
        } else if (!L.choosing) {
            w.visible = true;
            const modalOpen = (Coop.together && Coop.together.isOpen()) || !!document.querySelector('#coop-setup.open');
            if (!modalOpen && w.isOpen() && !w.active && scene.isActive()) w.activate();
        }
    }

    function tick() {
        const scene = SceneManager._scene;
        if (!(scene instanceof Scene_Title)) { close(); return; }
        if (!SceneManager.isCurrentSceneStarted() || SceneManager.isSceneChanging()) return;
        if (pendingStart && Coop.name) { begin(scene); return; }
        if (L.going && !World.live && L.line.indexOf(Coop.id) < 0) L.going = false;
        syncTitle(scene);
        if (Input._latestButton) touched();
        const me = myRow();
        const idle = L.on && !isHost() && !me.ready && Date.now() - lastInput > L.awayAfter;
        if (idle !== toldAway && L.on && L.rows[Coop.id]) { toldAway = idle; say('away', { on: idle }); }
        if (!L.on) toldAway = false;
    }
    setInterval(tick, 100);

    //--- the corner list (shared with client/ui.js) ----------------------------
    Coop.lobbyRows = function () {
        if (!L.on) return null;
        const out = [];
        const people = [{ id: Coop.id, name: Coop.name || 'You', st: 'title', me: true }].concat(Coop.others());
        people.sort((a, b) => (b.id === L.host) - (a.id === L.host) || a.id - b.id);
        for (const p of people) {
            const row = L.rows[p.id];
            const st = p.me ? 'title' : (p.st || 'title');
            let word = '', kind = '';
            if (!row) {
                if (!p.bot) continue;
                word = st !== 'title' && st ? 'in' + place(p.m) : 'AI';
            } else if (st !== 'title') word = 'in' + place(p.m);
            else if (L.line.indexOf(p.id) >= 0 || (!p.me && p.up)) word = 'loading';
            else if (row.away) { word = 'away'; kind = 'dim'; }
            else {
                const char = charOf(row);
                const mine = p.me ? clashName() : '';
                if (mine) { word = mine + ' is taken'; kind = 'bad'; }
                else if (L.founded) { word = 'not in'; kind = 'dim'; }
                else if (p.id === L.host) word = !L.run ? 'choosing the run' : (L.run.kind === 'new' ? 'new run' : 'continuing' + place(L.run.map)) + (char ? ', ' + charName(char) : '');
                else if (!L.run) word = '';
                else if (row.ready) word = charName(char);
                else { word = 'choosing'; kind = 'dim'; }
            }
            out.push('<div class="row' + (kind === 'dim' ? ' dim' : '') + '">' + esc(p.name)
                + (word ? ' <span class="' + (kind === 'bad' ? 'bad' : 'dim') + '">' + esc(word) + '</span>' : '') + '</div>');
        }
        return out;
    };

    if (Coop.lastLobby) heard(Coop.lastLobby);
})();
