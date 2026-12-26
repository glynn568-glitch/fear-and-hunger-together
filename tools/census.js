// Sorts every switch, variable and self switch into "world" (shared between
// players) or "private" (stays on one player's machine), from data/usage.json.
// Output: client/census.json, loaded by the game at boot.
//
// The rules lean on what a wrong guess costs. A private flag wrongly shared
// can drag the other player into a cutscene or flip their status effects. A
// world flag wrongly kept private only means the other player has to pull the
// lever themselves. So anything ambiguous stays private.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { usage } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'usage.json'), 'utf8'));
const self = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'selfswitches.json'), 'utf8'));

const keys = (o) => Object.keys(o);
const any = (o, re) => keys(o).some((k) => re.test(k));

// --- switches ---------------------------------------------------------------

// Flags about the person at the keyboard rather than about the dungeon.
const SW_PRIVATE_NAME = new RegExp([
    'SELECT', '^INITIAL_', '^INTRO', '^Intro', '^START$', '^menu_', '^MENU',
    '^SKILL_', 'AVAILABLE', 'available', 'LEARNED', 'Learned', 'OK\\??$', '_ok$', '_OK$',
    'OUTFIT', 'ROBE', 'ARMOR$', '^location_', '^LOCATION_', '^loc_', '^area\\d',
    '^player_', '^Player_', 'FEAR', '^Fear', '_fear', 'PARANOIA', 'RAPANOIA', 'BLINDNESS', '^Blind_',
    'HALLUCINATION', 'SUICIDE', '[Ss]uicide', 'TIMER', '_timer', 'COOLDOWN', 'cool_?down', 'cooloff',
    '^walk', '^inside_', '^over_the', '^near_', '^sitting$', '^hiding$', '^Sleep', '^Resting$', 'PHASE_STEP',
    '_Succumb$', '^First[ _]time', 'first_?time$', '^Dream', '^dream', 'ENDING', 'REBIRTH', '^Scene_over$',
    '^Light on$', 'Flashlight', '^disabled$', '^Disable npc$', '^TALK$', '^Run!$', '^Steal', '^BACKSTAB$',
    'sawing', 'SAWING', '^Assist_', '^LOVE_', '^LoveCorner', '^DATE_', '^Date_', 'Tonights',
    '^PICTURE', '^NOTIFIED$', '^Ready$', '^ready!$', '^on_hold$', '^hit!$', '_SPOT\\d', '_UP$', '_TALK$',
    '^DAY_RESET$', 'Day\\d_characters', '^Pocket_rewind', '^Pocket_decline', '^SCHOOL_MODE$',
    '^(Domination|Endless|tormented|Enlightened)_soul$', '^Set_D$',
    '^stepped_on_trap$', '^CHOKED$', '^BURNING!$', '^DEATH!$', '^baby$', 'DEMONBABY', '^HEXEN', 'Curse_game',
    // The loot dice's "this player is short of cloth / vials / torches" (CE 214, 215), worked out
    // from the searcher's own bag on every search. Shared, one player's want leaked into the other's.
    '^needs_', '^maybe_needs_', '_would_be_nice$',
].join('|'));

// Two-way switches that still describe the shared world: a character's body,
// who is alive, and machinery that stays where it was left.
const SW_WORLD_TWO_WAY = new RegExp([
    // An enemy's death (the cave gnomes, 10/21: Gnome3Dead and the rest are also
    // turned off, by the one autorun on map 165 that brings them all back): one
    // player's kill has to stand for everyone, or it comes back to fight the other.
    'Dead$', '_dead$',
    '_(arm|leg|paw)[RL12345]?$', '_(arm|leg)\\d', '_leg[RL]$', '_arm[RL]$', 'anal_?bleed', 'KILLED',
    '^guard1$', '^Night_[Ll]urch\\d$', '^door\\d', '^elevator_', '^MECHANISM',
    '^ballista', '^BUCKMAN_OFF$', '^Portal\\d_ON$',
].join('|'));

const SW_PRIVATE_IDS = new Set([
    1, 2, 3, 4, 41, 52, 79, 200, 201, 202, 212, 213, 214, 215, 216, 295, 296, 297, 298, 299, 300, 371, 410,
    695, 800, 802, 813, 814, 815, 816, 837, 863, 1041, 1042, 1043, 1044, 1045, 1530, 3151,
    // Map 160 EV483 opening fade-in: each player arriving transparent/black-screened must run p0/p1 locally.
    2644,
    // Throne of Ascension sitting/cutscene states (Maps 125/146): sharing 1839 switched EV338 to an
    // empty sitting page for the partner and locked them out of Map 160; 1845/2286 are the local
    // Le'garde throne cutscene latches leading to shared outcome 1847 (Legarde_throne3).
    1839, 1845, 2286,
    // Trortur cutscene hiding autorun latch (Maps 3/31/53 EV286 p1): local to the player who hid.
    2968,
    // Nas'hrah ritual-circle burn death latch (already in death.js BURN_FLAGS): gates parallel instant-death
    // events on 11 maps via private switch 1812 (DEATH!). Sharing it burns and kills the partner.
    2086,
    // Per-player god prayer/affinity reward latches (CE 223 God_prayers, CE 252 Alll-mer_affinity) guarding
    // private affinity variables (162/163/164) when shared prayer counts hit 3. Sharing blocks the 2nd player.
    2169, 2170, 2172, 2747,
    // Dead CE 66 (AFTER BATTLE) write (1534 Wooden_door1, never read anywhere).
    1534,
    // Permanent per-player death-trap latches that gate autorun/parallel Game Over events and are never
    // cleared: sharing them permanently kills teammates (and revived players) entering those maps:
    // Trortur torture follow-ups (286..289 on Maps 3/31/53/181; 136 stays shared for othersScene
    // tracking in test/scenes.js & test/kept.js), Lizardman skinning (350/351 on Maps 12/40),
    // Francois burn (2103..2105 on Maps 127/158/173/178/179), Alone_in_dorm (2794 on Map 169),
    // boulder ROLL_CRUSH (3038 on Map 65).
    286, 287, 288, 289, 350, 351, 2103, 2104, 2105, 2794, 3038,
]);
// A playable character's own limbs (CE 240 and the HUNGER_of_* events write
// them) belong to whoever plays that character and travel in their save.
// Shared, a fresh partner taking the same character came in with the last
// one's missing legs.
for (const id of [36, 37, 38, 39, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259, 817, 819, 820, 821]) SW_PRIVATE_IDS.add(id);
// Set from inside move routes (seen by the scan since 0.1.2) but each player's
// own: an ambush walk-in that arms a chase (the bloody men 2-5, the miner
// ghost) and the library door, whose parallel event re-runs Enki's rejoin.
// Shared, one player's ambush or rejoin would play out on the other's screen.
for (const id of [2271, 2282, 2294, 2311, 2638, 1643]) SW_PRIVATE_IDS.add(id);
// A fight's outcome that starts a scene on the map belongs to whoever fought:
// the jaggedjaws' "takes a great leap at you" (the hound then mauls whoever it
// touches), Trortur lowering his weapon (the scene takes the player to
// Buckman), Moonless joining (an autorun that adds him to the party), Seril's
// senses. Shared, the other player was mauled, moved or given the dog too.
// What those scenes set afterwards is still world state.
// A save carried into someone else's run must not bring the latch along:
// the scene would play there and its shared writes would hit everyone.
const DUE_SCENES = [2881, 2888, 2895, 2909, 2916, 2923, 2970, 724, 2374, 2187, 2947, 2761];
for (const id of DUE_SCENES) SW_PRIVATE_IDS.add(id);
// The game mode is chosen once and has to match for everyone.
// The Crow Mauler's route and "he has been sent" (773, 774, 779): his alert 786 and his death 771 are
// shared, and one roll on one machine left the partner an empty floor and, if they owned the map, him frozen.
// The same for two more whose every fighting page waits on one switch (tools/hunt/ghosts.js, 11/13): the hounds of
// the Fortress and Dream Oldegård (1781 HOUNDS_ARE_COMING, turned on by each machine's own bark timer, off by
// the exits and a mauling) and the old knight's spectre on level 5 (360, armed and sent home by floor tiles).
// Kept per player, they hunted one player while the partner saw nothing there (report 11/13: "invisible wolves
// started a fight with his AI companion"). Shared, they are out for everyone on the floor once they are out.
// The black witch of the Ancient city too (maps 114/116, his call 11/14): her tiles' touch turns 3453 or 3457
// on, whose parallel page brings her and wakes her (3454 visible, 3451 to fight); every room change (common
// event 271) turns all four off. All four, since each machine runs those parallel pages. But the Grand library
// (116) has her too, woken by the same four, and 271 runs on whichever map the door is on: shared as one
// switch, a wake on one floor woke the other floor's copy for a partner standing there (Grok 11/14), and any
// door anywhere sent her away for everyone. So they are shared per floor (swFloor, client/state.js World.fs):
// everyone on her floor sees her wake, and a door on that floor sends her away for everyone on it.
// Crow Mauler's hunt state (772 Crow_stuck, 773 Crow_route1, 774 Crow_route2, 775 Crow_nextPhase,
// 779 Crow_controllerSET): common event 104 (Room_CHANGE) sets 775=true (blank invisible Page 12) and
// 779=false on every room transition. Keeping 775 private left a partner stuck on blank Page 12 while the
// other player's crow_controller rolled him (775=false, 773/774=true, 779=true) — invisible Crow Mauler!
// Sharing all five per floor keeps both screens aligned without letting a room change on another floor despawn him here.
const SW_FLOOR_IDS = [772, 773, 774, 775, 779, 3451, 3453, 3454, 3457];
// The smash pit's guard (map 62 EV34, his call 11/14): his own timer arms him (2933) to walk up and strike on
// touch, the blow's scene (EV1) holds him while it plays (2934) and turns both off. Kept per player, he hunted
// one player while the partner saw him stand still. Shared, he goes after whoever is nearest and stands still
// for everyone while he strikes; the blow is only the struck player's scene (the others' is held as someone
// else's). Not his swing pose (2935: six flips a blow, which the room takes for a script's scratch flag).
// (The hounds' 1781 is read on two maps too, the Fortress and the Oldegård forests, but the Rondon maps turn
// it off from a third: per floor, the hounds would stay out at home. Left as one switch.)
const SW_WORLD_IDS = new Set([2190, 3153, 3155, 3480, 1781, 360, 2933, 2934]);
for (const id of SW_FLOOR_IDS) SW_PRIVATE_IDS.add(id); // not in sw: the floor's value is in fs
// His blows are counted per body (2937 after the first, 2938 after the second; the third kills). The game
// only ever turns them on, so the census took them for world latches: one player's blows counted against
// the other, who died of their second.
SW_PRIVATE_IDS.add(2937);
SW_PRIVATE_IDS.add(2938);

const sw = {};
const report = { swWorld: 0, swPrivate: 0, vaWorld: [], vaPrivate: 0, twoWayWorld: [], latchPrivate: [] };
for (const s of Object.values(usage.sw)) {
    const on = (s.wVals.on || 0) + (s.wVals.script || 0);
    const off = s.wVals.off || 0;
    const twoWay = on > 0 && off > 0;
    const allWhere = [...keys(s.w), ...keys(s.r)];
    // Switches touched only inside Troops.json (plus battle-only CommonEvents like Blood Golem,
    // wizard_summon, Escape_plan!, never any map) are battle-internal; sharing them lets one fight
    // corrupt another (Skin granny 1807, Blood Golem 373/374/376-379, Escape Plan 2766).
    const battleOnly = allWhere.length > 0 && allWhere.some((k) => k.startsWith('troop:'))
        && allWhere.every((k) => k.startsWith('troop:') || k.startsWith('ce:'));
    let world;
    if (SW_WORLD_IDS.has(s.id)) world = true;
    else if (SW_PRIVATE_IDS.has(s.id) || battleOnly) world = false;
    else if (!on && !off) world = false; // never written: nothing to share
    else if (twoWay) world = SW_WORLD_TWO_WAY.test(s.name) && !SW_PRIVATE_NAME.test(s.name);
    else world = !SW_PRIVATE_NAME.test(s.name);
    if (world) {
        sw[s.id] = 1;
        report.swWorld++;
        if (twoWay) report.twoWayWorld.push(s.id + ':' + s.name);
    } else {
        report.swPrivate++;
        if (!twoWay && (on || off)) report.latchPrivate.push(s.id + ':' + s.name);
    }
}

// --- variables --------------------------------------------------------------

const VA_PRIVATE_NAME = new RegExp([
    '^character', '^Character', 'MapID', 'MapX', 'MapY', 'MAP_?ID', 'PartySize', 'Party_Member',
    '^random', 'random$', '_ran$', 'coin', 'COIN', 'MENU', 'class_select', 'HUNGER', 'PLAYER_MP', 'PlayerMP',
    'battleturn', 'Affinity', 'NAME$', 'Lightswitch', 'HEXEN', 'SAWING', 'choke', 'fall_scene', 'sleeping',
    'enemy_surprise', 'succumb', 'walking_circles', '^fear', 'fear$', '_X$', '_Y$', '[XYxy]$', 'TIMER', '_timer',
    'cooldown', 'bleeding', 'pain$', 'Consciousness', 'Crippled', 'temp_', 'Tiles', 'var$', '_var$',
].join('|'));
// Counters only the host's clock should drive are handled in state.js; the
// dungeon layout rolls are plain world variables.
const VA_WORLD_NAME = /^LEVEL|^Level\d|^level\d|^RanLevel|^RanThicket|^RanMahabre|^RanStaircase|^VILLAGE_random|^BlackSteelRandom|VARIABLE$|^AFFECTION|affection(_2)?$|^DAY_/;
const VA_WORLD_IDS = new Set([35, 36, 37, 38, 79, 81, 2]);
const VA_PRIVATE_IDS = new Set([33, 60, 359, 401, 403]);
// Per-party actor infection step timers (CE 192 Infection_SYSTEM, 230..250) and Valteil/Gro-goroth
// in-battle curse timers cleared on every CE 66 AFTER BATTLE (261..278).
for (let id = 230; id <= 250; id++) VA_PRIVATE_IDS.add(id);
for (let id = 261; id <= 278; id++) VA_PRIVATE_IDS.add(id);

const va = {};
for (const v of Object.values(usage.va)) {
    const wroteHot = any(v.w, /:par$|^troop/);
    let world;
    if (VA_PRIVATE_IDS.has(v.id)) world = false;
    else if (VA_WORLD_IDS.has(v.id) || VA_WORLD_NAME.test(v.name)) world = !any(v.w, /:par$/);
    else if (!keys(v.w).length || !keys(v.r).length) world = false;
    else world = !wroteHot && !VA_PRIVATE_NAME.test(v.name);
    if (world) { va[v.id] = 1; report.vaWorld.push(v.id + ':' + v.name); } else report.vaPrivate++;
}

// --- self switches ----------------------------------------------------------
// Shared unless the same event flips the letter both on and off (an animation
// loop or a trap cycle, which every machine can run for itself).
const ssPrivate = {};
let ssTotal = 0;
for (const key of keys(self)) {
    ssTotal++;
    if (self[key] === 3) ssPrivate[key] = 1;
}
// Map 160 EV483 p1 restores transparency, followers, menu access and screen tone
// for the arriving player; shared, the first player to finish left the other black-screened.
ssPrivate['160,483,A'] = 1;
// Lizardman skinning cutscene steps on Map 12/40 EV12 (local death sequence, must not advance for partners).
ssPrivate['12,12,A'] = 1;
ssPrivate['12,12,B'] = 1;
ssPrivate['40,12,A'] = 1;
ssPrivate['40,12,B'] = 1;
// TerraxLighting toggles self-switch D locally at runtime for conditional light/fire/flashlight
// events (e.g. Map 125 EV360..371 flickering on lightid 79). Scan map event notes so they never
// sync or trip the flap limiter.
function terraxConditionalLight(note) {
    if (!note) return false;
    const args = String(note).split(' ');
    const cmd = (args.shift() || '').toLowerCase();
    if (cmd !== 'light' && cmd !== 'fire' && cmd !== 'flashlight') return false;
    if (cmd === 'flashlight') { args.shift(); args.shift(); }
    else if (!(Number(args.shift()) >= 0)) return false;
    args.shift(); // color
    let next = args.shift();
    if (typeof next !== 'undefined') {
        let k = next.substring(0, 1);
        if (k === 'b' || k === 'B') { next = args.shift(); if (typeof next !== 'undefined') k = next.substring(0, 1); }
        if (k === 'd' || k === 'D') next = args.shift();
    }
    return Number(next) > 0;
}

// LEVEL1-3_random1..3 decide which enemies and items stand on a dozen maps.
// A parallel event throws them, which is why the general rule left them
// private; they are world state, and the first throw has to stand.
const ONCE = [24, 25, 29];
for (const id of ONCE) va[id] = 1;
// So does every other layout dice the game throws when a run starts: which
// version of a floor, which enemies stand where (the Blood pit's lizardman),
// where D'arce and the others turn up. Shared but thrown again by a later
// start event, a player's new throw changed the floor under everyone (10/21).
// Not RanLevel1_1 and RanLevel1_3: the story sets those later on purpose.
const LAYOUT_DICE = /^LEVEL|^Level\d|^level\d|^RanLevel|^RanThicket|^RanMahabre|^RanStaircase|^VILLAGE_random|VARIABLE$/;
const STORY_SETS = new Set([121, 123]);
for (const v of Object.values(usage.va)) {
    if (!va[v.id] || ONCE.includes(v.id) || STORY_SETS.has(v.id) || !LAYOUT_DICE.test(v.name)) continue;
    const how = keys(v.wVals);
    const where = keys(v.w);
    if (how.includes('set:rand') && how.every((k) => k === 'set:rand' || k === 'set:const') && where.every((k) => k === 'map:auto' || k === 'map:touch')) ONCE.push(v.id);
}
// knight_random is thrown in the same start-of-run block as those dice and decides whether the old knight's
// spectre stands on level 5; its name kept it out, so each player had their own knight or none.
ONCE.push(61);
va[61] = 1;

// --- what a save's flags stand for, beyond the flags --------------------------
// kept: events a scene that writes a shared flag walks or sets down, with their
// home tile. A save from before locations were shared says where they stand only
// in the plugin's own table, next to every wanderer; this says which ones count.
// recruits: a shared flag written beside an Add Actor. A body that holds that
// person came through the flag, so a save brings the flag along.
const { findGame, readGameJson } = require('./find-game');
const DATA = path.join(process.env.FH_GAME || findGame(), 'data');
const commonEvents = readGameJson(path.join(DATA, 'CommonEvents.json'));
const mapFiles = fs.readdirSync(DATA).filter((f) => /^Map\d+\.json$/.test(f));
for (const file of mapFiles) {
    const map = readGameJson(path.join(DATA, file));
    if (!map || !Array.isArray(map.events)) continue;
    const mapId = Number(file.slice(3, 6));
    for (const ev of map.events) {
        if (!ev || !terraxConditionalLight(ev.note)) continue;
        const usesD = ev.pages && ev.pages.some((p) => (p.conditions && p.conditions.selfSwitchValid && p.conditions.selfSwitchCh === 'D')
            || (p.list && p.list.some((c) => c.code === 123 && c.parameters[0] === 'D')));
        if (!usesD) ssPrivate[mapId + ',' + ev.id + ',D'] = 1;
    }
}
const kept = {};
const recruits = {};
function writesShared(list, seen, key) {
    if (seen.has(list)) return false;
    seen.add(list);
    return list.some((c) => {
        if (c.code === 121) { for (let id = c.parameters[0]; id <= c.parameters[1]; id++) if (sw[id]) return true; return false; }
        if (c.code === 123) return !ssPrivate[key + ',' + c.parameters[0]];
        const ce = c.code === 117 && commonEvents[c.parameters[0]];
        return !!ce && writesShared(ce.list, seen, key);
    });
}
const JUST_FORMS = new Set([8, 9, 11, 12]); // the demon baby and the fused forms: nobody's recruit

// loot: the self switches and shared switches that only say "this crate, chest, shelf, body or
// coin is taken" (tools/lootmarks.js says how they are told apart). With the host's Instanced loot
// on they stay on each player's machine, so everyone finds their own. Most named containers
// (chest1, bookshelf1, captains_desk: two tiles, and the same container on each version of a
// floor) are marked with a shared switch; crates and bodies with a letter or a switch.
const loot = require('./lootmarks').make({ ces: commonEvents, census: { sw: keys(sw).map(Number), va: keys(va).map(Number), ssPrivate: keys(ssPrivate) }, usage });
for (const file of fs.readdirSync(DATA)) {
    if (!/^Map\d+\.json$/.test(file)) continue;
    const map = readGameJson(path.join(DATA, file));
    if (!map || !Array.isArray(map.events)) continue;
    const mapId = Number(file.slice(3, 6));
    const mapKept = /<save event locations?>/i.test(map.note || '');
    loot.addMap(mapId, map);
    for (const ev of map.events) {
        if (!ev) continue;
        for (const page of ev.pages) {
            const shares = writesShared(page.list, new Set(), mapId + ',' + ev.id);
            page.list.forEach((c, i) => {
                if (c.code === 129 && c.parameters[1] === 0 && !JUST_FORMS.has(c.parameters[0]) && mapId !== 160 && mapId !== 185) {
                    for (const near of page.list.slice(Math.max(0, i - 4), i + 5)) {
                        if (near.code !== 121 || near.parameters[2] !== 0) continue;
                        for (let id = near.parameters[0]; id <= near.parameters[1]; id++) if (sw[id]) recruits[id] = c.parameters[0];
                    }
                }
                const walks = c.code === 205 && c.parameters[1].list.some((r) => r.code >= 1 && r.code <= 14);
                if (!shares || !(walks || c.code === 203)) return;
                const target = c.parameters[0] === 0 ? ev : map.events[c.parameters[0]];
                if (!target || c.parameters[0] < 0 || target.pages.some((p) => p.moveType !== 0)) return;
                if (mapKept || /<save event locations?>/i.test(target.note || '')) kept[mapId + ',' + target.id] = [target.x, target.y];
            });
        }
    }
}

const { ssLoot, swLoot, lootSkip } = loot.judge();

const census = {
    kept,
    recruits,
    once: ONCE,
    sw: keys(sw).map(Number),
    va: keys(va).map(Number),
    ssPrivate: keys(ssPrivate),
    ssLoot,
    swLoot,
    lootSkip,
    swFloor: SW_FLOOR_IDS,
    identity: [242, 243, 244, 245, 246],
    start: 79,
    // Private latches that only mean "a fight just ended and a scene is due".
    dueScenes: DUE_SCENES,
    // The build this census was made from (tools/version.js).
    fp: process.env.FH_FP || require('./version').fingerprint(require('./find-game').findGame()).fp,
};
// Written whole or not at all: a half-written file would be taken for a good one.
function writeWhole(file, text) { fs.writeFileSync(file + '.tmp', text); fs.renameSync(file + '.tmp', file); }
writeWhole(path.join(ROOT, 'client', 'census.json'), JSON.stringify(census));

// What each map calls itself on screen, for telling a player where their partner is.
const { maps } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'usage.json'), 'utf8'));
const mapNames = {};
for (const m of maps) if (m.display) mapNames[m.id] = m.display;
writeWhole(path.join(ROOT, 'client', 'mapnames.json'), JSON.stringify(mapNames));

console.log(`switches: ${report.swWorld} world, ${report.swPrivate} private`);
console.log(`variables: ${report.vaWorld.length} world, ${report.vaPrivate} private`);
console.log(`self switches: ${ssTotal} written, ${keys(ssPrivate).length} private, ${census.ssLoot.length} loot`);
console.log(`loot switches: ${swLoot.length}`);
if (process.argv.includes('-v')) {
    console.log('\nTWO-WAY WORLD:\n' + report.twoWayWorld.join(' | '));
    console.log('\nWORLD VARIABLES:\n' + report.vaWorld.join(' | '));
    console.log('\nPRIVATE LATCHES:\n' + report.latchPrivate.join(' | '));
}
