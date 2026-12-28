// Shared helpers for the games companions can play with the player: foot
// races, hide-and-seek and shared expeditions. The activity state machines
// live in activities.js; this module holds target finding and bookkeeping.

import { canReach } from "./exploration.js";
import { findRandomStandingSpot, findStandingSpotNear } from "./movement.js";
import { horizDist, pickRandom } from "./util.js";
import * as memoryStore from "./memory.js";
import { traitOf } from "./personality.js";

export function pickGameType(companion) {
  const race = 1 + traitOf(companion.profile, "competitiveness") * 0.9 + traitOf(companion.profile, "bravery") * 0.4;
  const hide = 1 + traitOf(companion.profile, "mischievousness") * 0.9 + traitOf(companion.profile, "playfulness") * 0.6;
  const expedition = 1 + traitOf(companion.profile, "sociability") * 0.8 + traitOf(companion.profile, "curiosity") * 0.5;
  const total = race + hide + expedition;
  let roll = Math.random() * total;
  if ((roll -= race) <= 0) return "race";
  if ((roll -= hide) <= 0) return "hide";
  return "expedition";
}

export function gameLabel(type) {
  if (type === "race") return "a foot race";
  if (type === "hide") return "hide-and-seek";
  return "a shared expedition";
}

/** Find a reachable finish line 16-22 blocks away from the player. */
export function findRaceFinish(companion, player) {
  let origin;
  let dim;
  try {
    origin = player.location;
    dim = companion.entity.dimension;
    if (player.dimension.id !== dim.id) return null;
  } catch {
    return null;
  }
  const startLoc = companion.entity.location;
  for (let i = 0; i < 10; i++) {
    const angle = (i / 10) * Math.PI * 2 + Math.random();
    const distance = 16 + Math.floor(Math.random() * 6);
    const wanted = {
      x: origin.x + Math.cos(angle) * distance,
      y: origin.y,
      z: origin.z + Math.sin(angle) * distance,
    };
    const spot = findStandingSpotNear(dim, wanted, 3);
    if (!spot) continue;
    if (horizDist(spot, origin) < 10) continue;
    if (!canReach(dim, startLoc, spot)) continue;
    return { spot, label: "the finish line" };
  }
  return null;
}

export function findHidingSpot(companion) {
  let dim;
  let loc;
  try {
    dim = companion.entity.dimension;
    loc = companion.entity.location;
  } catch {
    return null;
  }
  return findRandomStandingSpot(dim, loc, 6, 12, {
    tries: 18,
    avoid: (position) => Boolean(memoryStore.nearestHazard(companion.memory, dim.id, position, 4)),
  });
}

export function recordGameResult(companion, type, partnerName, result) {
  const typeName = gameLabel(type);
  const name = partnerName || "a friend";
  let text;
  if (result === "won") text = `won at ${typeName} with ${name}`;
  else if (result === "lost") text = `played ${typeName} with ${name} and lost`;
  else if (result === "found") text = `got found by ${name} at hide-and-seek`;
  else text = `played ${typeName} with ${name}`;
  memoryStore.recordEvent(companion.memory, "game", text, { weight: 1.5 });
  memoryStore.bumpStat(companion.memory, "gamesPlayed");
  if (result === "won") memoryStore.bumpStat(companion.memory, "gamesWon");
  memoryStore.adjustBond(companion.memory, result === "won" || result === "lost" ? 4 : 3);
  companion.lastGame = { type, result, at: Date.now() };
  companion.markDirty("memory");
}

export function hideHint(distance) {
  if (distance <= 4) return pickRandom(["You're almost on top of me!", "Warmer... much warmer.", "I can practically hear you breathing!"]);
  if (distance <= 9) return pickRandom(["Getting warmer.", "You're close-ish.", "Not bad — keep going."]);
  return pickRandom(["Cold. Very cold.", "You're nowhere near me.", "Try the other way."]);
}

export function findFarCorner(companion, player) {
  return findRaceFinish(companion, player);
}
