// Exercise the installed plugins and a real turn. An effect on the target
// doesn't prove the actor sprite played the right motion.
const { startServer, launch, openPlayer, waitFor } = require('./lib');
const { checker } = require('./common');

(async () => {
    const check = checker();
    let server, browser, page;
    try {
        server = await startServer(0, { FH_MIND: 'none' });
        browser = await launch();
        page = await openPlayer(browser, `http://localhost:${server.port}/?name=Ann`, 'Ann');
        await waitFor(page, () => window.SceneManager && SceneManager._scene instanceof Scene_Title
            && window.Coop && Coop.connected, 90000, 'title');
        check('the animation plugin loads without a startup exception', !page.errors.length, page.errors.join(' ').slice(0, 240));
        await page.evaluate(require('./helpers'));
        await page.evaluate(() => T.quickStart(1, 27, 67));
        await waitFor(page, () => T.onMap(), 60000, 'map');
        await page.evaluate(() => { T.settle(); T.begin(); });
        await waitFor(page, () => Coop.world.live, 15000, 'in the world');
        await page.evaluate(() => {
            const actor = $gameParty.leader();
            actor.learnSkill(136);
            actor.recoverAll();
            BattleManager.setup(1, true, true);
            SceneManager.push(Scene_Battle);
        });
        await waitFor(page, () => SceneManager._scene instanceof Scene_Battle && BattleManager._phase === 'input'
            && BattleManager.actor() && BattleManager.actor().battler()?.worldVisible
            && SceneManager._scene._actorCommandWindow.isOpenAndActive(), 30000, 'battle commands');
        const controls = await page.evaluate(() => {
            const actor = BattleManager.actor(), action = new Game_Action(actor);
            const original = actor.performAttack;
            let calls = 0;
            actor.performAttack = function () { calls++; return original.call(this); };
            function count() {
                calls = 0;
                actor.performAction(action);
                return calls;
            }
            action.setAttack();
            const attack = count();
            action.setGuard();
            const guard = count();
            action.setItem(1);
            const item = count();
            action.setSkill(18); // Physical, but outside the configured skill type.
            const physical = count();
            action.setSkill(100); // Configured Special type, no explicit tag.
            const special = count();
            const skill = action.item();
            const meta = skill.meta;
            let excluded;
            try {
                skill.meta = { ...meta, CCPS_weapon: 'false' };
                excluded = count();
            } finally { skill.meta = meta; }
            delete actor.performAttack;
            return { attack, guard, item, physical, special, excluded };
        });
        check('ordinary attacks animate once and guard, items and unselected physical skills stay unchanged',
            controls.attack === 1 && !controls.guard && !controls.item && !controls.physical, JSON.stringify(controls));
        check('the configured skill type works and an explicit opt-out wins',
            controls.special === 1 && controls.excluded === 0, JSON.stringify(controls));
        await page.evaluate(() => {
            const actor = BattleManager.actor(), skill = $dataSkills[136], sprite = actor.battler();
            if (!actor.canUse(skill)) throw new Error('Leg sweep unavailable');
            const state = window.sweep = { cost: actor.skillMpCost(skill), attacks: 0, swing: false, slash: false };
            const before = actor.mp;
            const attack = actor.performAttack;
            actor.performAttack = function () { state.attacks++; return attack.call(this); };
            const update = sprite.updateFrame;
            sprite.updateFrame = function () {
                update.call(this);
                if (state.attacks && this.worldVisible && this._motion === Sprite_Actor.MOTIONS.swing) state.swing = true;
            };
            const setup = Sprite_Animation.prototype.setup;
            Sprite_Animation.prototype.setup = function (target, animation) {
                if (animation && animation.id === skill.animationId) {
                    state.slash = true;
                    state.paid = before - actor.mp;
                }
                return setup.apply(this, arguments);
            };
            const commands = SceneManager._scene._actorCommandWindow;
            commands.selectSymbol('skill');
            commands.processOk();
        });
        await waitFor(page, () => SceneManager._scene._skillWindow.isOpenAndActive(), 8000, 'skill list');
        await page.evaluate(() => {
            const list = SceneManager._scene._skillWindow;
            const at = list._data.indexOf($dataSkills[136]);
            if (at < 0) throw new Error('Leg sweep missing from the list');
            list.select(at);
            list.processOk();
        });
        await waitFor(page, () => SceneManager._scene._enemyWindow.isOpenAndActive(), 8000, 'target confirmation');
        await page.evaluate(() => SceneManager._scene._enemyWindow.processOk());
        await waitFor(page, () => window.sweep.slash, 25000, 'Leg sweep effect');
        const result = await page.evaluate(() => window.sweep);
        check('Leg sweep draws the equipped swing once on the visible actor', result.attacks === 1 && result.swing, JSON.stringify(result));
        check('the original slash plays and the game charges the normal cost', result.slash && result.cost > 0
            && result.paid === result.cost, JSON.stringify(result));
    } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish(page ? [page] : []);
    if (browser) await browser.close();
    if (server) server.kill();
    process.exit(code);
})();
