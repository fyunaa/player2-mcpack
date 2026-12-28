// Persistent identity, memory and state, stored on the companion entity itself
// with Bedrock dynamic properties. All readers and writers go through this file.

import {
  DYNAMIC_KEYS,
  MEMORY_LIMITS,
  SCHEMA_VERSION,
} from "./config.js";
import { normalizeProfile } from "./personality.js";
import {
  clamp,
  horizDist,
  randomInt,
  safeJsonParse,
} from "./util.js";

function readProperty(entity, identifier) {
  try {
    return entity.getDynamicProperty(identifier);
  } catch {
    return undefined;
  }
}

function writeProperty(entity, identifier, value) {
  try {
    entity.setDynamicProperty(identifier, value);
    return true;
  } catch {
    return false;
  }
}

function isFiniteVec(location) {
  return (
    location &&
    Number.isFinite(Number(location.x)) &&
    Number.isFinite(Number(location.y)) &&
    Number.isFinite(Number(location.z))
  );
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

export function loadProfile(entity) {
  return normalizeProfile(safeJsonParse(readProperty(entity, DYNAMIC_KEYS.profile)));
}

export function saveProfile(entity, profile) {
  return writeProperty(entity, DYNAMIC_KEYS.profile, JSON.stringify(profile));
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

function emptyStats() {
  return {
    greets: 0,
    hangs: 0,
    explores: 0,
    gathers: 0,
    rests: 0,
    fightsWon: 0,
    flees: 0,
    wanders: 0,
    caves: 0,
    landmarks: 0,
    views: 0,
    campfires: 0,
    sleeps: 0,
    baseWanders: 0,
    homecomings: 0,
    builds: 0,
    farms: 0,
    fishCaught: 0,
    gamesPlayed: 0,
    gamesWon: 0,
    expeditions: 0,
    giftsGiven: 0,
    foodsEaten: 0,
    crafts: 0,
  };
}

function emptyLearned() {
  return {
    names: {},
    likes: [],
    dislikes: [],
    notes: [],
    plans: [],
  };
}

export function createMemory() {
  return {
    schema: SCHEMA_VERSION,
    home: null,
    places: [],
    hazards: [],
    events: [],
    stats: emptyStats(),
    learned: emptyLearned(),
    bond: 0,
    goal: null,
    lastGoalAt: 0,
    prefs: { foods: {}, fish: 0 },
  };
}

const GOAL_DEFS = Object.freeze([
  { id: "sunset", text: "watch the sun set from somewhere high", stat: "views", target: 1, traits: ["creativity", "curiosity"] },
  { id: "cave", text: "explore a dark cave", stat: "caves", target: 1, traits: ["bravery", "curiosity"] },
  { id: "build", text: "finish a little build of my own", stat: "builds", target: 1, traits: ["creativity", "competitiveness"] },
  { id: "fish", text: "catch a fish with my own hands", stat: "fishCaught", target: 1, traits: ["laziness", "curiosity"] },
  { id: "garden", text: "grow something and bring in a harvest", stat: "farms", target: 1, traits: ["curiosity", "playfulness"] },
  { id: "friend", text: "become proper friends with someone", stat: "bond", target: 50, traits: ["sociability", "playfulness"] },
  { id: "game", text: "win a game against someone", stat: "gamesWon", target: 1, traits: ["competitiveness", "playfulness"] },
  { id: "gift", text: "give someone a gift", stat: "giftsGiven", target: 1, traits: ["sociability", "mischievousness"] },
]);

/** Pick a new personal goal suited to the traits and what has not been done yet. */
export function ensureGoal(memory, traits) {
  if (!memory) return null;
  if (memory.goal) return memory.goal;
  const now = Date.now();
  if (now - (memory.lastGoalAt || 0) < 20 * 60 * 1000) return null;
  const stats = memory.stats || {};
  const candidates = GOAL_DEFS.filter((def) => def.stat === "bond" ? memory.bond < def.target : (stats[def.stat] || 0) < def.target);
  if (candidates.length === 0) return null;
  const weighted = [];
  for (const def of candidates) {
    let weight = 1;
    for (const trait of def.traits) {
      weight += Math.max(0, ((traits && traits[trait]) || 5) - 4);
    }
    for (let i = 0; i < weight; i++) weighted.push(def);
  }
  const def = weighted[Math.floor(Math.random() * weighted.length)] || candidates[0];
  memory.goal = {
    id: def.id,
    text: def.text,
    stat: def.stat,
    target: def.target,
    progress: 0,
    createdAt: now,
  };
  updateGoalProgress(memory);
  return memory.goal;
}

export function updateGoalProgress(memory) {
  if (!memory || !memory.goal) return null;
  const goal = memory.goal;
  const progress =
    goal.stat === "bond" ? (memory.bond || 0) : ((memory.stats && memory.stats[goal.stat]) || 0);
  goal.progress = clamp(Math.floor(progress), 0, goal.target);
  return goal;
}

/** Returns "completed" once when a goal reaches its target, else "active" or "none". */
export function syncGoal(memory) {
  if (!memory || !memory.goal) return "none";
  const goal = updateGoalProgress(memory);
  if (goal && goal.progress >= goal.target) return "completed";
  return "active";
}

export function clearGoal(memory) {
  if (!memory) return;
  memory.goal = null;
  memory.lastGoalAt = Date.now();
}

export function adjustBond(memory, delta) {
  if (!memory) return 0;
  const value = Number(memory.bond) || 0;
  memory.bond = clamp(value + Number(delta || 0), 0, 100);
  return memory.bond;
}

export function bondLabel(bond) {
  const value = clamp(Number(bond) || 0, 0, 100);
  if (value >= 80) return "close friend";
  if (value >= 55) return "good friend";
  if (value >= 30) return "friend";
  if (value >= 10) return "friendly";
  return "acquaintance";
}

export function addPreference(memory, kind, key) {
  if (!memory) return;
  if (!memory.prefs || typeof memory.prefs !== "object") memory.prefs = { foods: {}, fish: 0 };
  if (!memory.prefs.foods || typeof memory.prefs.foods !== "object") memory.prefs.foods = {};
  if (kind === "food" && key) {
    const name = String(key).slice(0, 40);
    memory.prefs.foods[name] = (Number(memory.prefs.foods[name]) || 0) + 1;
    const keys = Object.keys(memory.prefs.foods);
    if (keys.length > 12) delete memory.prefs.foods[keys[0]];
  } else if (kind === "fish") {
    memory.prefs.fish = (Number(memory.prefs.fish) || 0) + 1;
  }
}

export function favoriteFood(memory) {
  if (!memory || !memory.prefs || !memory.prefs.foods) return null;
  let best = null;
  let bestCount = 0;
  for (const [name, count] of Object.entries(memory.prefs.foods)) {
    if ((Number(count) || 0) > bestCount) {
      best = name;
      bestCount = Number(count) || 0;
    }
  }
  return best;
}

function cleanFactList(raw, limit) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    const text = typeof entry === "string" ? entry.trim().slice(0, 80) : "";
    if (!text) continue;
    if (out.some((item) => item.toLowerCase() === text.toLowerCase())) continue;
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function normalizeLearned(raw) {
  const learned = emptyLearned();
  if (!raw || typeof raw !== "object") return learned;
  if (raw.names && typeof raw.names === "object") {
    let count = 0;
    for (const key of Object.keys(raw.names)) {
      if (count >= MEMORY_LIMITS.learnedNames) break;
      const value = typeof raw.names[key] === "string" ? raw.names[key].trim().slice(0, 40) : "";
      if (!key || !value) continue;
      learned.names[String(key).slice(0, 64)] = value;
      count++;
    }
  }
  learned.likes = cleanFactList(raw.likes, MEMORY_LIMITS.learnedLikes);
  learned.dislikes = cleanFactList(raw.dislikes, MEMORY_LIMITS.learnedDislikes);
  learned.notes = cleanFactList(raw.notes, MEMORY_LIMITS.learnedNotes);
  learned.plans = cleanFactList(raw.plans, MEMORY_LIMITS.learnedPlans);
  return learned;
}

export function ensureLearned(memory) {
  if (!memory) return emptyLearned();
  if (!memory.learned || typeof memory.learned !== "object") {
    memory.learned = emptyLearned();
  }
  if (!memory.learned.names || typeof memory.learned.names !== "object") {
    memory.learned.names = {};
  }
  for (const key of ["likes", "dislikes", "notes", "plans"]) {
    if (!Array.isArray(memory.learned[key])) memory.learned[key] = [];
  }
  return memory.learned;
}

/** Store something the player told the companion. Returns true when stored. */
export function learnFact(memory, kind, value, options = {}) {
  if (!memory) return false;
  const learned = ensureLearned(memory);
  const text = String(value || "").trim().slice(0, 80);
  if (!text) return false;
  if (kind === "name") {
    const playerKey = String(options.playerKey || "").slice(0, 64);
    if (!playerKey) return false;
    const keys = Object.keys(learned.names);
    if (!(playerKey in learned.names) && keys.length >= MEMORY_LIMITS.learnedNames) {
      delete learned.names[keys[0]];
    }
    learned.names[playerKey] = text.slice(0, 40);
    return true;
  }
  const listKey = kind === "like" ? "likes" : kind === "dislike" ? "dislikes" : kind === "note" ? "notes" : kind === "plan" ? "plans" : null;
  if (!listKey) return false;
  const limit =
    listKey === "likes"
      ? MEMORY_LIMITS.learnedLikes
      : listKey === "dislikes"
        ? MEMORY_LIMITS.learnedDislikes
        : listKey === "notes"
          ? MEMORY_LIMITS.learnedNotes
          : MEMORY_LIMITS.learnedPlans;
  const list = learned[listKey];
  const existing = list.findIndex((item) => item.toLowerCase() === text.toLowerCase());
  if (existing !== -1) list.splice(existing, 1);
  list.unshift(text);
  while (list.length > limit) list.pop();
  return true;
}

function normalizeEvent(raw) {
  if (!raw || typeof raw !== "object") return null;
  const text = typeof raw.text === "string" ? raw.text.trim().slice(0, 120) : "";
  if (!text) return null;
  return {
    type: typeof raw.type === "string" ? raw.type.slice(0, 24) : "note",
    text,
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
    weight: clamp(Number(raw.weight) || 1, 0, 5),
  };
}

function normalizePlace(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.dim !== "string" || !isFiniteVec(raw)) return null;
  return {
    kind: typeof raw.kind === "string" ? raw.kind.slice(0, 24) : "place",
    label: typeof raw.label === "string" ? raw.label.slice(0, 80) : "somewhere nearby",
    dim: raw.dim,
    x: Number(raw.x),
    y: Number(raw.y),
    z: Number(raw.z),
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
    count: clamp(Math.floor(Number(raw.count) || 1), 1, 99),
  };
}

function normalizeHazard(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.dim !== "string" || !isFiniteVec(raw)) return null;
  return {
    label: typeof raw.label === "string" ? raw.label.slice(0, 60) : "something dangerous",
    dim: raw.dim,
    x: Number(raw.x),
    y: Number(raw.y),
    z: Number(raw.z),
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
  };
}

function normalizeHome(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.dim !== "string" || !isFiniteVec(raw)) return null;
  return {
    dim: raw.dim,
    x: Number(raw.x),
    y: Number(raw.y),
    z: Number(raw.z),
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
  };
}

export function normalizeMemory(raw) {
  const memory = createMemory();
  if (!raw || typeof raw !== "object") return memory;

  memory.home = normalizeHome(raw.home);
  if (Array.isArray(raw.places)) {
    memory.places = raw.places.map(normalizePlace).filter(Boolean).slice(0, MEMORY_LIMITS.places);
  }
  if (Array.isArray(raw.hazards)) {
    memory.hazards = raw.hazards.map(normalizeHazard).filter(Boolean).slice(0, MEMORY_LIMITS.hazards);
  }
  if (Array.isArray(raw.events)) {
    memory.events = raw.events.map(normalizeEvent).filter(Boolean).slice(0, MEMORY_LIMITS.events);
  }
  if (raw.stats && typeof raw.stats === "object") {
    const stats = emptyStats();
    for (const key of Object.keys(stats)) {
      const value = Number(raw.stats[key]);
      stats[key] = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    }
    memory.stats = stats;
  }
  memory.learned = normalizeLearned(raw.learned);
  memory.bond = clamp(Number(raw.bond) || 0, 0, 100);
  memory.lastGoalAt = Number.isFinite(Number(raw.lastGoalAt)) ? Number(raw.lastGoalAt) : 0;
  if (raw.goal && typeof raw.goal === "object" && typeof raw.goal.id === "string") {
    const target = Math.max(1, Math.floor(Number(raw.goal.target) || 1));
    memory.goal = {
      id: raw.goal.id.slice(0, 24),
      text: typeof raw.goal.text === "string" ? raw.goal.text.slice(0, 100) : "do something worthwhile",
      stat: typeof raw.goal.stat === "string" ? raw.goal.stat.slice(0, 24) : "builds",
      target,
      progress: clamp(Math.floor(Number(raw.goal.progress) || 0), 0, target),
      createdAt: Number.isFinite(Number(raw.goal.createdAt)) ? Number(raw.goal.createdAt) : Date.now(),
    };
  }
  if (raw.prefs && typeof raw.prefs === "object") {
    if (raw.prefs.foods && typeof raw.prefs.foods === "object") {
      const foods = {};
      let count = 0;
      for (const key of Object.keys(raw.prefs.foods)) {
        if (count >= 12) break;
        foods[String(key).slice(0, 40)] = Math.max(0, Math.floor(Number(raw.prefs.foods[key]) || 0));
        count++;
      }
      memory.prefs.foods = foods;
    }
    memory.prefs.fish = Math.max(0, Math.floor(Number(raw.prefs.fish) || 0));
  }
  return memory;
}

export function loadMemory(entity) {
  return normalizeMemory(safeJsonParse(readProperty(entity, DYNAMIC_KEYS.memory)));
}

export function trimMemory(memory) {
  if (!memory) return;
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  // Gentle decay: old, low-value memories fade; recent ones are kept.
  if (memory.events.length > 4) {
    memory.events = memory.events.filter((event) => now - event.at <= 7 * day);
  }
  if (memory.places.length > 3) {
    memory.places = memory.places.filter((place) => place.kind === "player_base" || now - (place.at || 0) <= 30 * day);
  }
  if (memory.hazards.length > 2) {
    memory.hazards = memory.hazards.filter((hazard) => now - (hazard.at || 0) <= 3 * day);
  }
  if (memory.events.length > MEMORY_LIMITS.events) {
    memory.events.length = MEMORY_LIMITS.events;
  }
  if (memory.places.length > MEMORY_LIMITS.places) {
    memory.places.length = MEMORY_LIMITS.places;
  }
  if (memory.hazards.length > MEMORY_LIMITS.hazards) {
    memory.hazards.length = MEMORY_LIMITS.hazards;
  }
  const learned = ensureLearned(memory);
  if (learned.likes.length > MEMORY_LIMITS.learnedLikes) learned.likes.length = MEMORY_LIMITS.learnedLikes;
  if (learned.dislikes.length > MEMORY_LIMITS.learnedDislikes) learned.dislikes.length = MEMORY_LIMITS.learnedDislikes;
  if (learned.notes.length > MEMORY_LIMITS.learnedNotes) learned.notes.length = MEMORY_LIMITS.learnedNotes;
  if (learned.plans.length > MEMORY_LIMITS.learnedPlans) learned.plans.length = MEMORY_LIMITS.learnedPlans;
  const nameKeys = Object.keys(learned.names);
  while (nameKeys.length > MEMORY_LIMITS.learnedNames) {
    delete learned.names[nameKeys.shift()];
  }
}

export function saveMemory(entity, memory) {
  trimMemory(memory);
  let payload = JSON.stringify(memory);
  // Keep old worlds safe: if a pack update adds fields, shed the least important
  // old entries before risking a too-large dynamic property.
  while (payload.length > MEMORY_LIMITS.serializedBytes) {
    const learned = memory.learned || {};
    if (memory.events.length > 2) {
      memory.events.pop();
    } else if (memory.places.length > 1) {
      memory.places.pop();
    } else if (memory.hazards.length > 0) {
      memory.hazards.pop();
    } else if (Array.isArray(learned.notes) && learned.notes.length > 0) {
      learned.notes.pop();
    } else if (Array.isArray(learned.plans) && learned.plans.length > 0) {
      learned.plans.pop();
    } else if (Array.isArray(learned.likes) && learned.likes.length > 0) {
      learned.likes.pop();
    } else if (Array.isArray(learned.dislikes) && learned.dislikes.length > 0) {
      learned.dislikes.pop();
    } else {
      break;
    }
    payload = JSON.stringify(memory);
  }
  return writeProperty(entity, DYNAMIC_KEYS.memory, payload);
}

export function setHome(memory, dimensionId, location) {
  if (!memory || !isFiniteVec(location)) return;
  memory.home = {
    dim: dimensionId,
    x: Math.floor(location.x) + 0.5,
    y: Number(location.y),
    z: Math.floor(location.z) + 0.5,
    at: Date.now(),
  };
}

export function getHome(memory) {
  return memory && memory.home ? memory.home : null;
}

export function recordEvent(memory, type, text, options = {}) {
  if (!memory) return;
  const cleanText = String(text || "").trim().slice(0, 120);
  if (!cleanText) return;
  memory.events.unshift({
    type: String(type || "note").slice(0, 24),
    text: cleanText,
    at: Date.now(),
    weight: clamp(Number(options.weight) || 1, 0, 5),
  });
  trimMemory(memory);
}

export function recordPlace(memory, dimensionId, location, kind, label) {
  if (!memory || !isFiniteVec(location)) return;
  const existing = memory.places.find(
    (place) =>
      place.dim === dimensionId && place.kind === kind && horizDist(place, location) <= 3.0
  );
  if (existing) {
    existing.at = Date.now();
    existing.label = String(label || existing.label).slice(0, 80);
    existing.count = clamp((existing.count || 1) + 1, 1, 99);
    return;
  }
  memory.places.unshift({
    kind: String(kind || "place").slice(0, 24),
    label: String(label || "somewhere nearby").slice(0, 80),
    dim: dimensionId,
    x: Number(location.x),
    y: Number(location.y),
    z: Number(location.z),
    at: Date.now(),
    count: 1,
  });
  trimMemory(memory);
}

export function rememberHazard(memory, dimensionId, location, label) {
  if (!memory || !isFiniteVec(location)) return;
  const existing = memory.hazards.find(
    (hazard) =>
      hazard.dim === dimensionId && horizDist(hazard, location) <= 5.0
  );
  if (existing) {
    existing.at = Date.now();
    existing.label = String(label || existing.label).slice(0, 60);
    return;
  }
  memory.hazards.unshift({
    label: String(label || "something dangerous").slice(0, 60),
    dim: dimensionId,
    x: Number(location.x),
    y: Number(location.y),
    z: Number(location.z),
    at: Date.now(),
  });
  trimMemory(memory);
}

export function nearestHazard(memory, dimensionId, location, radius = 6) {
  if (!memory || !Array.isArray(memory.hazards) || !location) return null;
  let best = null;
  let bestDistance = radius;
  for (const hazard of memory.hazards) {
    if (hazard.dim !== dimensionId) continue;
    const distance = horizDist(hazard, location);
    if (distance <= bestDistance) {
      best = hazard;
      bestDistance = distance;
    }
  }
  return best;
}

export function bumpStat(memory, key, amount = 1) {
  if (!memory || !memory.stats) return;
  if (!(key in memory.stats)) return;
  memory.stats[key] = Math.max(0, (memory.stats[key] || 0) + amount);
}

export function latestEvent(memory, maxAgeMs = 0) {
  if (!memory || !Array.isArray(memory.events) || memory.events.length === 0) return null;
  const event = memory.events[0];
  if (maxAgeMs > 0 && Date.now() - event.at > maxAgeMs) return null;
  return event;
}

// ---------------------------------------------------------------------------
// Runtime state (needs, recent lines, timestamps)
// ---------------------------------------------------------------------------

export function createState(profile) {
  const traits = profile && profile.traits ? profile.traits : {};
  const laziness = Number(traits.laziness) || 5;
  const sociability = Number(traits.sociability) || 5;
  const curiosity = Number(traits.curiosity) || 5;
  return {
    schema: SCHEMA_VERSION,
    needs: {
      energy: Math.round(clamp(76 + randomInt(-8, 10) - laziness * 0.8, 45, 95)),
      social: Math.round(clamp(18 + sociability * 4 + randomInt(0, 10), 15, 92)),
      curiosity: Math.round(clamp(14 + curiosity * 4 + randomInt(0, 10), 15, 92)),
    },
    lastGreetAt: 0,
    lastHangAt: 0,
    lastActivity: null,
    recentLines: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

export function normalizeState(raw, profile) {
  const state = createState(profile);
  if (!raw || typeof raw !== "object") return state;

  if (raw.needs && typeof raw.needs === "object") {
    for (const key of ["energy", "social", "curiosity"]) {
      const value = Number(raw.needs[key]);
      if (Number.isFinite(value)) state.needs[key] = clamp(value, 0, 100);
    }
  }
  for (const key of ["lastGreetAt", "lastHangAt"]) {
    const value = Number(raw[key]);
    if (Number.isFinite(value) && value >= 0) state[key] = value;
  }
  if (raw.lastActivity && typeof raw.lastActivity === "object" && typeof raw.lastActivity.id === "string") {
    state.lastActivity = {
      id: raw.lastActivity.id.slice(0, 32),
      status: typeof raw.lastActivity.status === "string" ? raw.lastActivity.status.slice(0, 24) : "complete",
      at: Number.isFinite(Number(raw.lastActivity.at)) ? Number(raw.lastActivity.at) : Date.now(),
    };
  }
  if (Array.isArray(raw.recentLines)) {
    state.recentLines = raw.recentLines
      .filter((line) => typeof line === "string")
      .slice(-MEMORY_LIMITS.recentLines);
  }
  state.createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : state.createdAt;
  state.updatedAt = Date.now();
  return state;
}

export function loadState(entity, profile) {
  return normalizeState(safeJsonParse(readProperty(entity, DYNAMIC_KEYS.state)), profile);
}

export function saveState(entity, state) {
  if (!state) return false;
  state.updatedAt = Date.now();
  if (Array.isArray(state.recentLines) && state.recentLines.length > MEMORY_LIMITS.recentLines) {
    state.recentLines = state.recentLines.slice(-MEMORY_LIMITS.recentLines);
  }
  return writeProperty(entity, DYNAMIC_KEYS.state, JSON.stringify(state));
}
