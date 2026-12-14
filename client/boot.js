// Runs after plugins.js and before main.js. Appends the co-op scripts to the
// plugin list so they load after everything the game ships with.
(function () {
    // Keep the game's settings and plugin order. Leave disabled copies alone.
    for (const plugin of $plugins) {
        if (plugin.status && plugin.name === 'physical_attack_animation') {
            plugin.name = '../../coop/skill-motion';
        }
    }
    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'coop/scripts.json', false);
    xhr.send();
    const names = JSON.parse(xhr.responseText);
    for (const name of names) {
        $plugins.push({ name: '../../coop/' + name, status: true, description: '', parameters: {} });
    }
})();
