//=============================================================================
// fh-coop: how the host's AI partner thinks. F8 opens this on a PC with nothing
// to think with; the Together panel opens it any time. The host picks Claude
// Code, Grok Build, an API service (key and model checked on the server, then
// kept on this PC in data/partner-mind.json), a model on this PC, or none.
//=============================================================================
(function () {
    const style = document.createElement('style');
    style.textContent = [
        '#coop-setup { width: min(92vw, 620px); }',
        '#coop-setup p { margin: 0 0 10px; }',
        '#coop-setup input { width: 100%; margin-top: 6px; }',
        '#coop-setup .minds { margin-top: 8px; display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 6px; }',
        '#coop-setup .minds button { text-align: left; }',
        '#coop-setup .minds button.on { background: #4a3324; border-color: #f2d28a; }',
        '#coop-setup .minds small { color: #a8957a; }',
        '#coop-setup .plays { display: flex; gap: 6px; flex-wrap: wrap; }',
        '#coop-setup .plays button.on { background: #4a3324; border-color: #f2d28a; }',
        '#coop-setup .note { margin-top: 10px; color: #c9b998; }',
        '#coop-setup .row { display: flex; gap: 10px; margin-top: 12px; flex-wrap: wrap; }',
        '#coop-setup .why:empty { display: none; }',
        '#coop-setup .why { margin-top: 8px; color: #e7a07a; }',
    ].join('\n');
    document.head.appendChild(style);

    const box = document.createElement('div');
    box.id = 'coop-setup';
    box.className = 'coop-modal';
    box.innerHTML = '<h2>Partner settings</h2>'
        + '<h3>Character</h3><div class="plays"></div>'
        + '<h3>Dialogue</h3><p class="lead"></p>'
        + '<button data-do="configure" aria-controls="partner-services" aria-expanded="false">Set up AI dialogue</button>'
        + '<div id="partner-services" hidden><div class="minds"></div>'
        + '<div class="note"></div>'
        + '<input type="text" data-field="url" spellcheck="false" autocomplete="off" placeholder="Address, like https://api.example.com/v1">'
        + '<input data-field="key" type="password" spellcheck="false" autocomplete="off">'
        + '<input type="text" data-field="model" spellcheck="false" autocomplete="off" list="fh-setup-models">'
        + '<datalist id="fh-setup-models"></datalist></div>'
        + '<div class="why"></div>'
        + '<div class="row"><button data-do="save" hidden>Save and call in</button><button data-do="anyway" hidden>Call in without AI</button><button data-do="close">Close</button></div>';
    (document.body ? Promise.resolve() : new Promise((r) => window.addEventListener('DOMContentLoaded', r))).then(() => document.body.appendChild(box));
    const $ = (sel) => box.querySelector(sel);
    const why = $('.why');
    const field = { url: $('[data-field=url]'), key: $('[data-field=key]'), model: $('[data-field=model]') };

    let list = [], chosen = null, models = {}, plays = '';
    // Taken by someone already playing: the next free one instead.
    const PLAYS = [['', 'Any available'], ['knight', "D'arce"], ['mercenary', 'Cahara'], ['priest', 'Enki'], ['outlander', 'Ragnvaldr']];
    function showPlays() {
        for (const b of box.querySelectorAll('.plays button')) b.classList.toggle('on', b.getAttribute('data-plays') === plays);
    }
    function pickPlays(id) {
        if (plays === id) return;
        plays = id;
        showPlays();
        Coop.send({ t: 'partnerplays', plays });
    }

    function show() {
        const m = list.find((x) => x.id === chosen) || {};
        for (const b of box.querySelectorAll('.minds button')) b.classList.toggle('on', b.getAttribute('data-mind') === chosen);
        $('.note').textContent = chosen === 'none' ? 'Your partner follows, fights and takes orders without dialogue.' : m.note || '';
        $('[data-do=save]').disabled = !chosen;
        field.url.hidden = !m.needsUrl;
        field.key.hidden = !m.needsKey;
        field.key.placeholder = m.key ? 'Key kept (' + m.key + '). Leave empty to keep it.' : 'API key (stored on this PC)';
        // Claude Code and Grok Build have a model of their own; the rest need one named.
        field.model.hidden = !m.id || m.id === 'none';
        field.model.placeholder = m.id === 'claude' ? 'Model: sonnet (or opus, haiku)' : m.id === 'grok-cli' ? 'Model: Grok Build\'s own choice' : 'Choose a model or enter its name';
        $('#fh-setup-models').innerHTML = '';
        for (const id of models[chosen] || []) { const o = document.createElement('option'); o.value = id; $('#fh-setup-models').appendChild(o); }
    }

    function pick(id, model) {
        chosen = id;
        why.textContent = '';
        field.key.value = '';
        field.model.value = model || '';
        const m = list.find((x) => x.id === id) || {};
        if (m.needsUrl) field.url.value = m.url || '';
        show();
        if (!$('#partner-services').hidden) askModels();
    }

    // The service's own list, once there is a key (or none is needed) to ask with.
    function askModels() {
        const m = list.find((x) => x.id === chosen) || {};
        if (!m.id || m.id === 'none' || m.id === 'claude' || m.id === 'grok-cli') return;
        if (m.needsKey && !m.key && !field.key.value.trim()) return;
        if (m.needsUrl && !/^https?:\/\//.test(field.url.value.trim())) return;
        Coop.send({ t: 'partnermodels', brain: chosen, key: field.key.value.trim(), url: field.url.value.trim() });
    }

    function render(msg) {
        list = msg.list || [];
        const minds = $('.minds');
        minds.innerHTML = '';
        for (const m of list) {
            const b = document.createElement('button');
            b.setAttribute('data-mind', m.id);
            const mark = m.id === 'none' ? 'No dialogue' : m.found === true ? 'found here' : m.found === false ? 'not found' : m.key ? 'key kept' : 'needs a key';
            b.innerHTML = '<span></span><br><small></small>';
            b.firstChild.textContent = m.id === 'none' ? 'Without AI' : m.label;
            b.lastChild.textContent = mark;
            minds.appendChild(b);
        }
        const row = $('.plays');
        row.innerHTML = '';
        for (const [id, label] of PLAYS) {
            const b = document.createElement('button');
            b.setAttribute('data-plays', id);
            b.textContent = label;
            row.appendChild(b);
        }
        plays = msg.plays || '';
        showPlays();
        const current = list.find((m) => m.id === msg.current && m.id !== 'none');
        pick(current ? current.id : 'none', current ? msg.model : '');
        $('.lead').textContent = current ? current.label + '. ' + current.note
            : 'Your partner can follow, fight and take orders without AI. Add a model for dialogue.';
        $('[data-do=anyway]').textContent = current ? 'Call in with ' + current.label : 'Call in without AI';
        configure(false);
        $('[data-do=configure]').disabled = false;
        if (document.activeElement === document.body || !box.contains(document.activeElement)) $('.plays button.on').focus();
    }

    function configure(on) {
        $('#partner-services').hidden = !on;
        $('[data-do=configure]').setAttribute('aria-expanded', String(on));
        $('[data-do=configure]').textContent = on ? 'Hide AI dialogue' : 'Set up AI dialogue';
        $('[data-do=save]').hidden = !on;
        $('[data-do=anyway]').hidden = on;
        if (on) askModels();
        else why.textContent = '';
    }

    function open() {
        chosen = null;
        configure(false);
        $('[data-do=configure]').disabled = true;
        $('[data-do=anyway]').hidden = true;
        $('.plays').textContent = '';
        $('.minds').textContent = '';
        $('.lead').textContent = 'Checking partner settings...';
        box.classList.add('open');
        Input.clear();
        Coop.send({ t: 'partnerminds' });
    }
    function close() {
        box.classList.remove('open');
        if (box.contains(document.activeElement)) document.activeElement.blur();
        Input.clear();
    }

    function act(what) {
        if (what === 'configure') {
            configure($('#partner-services').hidden);
        } else if (what === 'save') {
            if (!chosen || $('#partner-services').hidden) return;
            why.textContent = chosen === 'none' ? '' : 'Checking...';
            Coop.send({ t: 'partnermind', brain: chosen, key: field.key.value.trim(), model: field.model.value.trim(), url: field.url.value.trim() });
        } else if (what === 'anyway') {
            close();
            Coop.send({ t: 'partner', on: true, anyway: true });
        } else close();
    }

    box.addEventListener('click', function (e) {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.hasAttribute('data-mind')) pick(b.getAttribute('data-mind'));
        else if (b.hasAttribute('data-plays')) pickPlays(b.getAttribute('data-plays'));
        else act(b.getAttribute('data-do'));
    });
    field.key.addEventListener('change', askModels);
    field.url.addEventListener('change', askModels);
    // Keys typed here never reach the game.
    for (const type of ['keydown', 'keyup', 'keypress']) {
        box.addEventListener(type, function (e) {
            e.stopPropagation();
            if (type !== 'keydown') return;
            const at = document.activeElement;
            if (e.key === 'Enter') {
                // The button's own Enter would click it a second time (two partners).
                e.preventDefault();
                if (e.repeat) return;
                if (at && at.tagName === 'INPUT') act('save');
                else if (at && at.hasAttribute('data-mind')) pick(at.getAttribute('data-mind'));
                else if (at && at.hasAttribute('data-plays')) pickPlays(at.getAttribute('data-plays'));
                else act((at && at.getAttribute('data-do')) || 'save');
            } else if (e.key === 'Escape') close();
        });
    }

    Coop.openPartnerSetup = open;
    Coop.on('partnersetup', open);
    Coop.on('partnerminds', function (msg) { if (box.classList.contains('open')) render(msg); });
    Coop.on('partnermodels', function (msg) {
        if (msg.brain !== chosen) return;
        models[msg.brain] = msg.models || [];
        if (msg.why && !$('#partner-services').hidden) why.textContent = msg.why;
        if (!field.model.value && models[msg.brain][0]) field.model.value = models[msg.brain][0];
        show();
    });
    Coop.on('partnermindok', close);
    Coop.on('partnermindbad', function (msg) { why.textContent = String(msg.text || 'That did not work.'); });
})();
