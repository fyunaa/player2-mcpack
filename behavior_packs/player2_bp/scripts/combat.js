// Threat response: a high-priority layer that interrupts normal activities when
// Player 2 is attacked or notices a hostile mob. Bravery, health, laziness and
// competitiveness decide between fighting and running away.

import { HOSTILE_DANGER } from "./config.js";
import {
  clamp,
  dist3,
  entityHead,
  friendlyName,
  getHealthInfo,
  horizDist,
  isEntityAlive,
  normalize2D,
  randomInt,
  shortId,
} from "./util.js";
import {
  findRetreatSpot,
  findStandingSpotNear,
} from "./movement.js";
import {
  bumpStat,
  nearestHazard,
  recordEvent,
  rememberHazard,
} from "./memory.js";
import * as dialogue from "./dialogue.js";

export function entityLabel(entity) {
  if (!entity) return "something";
  if (entity.typeId === "minecraft:player") return entity.name || "player";
  return friendlyName(shortId(entity.typeId));
}

export function attackerFromDamageSource(damageSource) {
  if (!damageSource) return undefined;
  const direct = damageSource.damagingEntity;
  if (direct) return direct;
  const projectile = damageSource.damagingProjectile;
  if (projectile) {
    try {
      const component = projectile.getComponent("minecraft:projectile");
      if (component && component.owner) return component.owner;
    } catch {
      // Fall through.
    }
  }
  return undefined;
}

function fleeThresholdFor(traits) {
  const bravery = traits.bravery ?? 5;
  const laziness = traits.laziness ?? 5;
  return clamp(0.24 + (10 - bravery) * 0.026 + laziness * 0.006, 0.2, 0.68);
}

function fightCapacityFor(traits) {
  const bravery = traits.bravery ?? 5;
  const competitiveness = traits.competitiveness ?? 5;
  return 0.7 + bravery * 1.05 + competitiveness * 0.12;
}

export function chooseThreatResponse(companion, target, threats, snap) {
  const traits = companion.profile.traits;
  const health = snap && snap.health ? snap.health : getHealthInfo(companion.entity);
  const targetId = shortId(target.typeId);
  const ownDanger = HOSTILE_DANGER[targetId] ?? 1.5;
  let pressure = 0;
  if (Array.isArray(threats)) {
    for (const threat of threats) {
      if (threat && threat.dist <= 9.5) pressure += threat.danger || 1;
    }
  }
  if (pressure <= 0) pressure = ownDanger;
  pressure = Math.min(pressure, 8);

  if (health.fraction <= fleeThresholdFor(traits)) return "flee";
  // Creepers are a special kind of trouble: only the boldest pick that fight.
  if (targetId === "creeper" && (traits.bravery ?? 5) < 8) return "flee";
  if (pressure > fightCapacityFor(traits)) return "flee";
  return "defend";
}

function hasListenerNearby(snap) {
  return Boolean(snap && snap.nearestPlayer && snap.nearestDist <= 16);
}

function announce(companion, snap, line) {
  if (!line || !hasListenerNearby(snap)) return;
  dialogue.sayBroadcast(companion, line);
}

function planDefend(companion, threat, now) {
  const target = threat.target;
  if (!isEntityAlive(target)) return false;
  try {
    if (target.dimension.id !== companion.entity.dimension.id) return false;
    companion.navigator.navigateTo(target.location, {
      arriveRadius: 1.45,
      mode: "run",
      dimId: target.dimension.id,
    });
    threat.nextPlanTick = now + 10;
    return true;
  } catch {
    return false;
  }
}

function planFlee(companion, threat, snap, now) {
  const entity = companion.entity;
  let loc;
  let dim;
  let targetLoc;
  try {
    loc = entity.location;
    dim = entity.dimension;
    targetLoc =
      threat.target && threat.target.isValid ? threat.target.location : threat.lastKnownLoc;
  } catch {
    return false;
  }
  if (!targetLoc) return false;

  let away = normalize2D(loc.x - targetLoc.x, loc.z - targetLoc.z);
  if (away.x === 0 && away.z === 0) {
    const angle = Math.random() * Math.PI * 2;
    away = { x: Math.cos(angle), z: Math.sin(angle) };
  }

  let dirX = away.x;
  let dirZ = away.z;

  // Running toward home is a natural instinct when something is chasing you.
  const home = companion.memory.home;
  if (home && home.dim === dim.id && horizDist(home, loc) > 4) {
    const toHome = normalize2D(home.x - loc.x, home.z - loc.z);
    dirX += toHome.x * 0.4;
    dirZ += toHome.z * 0.4;
  }
  // A threatened companion may also run toward the nearby player for safety,
  // unless the player is the one it is backing away from.
  if (!threat.isPlayer && snap && snap.nearestPlayer && snap.nearestDist < 18) {
    try {
      const playerLoc = snap.nearestPlayer.location;
      const toPlayer = normalize2D(playerLoc.x - loc.x, playerLoc.z - loc.z);
      dirX += toPlayer.x * 0.22;
      dirZ += toPlayer.z * 0.22;
    } catch {
      // Ignore.
    }
  }
  const dir = normalize2D(dirX, dirZ);
  if (dir.x === 0 && dir.z === 0) {
    dir.x = away.x;
    dir.z = away.z;
  }

  const avoid = (position) =>
    Boolean(nearestHazard(companion.memory, dim.id, position, 3));

  let spot = findRetreatSpot(dim, loc, dir.x, dir.z, 8, { avoid });
  if (!spot) {
    const wanted = {
      x: loc.x + dir.x * 7,
      y: loc.y,
      z: loc.z + dir.z * 7,
    };
    spot = findStandingSpotNear(dim, wanted, 3, { avoid });
  }
  if (!spot) return false;

  companion.navigator.navigateTo(spot, {
    arriveRadius: 1.4,
    mode: "run",
    dimId: dim.id,
  });
  threat.nextPlanTick = now + 30;
  threat.fleeTarget = spot;
  return true;
}

export function startThreatResponse(companion, target, mode, snap, now, options = {}) {
  if (!isEntityAlive(target)) return null;
  let targetLocation;
  let targetDimension;
  try {
    targetLocation = { ...target.location };
    targetDimension = target.dimension.id;
  } catch {
    return null;
  }
  if (targetDimension !== companion.entity.dimension.id) return null;

  const isPlayer = target.typeId === "minecraft:player";
  const selectedMode = isPlayer ? "flee" : mode === "flee" ? "flee" : "defend";
  const label = entityLabel(target);

  const threat = {
    target,
    targetId: target.id,
    label,
    mode: selectedMode,
    isPlayer,
    fromPlayer: Boolean(options.fromPlayer || isPlayer),
    helpingPlayer: Boolean(options.helpingPlayer),
    playerName: options.playerName || "",
    startedAt: now,
    nextAttackTick: now + 12,
    nextPlanTick: now,
    lastKnownLoc: targetLocation,
    fleeFails: 0,
    defendFails: 0,
    fleeTarget: null,
    announced: false,
  };

  companion.threat = threat;
  companion.navigator.stop();
  companion.navStatus = "idle";
  companion.currentThought =
    selectedMode === "flee" ? `getting away from ${label}` : `standing up to ${label}`;

  if (!isPlayer && hasListenerNearby(snap)) {
    const line = threat.helpingPlayer
      ? dialogue.helpLine(companion, threat.playerName || "friend", label)
      : dialogue.threatLine(companion, selectedMode, label);
    dialogue.sayBroadcast(companion, line, { minGap: 0 });
    threat.announced = true;
  }

  if (selectedMode === "defend") {
    if (!planDefend(companion, threat, now)) {
      // Cannot reach it; try to get away instead.
      threat.mode = "flee";
      if (!planFlee(companion, threat, snap, now)) {
        // Let the next tick try again; do not trap the companion here.
        threat.nextPlanTick = now + 8;
      }
    }
  } else {
    if (!planFlee(companion, threat, snap, now)) {
      threat.nextPlanTick = now + 8;
    }
  }

  companion.markDirty("state");
  return threat;
}

export function finishThreatResponse(companion, status, snap, now) {
  const threat = companion.threat;
  if (!threat) return;
  companion.navigator.stop();
  companion.navStatus = "idle";
  companion.threat = null;

  const label = threat.label;
  const plainLabel = friendlyName(label);
  const dimensionId = companion.entity.dimension.id;

  if (status === "victory") {
    if (!threat.isPlayer) {
      recordEvent(companion.memory, "fight", `fought off a ${plainLabel}`, { weight: 1.4 });
      if (threat.helpingPlayer && threat.playerName) {
        recordEvent(
          companion.memory,
          "help",
          `helped ${threat.playerName} fight off a ${plainLabel}`,
          { weight: 1.5 }
        );
      }
      bumpStat(companion.memory, "fightsWon");
    }
    companion.state.needs.energy = clamp(companion.state.needs.energy - 5, 0, 100);
    if (hasListenerNearby(snap)) {
      dialogue.sayBroadcast(companion, dialogue.victoryLine(companion, label), { minGap: 10 });
    }
    companion.currentThought = "glad that's over";
  } else if (status === "escaped") {
    if (threat.isPlayer) {
      recordEvent(companion.memory, "flee", `backed away from ${label} after a rough poke`, {
        weight: 0.5,
      });
      companion.currentThought = "keeping some distance for a moment";
    } else {
      recordEvent(companion.memory, "flee", `got chased by a ${plainLabel}`, { weight: 1.1 });
      if (threat.lastKnownLoc) {
        rememberHazard(companion.memory, dimensionId, threat.lastKnownLoc, plainLabel);
      }
      bumpStat(companion.memory, "flees");
      companion.state.needs.energy = clamp(companion.state.needs.energy - 7, 0, 100);
      if (hasListenerNearby(snap) && Math.random() < 0.65) {
        dialogue.sayBroadcast(companion, dialogue.escapeLine(companion, label), { minGap: 10 });
      }
      companion.currentThought = "glad to be in one piece";
    }
  } else {
    if (!threat.isPlayer) {
      recordEvent(companion.memory, "fight", `lost track of a ${plainLabel}`, { weight: 0.4 });
    }
    companion.currentThought = "keeping an eye out";
  }

  companion.state.lastActivity = {
    id: threat.mode === "defend" ? "fight" : "flee",
    status,
    at: Date.now(),
  };
  companion.lastActivityId = null;
  if (!threat.isPlayer && status !== "victory" && companion.ignoredThreats) {
    // Give an unreachable or escaped mob a short rest before engaging again.
    companion.ignoredThreats.set(threat.targetId, now + (status === "safe" ? 110 : 50));
  }
  companion.decisionReason = "";
  companion.nextDecisionTick = now + randomInt(14, 28);
  companion.markDirty("memory");
  companion.markDirty("state");
  companion.flush();
}

function faceTarget(companion, target) {
  try {
    companion.entity.lookAt(entityHead(target));
  } catch {
    // Cosmetic.
  }
}

export function tickThreatResponse(companion, snap, now) {
  const threat = companion.threat;
  if (!threat) return;
  const target = threat.target;

  if (!isEntityAlive(target)) {
    finishThreatResponse(
      companion,
      threat.mode === "defend" && !threat.isPlayer ? "victory" : "safe",
      snap,
      now
    );
    return;
  }

  let targetLoc;
  let targetDimension;
  let ownLoc;
  try {
    targetLoc = target.location;
    targetDimension = target.dimension.id;
    ownLoc = companion.entity.location;
  } catch {
    finishThreatResponse(companion, "safe", snap, now);
    return;
  }
  if (targetDimension !== companion.entity.dimension.id) {
    finishThreatResponse(companion, "safe", snap, now);
    return;
  }

  threat.lastKnownLoc = { x: targetLoc.x, y: targetLoc.y, z: targetLoc.z };
  const distance = dist3(targetLoc, ownLoc);
  const health = snap && snap.health ? snap.health : getHealthInfo(companion.entity);
  const traits = companion.profile.traits;

  // A defender that is getting overwhelmed switches to flight.
  if (threat.mode === "defend") {
    const pressure =
      snap && Array.isArray(snap.threats)
        ? snap.threats
            .filter((entry) => entry.dist <= 9)
            .reduce((sum, entry) => sum + (entry.danger || 1), 0)
        : HOSTILE_DANGER[shortId(target.typeId)] || 1;
    const overCapacity =
      pressure > fightCapacityFor(traits) && now >= (threat.holdGroundUntil || 0);
    const lowHealth = health.fraction <= fleeThresholdFor(traits);
    if (lowHealth || overCapacity) {
      threat.mode = "flee";
      threat.nextPlanTick = now;
      threat.fleeFails = 0;
      companion.navigator.stop();
      companion.currentThought = `getting away from ${threat.label}`;
      if (hasListenerNearby(snap)) {
        const line =
          overCapacity && !lowHealth
            ? dialogue.overwhelmedLine(companion)
            : dialogue.threatLine(companion, "flee", threat.label);
        dialogue.sayBroadcast(companion, line, { minGap: 10 });
      }
    }
  }

  if (threat.mode === "defend") {
    if (distance > 17 || now - threat.startedAt > 360) {
      finishThreatResponse(companion, "safe", snap, now);
      return;
    }

    if (distance <= 2.95) {
      companion.navigator.stop();
      companion.navStatus = "idle";
      faceTarget(companion, target);
      if (now >= threat.nextAttackTick) {
        const damage =
          4.0 + (traits.bravery >= 8 ? 0.5 : 0) + (traits.competitiveness >= 8 ? 0.5 : 0);
        try {
          target.applyDamage(damage, {
            cause: "entityAttack",
            damagingEntity: companion.entity,
          });
        } catch {
          // If the hit fails, try again on the next attack window.
        }
        threat.nextAttackTick = now + 20;
        if (!isEntityAlive(target)) {
          finishThreatResponse(companion, "victory", snap, now);
          return;
        }
      }
      return;
    }

    if (companion.navStatus === "failed") threat.defendFails++;
    if (threat.defendFails >= 2 && distance > 4.5) {
      finishThreatResponse(companion, "safe", snap, now);
      return;
    }
    if (!companion.navigator.active || companion.navStatus === "failed" || now >= threat.nextPlanTick) {
      if (!planDefend(companion, threat, now) && distance > 4.5) {
        threat.defendFails++;
      }
    }
    return;
  }

  // --- Fleeing -------------------------------------------------------------
  if (distance > 12.5) {
    finishThreatResponse(companion, "escaped", snap, now);
    return;
  }
  if (threat.isPlayer && now - threat.startedAt > 130) {
    finishThreatResponse(companion, "safe", snap, now);
    return;
  }
  if (now - threat.startedAt > 620) {
    finishThreatResponse(companion, "safe", snap, now);
    return;
  }

  if (
    !companion.navigator.active ||
    companion.navStatus === "failed" ||
    companion.navStatus === "arrived" ||
    now >= threat.nextPlanTick
  ) {
    const planned = planFlee(companion, threat, snap, now);
    if (!planned) {
      threat.fleeFails++;
      if (threat.fleeFails >= 2) {
        if (
          !threat.isPlayer &&
          health.fraction > fleeThresholdFor(traits) + 0.02 &&
          distance <= 6
        ) {
          // Cornered: turn around and fight after all, but only if health is
          // comfortably above the point where defending would flip back to fear.
          threat.mode = "defend";
          threat.nextPlanTick = now;
          threat.nextAttackTick = now + 6;
          threat.defendFails = 0;
          threat.holdGroundUntil = now + 80;
          companion.navigator.stop();
          companion.currentThought = `standing up to ${threat.label}`;
          if (hasListenerNearby(snap)) {
            dialogue.sayBroadcast(companion, "Fine! No more running!", { minGap: 10 });
          }
        } else {
          finishThreatResponse(companion, "safe", snap, now);
        }
      } else {
        threat.nextPlanTick = now + 8;
      }
    } else {
      threat.fleeFails = 0;
    }
  }
}
