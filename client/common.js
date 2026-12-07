//=============================================================================
// fh-coop: shared client constants and helpers.
//=============================================================================
(function () {
    Coop.CHARS = [
        { id: 661, name: 'Cahara', picker: 1, chosen: 246, role: 'Mercenary' },
        { id: 662, name: "D'arce", picker: 2, chosen: 242, role: 'Knight' },
        { id: 663, name: 'Enki', picker: 3, chosen: 243, role: 'Dark Priest' },
        { id: 664, name: 'Ragnvaldr', picker: 4, chosen: 244, role: 'Outlander' },
    ];
    Coop.charOfId = function (id) {
        return Coop.CHARS.find((c) => c.id === id) || null;
    };
    Coop.charName = function (id) {
        const c = Coop.charOfId(id);
        return c ? c.name : '';
    };
    Coop.esc = function (s) {
        return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    };
    Coop.sameName = function (a, b) {
        return !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
    };
    Coop.peerNamed = function (name) {
        for (const p of Coop.peers.values()) if (Coop.sameName(p.name, name)) return p;
        return null;
    };
    Coop.uiScale = function (min, max, mult) {
        const g = window.Graphics ? Graphics._realScale || 1 : 1;
        return Math.max(min || 1, Math.min(max || 2.4, g * (mult || 0.75)));
    };
})();
