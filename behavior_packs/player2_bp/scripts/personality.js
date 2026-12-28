// Identity and personality. Traits are rolled once on first spawn and stored with
// the entity; every subsystem reads them from the profile rather than rolling its own.

import { NAMES, TRAIT_MAX, TRAIT_MIN, TRAIT_NAMES } from "./config.js";
import { clamp, pickRandom, randomInt } from "./util.js";

export function rollTraits() {
  const traits = {};
  for (const name of TRAIT_NAMES) {
    traits[name] = randomInt(TRAIT_MIN, TRAIT_MAX);
  }
  return traits;
}

export function sanitizeTraits(raw) {
  const traits = {};
  for (const name of TRAIT_NAMES) {
    const value = Number(raw && raw[name]);
    traits[name] = Number.isFinite(value)
      ? Math.round(clamp(value, TRAIT_MIN, TRAIT_MAX))
      : 5;
  }
  return traits;
}

export function rollName() {
  return pickRandom(NAMES) || "Player 2";
}

export function createProfile() {
  return {
    schema: 1,
    name: rollName(),
    traits: rollTraits(),
    createdAt: Date.now(),
  };
}

export function normalizeProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const cleanName =
    typeof raw.name === "string" && raw.name.trim().length > 0
      ? raw.name.trim().slice(0, 24)
      : rollName();
  return {
    schema: 1,
    name: cleanName,
    traits: sanitizeTraits(raw.traits),
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
  };
}

export function traitOf(profile, name) {
  return Number(profile && profile.traits ? profile.traits[name] : 5) || 5;
}

export function strongestTraits(traits, count = 2) {
  return Object.entries(traits)
    .sort((a, b) => b[1] - a[1])
    .slice(0, count)
    .map(([name]) => name);
}

// A compact flavour label used to pick dialogue lines. It is derived from the
// top traits so words match the personality that actually drives decisions.
export function flavorOf(traits) {
  const t = traits || {};
  const scores = {
    playful: (t.playfulness || 5) * 1.0 + (t.mischievousness || 5) * 0.35,
    curious: (t.curiosity || 5) * 1.0 + (t.creativity || 5) * 0.25,
    bold: (t.bravery || 5) * 1.0 + (t.competitiveness || 5) * 0.35,
    mischievous: (t.mischievousness || 5) * 1.0 + (t.playfulness || 5) * 0.25,
    shy: (10 - (t.sociability || 5)) * 0.9 + (t.laziness || 5) * 0.2,
    lazy: (t.laziness || 5) * 1.0 + (10 - (t.playfulness || 5)) * 0.15,
    competitive: (t.competitiveness || 5) * 1.0 + (t.bravery || 5) * 0.25,
    dreamy: (t.creativity || 5) * 1.0 + (t.curiosity || 5) * 0.25,
    friendly: (t.sociability || 5) * 1.0 + (t.playfulness || 5) * 0.2,
  };
  let best = "friendly";
  let bestScore = -1;
  for (const [name, score] of Object.entries(scores)) {
    if (score > bestScore) {
      best = name;
      bestScore = score;
    }
  }
  return best;
}
