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
  };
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
  return memory;
}

export function loadMemory(entity) {
  return normalizeMemory(safeJsonParse(readProperty(entity, DYNAMIC_KEYS.memory)));
}

export function trimMemory(memory) {
  if (!memory) return;
  if (memory.events.length > MEMORY_LIMITS.events) {
    memory.events.length = MEMORY_LIMITS.events;
  }
  if (memory.places.length > MEMORY_LIMITS.places) {
    memory.places.length = MEMORY_LIMITS.places;
  }
  if (memory.hazards.length > MEMORY_LIMITS.hazards) {
    memory.hazards.length = MEMORY_LIMITS.hazards;
  }
}

export function saveMemory(entity, memory) {
  trimMemory(memory);
  let payload = JSON.stringify(memory);
  // Keep old worlds safe: if a pack update adds fields, shed the least important
  // old entries before risking a too-large dynamic property.
  while (payload.length > MEMORY_LIMITS.serializedBytes) {
    if (memory.events.length > 2) {
      memory.events.pop();
    } else if (memory.places.length > 1) {
      memory.places.pop();
    } else if (memory.hazards.length > 0) {
      memory.hazards.pop();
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
      place.dim === dimensionId && horizDist(place, location) <= 3.0
  );
  if (existing) {
    existing.at = Date.now();
    existing.label = String(label || existing.label).slice(0, 80);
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
