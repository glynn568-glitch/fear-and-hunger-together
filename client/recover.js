//=============================================================================
// fh-coop: picking up after a dropped connection. The game only saves at
// beds, so a crashed tab or a closed laptop would cost a player everything
// since the last one, while the world kept every chest they had emptied.
//
// Every half minute, while a player is safely on the map, their own state is
// parked on the host. If they then vanish without saying goodbye, the title
// screen offers to carry on from that point for the next twenty minutes.
//
// Quitting to the title deliberately clears it. A drop while dead or
// fighting carries that consequence into the next session.
//=============================================================================
(function () {
    const EVERY = 30000;
    const PART = 12 * 1024;
    let upload = null;
    let lastSent = 0;
    let offer = null; // { ageSec }
    let atTitle = null; // A voluntary menu exit, only while this same room is still playing.
    let entry = 0;
    const clearReturn = () => { atTitle = null; };
    Coop.tableBusy = () => $gameSwitches.value(1210) || !!(Coop._localEvents && Coop._localEvents.size);
    const _toTitle = Scene_GameEnd.prototype.commandToTitle;
    Scene_GameEnd.prototype.commandToTitle = function () {
        clearReturn();
        if (Coop.world.live && Coop.connected && !Coop.dead && !Coop.battle && !Coop.tableBusy()
            && !$gameMap.isEventRunning() && !$gameMessage.isBusy() && !$gamePlayer.isTransferring()
            && Coop.others().some((p) => !p.bot && p.st && p.st !== 'title')) {
            try {
                const blob = checkpoint();
                atTitle = { blob, name: Coop.name, runId: Coop.world.runId, char: Coop.CHARS.find((c) => $gameSwitches.value(c.id)) };
            } catch (e) { Coop.note('Could not keep the character for rejoining: ' + e.message); }
        }
        _toTitle.call(this);
    };
    function changeEntry() { entry++; upload = null; clearReturn(); }
    Coop.on('runover', function () { changeEntry(); offer = null; });
    Coop.on('offline', function () { changeEntry(); offer = null; Coop.resuming = false; });
    Coop.on('entered', changeEntry);

    function checkpoint() {
        $gameSystem.onBeforeSave();
        const stamp = Coop.world.saveStamp;
        Coop.world.saveStamp = 0;
        try { return JsonEx.stringify(DataManager.makeSaveContents()); } finally { Coop.world.saveStamp = stamp; }
    }

    function safe() {
        return Coop.world.live && !Coop.dead && !Coop.battle && SceneManager._scene instanceof Scene_Map && SceneManager._scene.isActive()
            && !SceneManager.isSceneChanging() && !$gameMap.isEventRunning() && !$gamePlayer.isTransferring() && !$gameMessage.isBusy();
    }

    // Leave room for movement and battle input on a lossy connection. The host
    // invites one more piece at a time. Only parkok means the save reached disk.
    function sendPart() {
        const { gz, n, runId, part } = upload;
        const slice = gz.slice(part, part + PART);
        const more = part + slice.length < gz.length;
        if (more) {
            upload.part += slice.length;
            upload.progress = Date.now();
        } else upload = null;
        Coop.send({ t: 'park', runId, n, part, more, gz: slice });
    }
    Coop.on('parknext', function (msg) {
        if (!upload || msg.from || msg.n !== upload.n || msg.part !== upload.part) return;
        if (!Coop.connected || !Coop.world.live || Coop.world.runId !== upload.runId) { upload = null; return; }
        sendPart();
    });

    // Callers can close the page immediately after this returns, even on a safe map.
    Coop.parkNow = function (anyway) { return park(anyway, false); };
    function park(anyway, routine) {
        // anyway: a dead body sent home. The usual park is map-only, so a drop
        // cannot be used to walk back a death or a fight.
        if (!Coop.connected || !Coop.world.live || Coop.tableBusy()) return 0;
        if (anyway === 'leaving') { if (Coop.dead || Coop.battle || !(SceneManager._scene instanceof Scene_Map)) return 0; }
        else if (anyway ? !Coop.dead : !safe()) return 0;
        // A number on every park, so a send-home can wait until this one is on disk
        // before the title (which is what throws a living body's park away).
        Coop._parkWait = (Coop._parkWait || 0) + 1;
        upload = null;
        if (anyway === true) Coop._parkAck = 0;
        // A transient serialization failure must not stop the map update or
        // retry a full snapshot every frame.
        lastSent = Date.now();
        let json;
        try { json = checkpoint(); }
        catch (e) {
            Coop.emit('parkno', { why: String(e && e.message || e) });
            return 0;
        }
        const n = Coop._parkWait, runId = Coop.world.runId, started = entry;
        // The half-minute park is a whole save: gzipped for a host that takes it, so a far
        // player's moves do not wait seconds behind it (12/18, test/farfriend.js). Only the
        // routine one: a send-home or a dead body goes at once, as the page may close next.
        if (routine && Coop.parkGz && window.CompressionStream && window.FileReader) {
            // Rejoining can keep both the run ID and the last park number.
            const send = (body) => {
                if (entry !== started || Coop._parkWait !== n || !Coop.connected || !Coop.world.live || Coop.world.runId !== runId) return;
                if (Coop.parkParts && body.gz && body.gz.length > PART) {
                    upload = { gz: body.gz, runId, n, part: 0 };
                    sendPart();
                } else Coop.send({ t: 'park', runId, n, ...body });
            };
            gzip64(json).then((gz) => send({ gz }), () => send({ blob: json }));
        } else {
            Coop.send({ t: 'park', runId, blob: json, n });
        }
        return n;
    }
    async function gzip64(text) {
        const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
        return new Response(stream).blob().then((blob) => new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(',') + 1));
            r.onerror = () => reject(r.error);
            r.readAsDataURL(blob);
        }));
    }
    // The host has this park on disk. A dead send-home waits for that before the page closes.
    Coop.on('parkok', function (msg) { if (msg && msg.n && msg.n > (Coop._parkAck || 0)) Coop._parkAck = msg.n; });

    // Right after something changes hands, so the parked state never holds
    // an item its owner has already given away.
    Coop.parkSoon = function () { lastSent = 0; };

    const _mapUpdate = Scene_Map.prototype.update;
    Scene_Map.prototype.update = function () {
        _mapUpdate.call(this);
        const now = Date.now();
        if (lastSent && upload && now - upload.progress < EVERY) return;
        if (now - lastSent > EVERY && !$gamePlayer.isMoving()) park(false, true);
    };

    //--- the offer on the title screen --------------------------------------

    const box = document.createElement('div');
    box.id = 'coop-resume';
    box.style.cssText = 'position:fixed;left:50%;top:9%;transform:translateX(-50%);z-index:56;pointer-events:auto;cursor:pointer;display:none;white-space:nowrap;'
        + 'font:17px Georgia,"Times New Roman",serif;padding:6px 16px;border:1px solid #b08a3c;background:rgba(14,9,8,0.85);color:#f2d28a;';
    (document.body ? Promise.resolve() : new Promise((r) => window.addEventListener('DOMContentLoaded', r))).then(() => document.body.appendChild(box));

    function ask() {
        if (Coop.connected && Coop.name) Coop.send({ t: 'park?' });
    }
    Coop.on('nameok', ask);

    // The page reloaded itself after losing its picture (fixes.js): carry on without asking.
    let gpuBack = null;
    try {
        gpuBack = JSON.parse(sessionStorage.getItem('fhcoop.gpuback') || 'null');
        sessionStorage.removeItem('fhcoop.gpuback');
    } catch (e) { /* no storage: the title offers the park as after any drop */ }
    if (gpuBack && !(Date.now() - gpuBack.at < 120000)) gpuBack = null;

    Coop.on('parked', function (msg) {
        offer = msg.has ? { ageSec: msg.ageSec, name: Coop.name } : null;
        if (Coop.lobby) Coop.lobby.render();
        if (gpuBack && !offer) {
            if (gpuBack.inWorld) {
                const said = 'The graphics reset and nothing was kept. The last bed save is the safe point.';
                Coop.note(said);
                if (Coop.toast) Coop.toast(said, 9000);
            }
            gpuBack = null;
        }
    });

    setInterval(function () {
        const onTitle = SceneManager._scene instanceof Scene_Title;
        // Only for someone who was in the world: one at the title or in the opening keeps the usual offer.
        if (gpuBack && offer && onTitle && !SceneManager.isSceneChanging()) {
            const was = gpuBack.inWorld;
            gpuBack = null;
            if (was) { gpuCarry = true; carryOn(); }
        }
        if (!offer || !onTitle || offer.name !== Coop.name) { box.style.display = 'none'; return; }
        const mins = Math.max(1, Math.round(offer.ageSec / 60));
        const scale = Math.max(1, Math.min(2.4, (Graphics._realScale || 1) * 0.75));
        box.style.fontSize = Math.round(17 * scale) + 'px';
        box.textContent = 'You dropped out ' + (offer.ageSec < 90 ? 'a moment' : mins + ' minutes') + ' ago. Press ' + Coop.keyName('R') + ' to carry on from there. Or click here.';
        box.style.display = '';
    }, 300);

    // Asked afresh on each visit. Cleared on the way out, not on the way in:
    // clearing it here could swallow an answer already on screen, and R with it.
    const _titleStart = Scene_Title.prototype.start;
    Scene_Title.prototype.start = function () {
        _titleStart.call(this);
        ask();
    };
    const _titleEnd = Scene_Title.prototype.terminate;
    Scene_Title.prototype.terminate = function () {
        _titleEnd.call(this);
        offer = null;
        Coop.resuming = false;
        clearReturn();
    };

    Coop.resuming = false;
    let gpuCarry = false;
    function localReturn() {
        const l = Coop.lobby;
        return atTitle && atTitle.name === Coop.name && l && l.founded && l.run && l.run.runId === atTitle.runId ? atTitle : null;
    }
    Coop.resumeLabel = function () {
        const back = localReturn();
        if (back) return 'Resume ' + (back.char ? back.char.name : 'character');
        return offer && offer.name === Coop.name ? 'Resume last position' : '';
    };
    Coop.resumeRun = carryOn;
    function carryOn() {
        if (!(SceneManager._scene instanceof Scene_Title) || SceneManager.isSceneChanging() || !Coop.connected) return;
        if (Coop.lobby && (Coop.lobby.going || Coop.lobby.line.includes(Coop.id))) return;
        const back = localReturn();
        if (back) {
            if (back.char && Coop.others().some((p) => p.st !== 'title' && p.ini && p.ini.includes(back.char.id))) {
                Coop.toast('That character is already in the run.', 4000);
                return;
            }
            restore({ blob: back.blob, local: true });
            return;
        }
        if (!offer || offer.name !== Coop.name) return;
        offer = null;
        Coop.resuming = true;
        box.style.display = 'none';
        Coop.send({ t: 'park!' });
    }
    document.addEventListener('keydown', function (e) {
        if (e.code !== 'KeyR' || e.repeat || e.ctrlKey || e.altKey || e.metaKey || !Coop.resumeLabel()) return;
        if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
        carryOn();
    }, true);
    // The title takes a click. This line did not, so a mouse could only Continue the last bed (11/22).
    box.addEventListener('click', carryOn);

    // The park did not write. Said here, on this PC, not only in the host's log.
    Coop.on('parkno', function (msg) {
        const said = 'Checkpoint failed. Try Resume if available, or Continue from a bed save.';
        Coop.note(said + (msg && msg.why ? ' (' + msg.why + ')' : ''));
        if (Coop.toast) Coop.toast(said, 9000);
    });

    Coop.on('parkdata', restore);
    function restore(msg) {
        const scene = SceneManager._scene;
        if (!(scene instanceof Scene_Title) || SceneManager.isSceneChanging()) return;
        // The AI also requests its own park directly when it comes home.
        if (!Coop.resuming && !(msg && msg.blob)) return;
        Coop.resuming = false;
        if (!msg || !msg.blob) {
            offer = null;
            const said = 'Nothing was kept from that drop. The last bed save is the safe point.';
            Coop.note(said);
            if (Coop.toast) Coop.toast(said, 8000);
            if (Coop.lobby) Coop.lobby.render();
            return;
        }
        try {
            DataManager.createGameObjects();
            Coop.world._nextHow = 'park';
            DataManager.extractSaveContents(JsonEx.parse(msg.blob));
            if (msg.local) clearReturn();
        } catch (e) {
            Coop.world._nextHow = '';
            if (msg.local) clearReturn();
            Coop.note('Could not load the checkpoint: ' + e.message);
            Coop.toast(msg.local ? 'Could not resume your character. Join as New or use Continue.' : 'Checkpoint could not load. Retry Resume or use Continue.', 8000);
            DataManager.setupNewGame();
            if (msg.local && Coop.lobby) Coop.lobby.render();
            if (!Coop.isBot && !msg.local) ask();
            return;
        }
        SoundManager.playLoad();
        scene.fadeOutAll();
        // The same steps the engine takes after loading a save file.
        if ($gameSystem.versionId() !== $dataSystem.versionId) {
            $gamePlayer.reserveTransfer($gameMap.mapId(), $gamePlayer.x, $gamePlayer.y);
            $gamePlayer.requestMapReload();
        }
        SceneManager.goto(Scene_Map);
        $gameSystem.onAfterLoad();
        // Replace the handoff copy only once the restored map is safe to park.
        lastSent = 0;
        let note = '';
        if (msg.droppedAs === 'dead') {
            // They were dead when they vanished, and still are.
            Coop.afterSpectate = function () { SceneManager.goto(Scene_Gameover); };
        } else if (msg.droppedAs === 'owner') {
            // Vanishing from a fight of one's own is not an escape from it.
            const leader = $gameParty.leader();
            if (leader && leader.isAlive()) leader.setHp(1);
            note = 'You dropped out in the middle of your own fight. You come back barely alive.';
        } else if (msg.droppedAs === 'guest') {
            note = 'Carrying on. The fight you were in may have gone on without you.';
        } else {
            note = msg.local ? 'Back in the run.' : 'Carrying on from where you dropped out.';
        }
        if (gpuCarry) note = 'The graphics reset. ' + note;
        gpuCarry = false;
        // Said once the world has answered, so it is not talked over.
        Coop.world._resumeNote = note;
    }
})();
