// Runs in the slot of physical_attack_animation. The shipped script tries
// to evaluate the whole settings object as code and never installs its hook.
(function () {
    const settings = PluginManager.parameters('../../coop/skill-motion');
    const physical = settings.PhysicalAttacks === 'true';
    const types = new Set((settings.SkillTypes || '').split(/\s+/).filter(Boolean).map(Number));
    const perform = Game_Actor.prototype.performAction;
    Game_Actor.prototype.performAction = function (action) {
        perform.call(this, action);
        // The engine already handles the normal attack and guard motions.
        if (!action.isSkill() || action.isAttack() || action.isGuard()) return;
        const skill = action.item();
        if (!skill || !skill.meta) return;
        const tag = skill.meta.CCPS_weapon;
        if (tag === 'false') return;
        if (tag === 'true' || types.has(skill.stypeId) || (physical && action.isPhysical())) {
            this.performAttack();
        }
    };
})();
