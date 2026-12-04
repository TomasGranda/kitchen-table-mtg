import { buildResolutionPlan } from './resolution.js';

// A card may contain several independent abilities. Each one resolves on its
// own: nothing in the text connects "{T}: Add {C}." to the later "{4}: ..."
// activation. This module groups the effect graph by its ability roots so the
// viewer can show one activation at a time. The default buildResolutionPlan()
// and applyPlan() paths stay unchanged.

const isAbilityRoot = (effect) => Boolean(effect.activation || effect.trigger);

function inheritedRoot(effect, byId) {
  const seen = new Set();
  let current = effect;
  while (current?.dependsOn?.id && byId.has(current.dependsOn.id) && !seen.has(current.id)) {
    seen.add(current.id);
    current = byId.get(current.dependsOn.id);
  }
  return isAbilityRoot(current) ? current.id : null;
}

export function groupEffectsByAbility(input) {
  const effects = Array.isArray(input) ? input : input?.effects ?? [];
  const byId = new Map(effects.map((effect) => [effect.id, effect]));
  const groups = [];
  const byRootId = new Map();
  let current = null;

  for (const effect of effects) {
    const rootId = inheritedRoot(effect, byId);
    let group = rootId != null ? byRootId.get(rootId) : null;
    if (!group && isAbilityRoot(effect)) {
      group = {
        id: effect.id,
        key: effect.activation ?? effect.trigger,
        kind: effect.activation ? 'activated' : 'triggered',
        label: String(effect.raw ?? '')
          .trim()
          .replace(/^\((.*)\)$/s, '$1')
          .replace(/\.$/, '')
          .trim(),
        effects: [],
      };
      groups.push(group);
      byRootId.set(effect.id, group);
    }
    if (!group) {
      group = groups.at(-1) ?? {
        id: 'card', key: 'Card text', kind: 'card', label: 'Card text', effects: [],
      };
      if (!groups.includes(group)) groups.push(group);
    }
    group.effects.push(effect);
  }
  return groups;
}

/** Build one resolution plan per independent ability on a card. */
export function buildActivationPlans(input) {
  const effects = Array.isArray(input) ? input : input?.effects ?? [];
  const card = Array.isArray(input) ? null : input?.card ?? null;
  return {
    card,
    groups: groupEffectsByAbility(effects).map((group) => ({
      ...group,
      plan: buildResolutionPlan({ card, effects: group.effects }),
    })),
  };
}
