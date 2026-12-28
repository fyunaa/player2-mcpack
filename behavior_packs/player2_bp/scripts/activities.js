// The small set of autonomous activities available to Player 2 in this milestone:
// wandering, exploring a nearby point, gathering an exposed resource, resting,
// hanging around the player, and greeting them. Each activity is a tiny state
// machine driven by tickActivity(); persistence, needs and memory are applied by
// Companion.finishActivity() when a handler calls finish().

import { BlockPermutation, ItemStack, system, world } from "@minecraft/server";
import { ACTIVITY_DEADLINES } from "./config.js";
import {
  chance,
  clamp,
  dist3,
  entityHead,
  getBlockSafe,
  horizDist,
  isEntityAlive,
  randomInt,
  shortId,
  withIndefiniteArticle,
} from "./util.js";
import {
  findApproachSpot,
  findRandomStandingSpot,
  findStandingSpotNear,
  isLavaId,
  isPassableId,
  isWaterId,
} from "./movement.js";
import { nearestHazard } from "./memory.js";
import * as memoryLib from "./memory.js";
import { traitOf } from "./personality.js";
import * as dialogue from "./dialogue.js";
import * as exploration from "./exploration.js";
import * as crafting from "./crafting.js";
import * as games from "./games.js";

function facePoint(entity, point) {
  if (!point) return;
  try {
    entity.lookAt(point);
  } catch {
    // Looking is cosmetic.
  }
}

function finish(comp, id, status, result) {
  if (!comp.activity || comp.activity.id !== id) return;
  comp.finishActivity(id, status, result || {});
}

function hazardNear(comp, dimensionId, position, radius = 5) {
  return Boolean(nearestHazard(comp.memory, dimensionId, position, radius));
}

function resolvePlayerById(playerId) {
  try {
    for (const player of world.getAllPlayers()) {
      if (player && player.id === playerId && player.isValid) return player;
    }
  } catch {
    // Fall through.
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Target selection
// ---------------------------------------------------------------------------

function findExploreTarget(comp, snap) {
  const entity = comp.entity;
  const dim = entity.dimension;
  const dimId = dim.id;
  const loc = entity.location;
  const traits = comp.profile.traits;
  const wary = (traits.bravery ?? 5) < 6;

  // Prefer an actual nearby sight over a random stroll.
  for (const poi of snap.pois.slice(0, 4)) {
    if (wary && hazardNear(comp, dimId, poi.center, 6)) continue;
    const spot = findApproachSpot(dim, poi, loc, 2);
    if (!spot) continue;
    if (wary && hazardNear(comp, dimId, spot, 6)) continue;
    return {
      spot,
      lookAt: { x: poi.x + 0.5, y: poi.y + 0.5, z: poi.z + 0.5 },
      label: poi.label,
      memoryText: `took a closer look at ${poi.label}`,
      placeLabel: poi.label,
      fallback: false,
      poiId: poi.id,
    };
  }

  // Otherwise head for a safe nearby spot and see what turns up on the way.
  const maxRadius = clamp(
    7 + Math.round(((traits.curiosity ?? 5) + (traits.bravery ?? 5)) / 4),
    7,
    11
  );
  const spot = findRandomStandingSpot(dim, loc, 5, maxRadius, {
    tries: 18,
    avoid: (position) => wary && hazardNear(comp, dimId, position, 6),
  });
  if (!spot) return null;
  return {
    spot,
    lookAt: null,
    label: "a quiet corner nearby",
    memoryText: "wandered over to a quiet corner and had a look around",
    placeLabel: "a quiet corner nearby",
    fallback: true,
  };
}

function findHuntTarget(comp, snap, dim, loc) {
  if (!snap) return null;
  let entities;
  try {
    entities = comp.entity.dimension.getEntities({
      location: loc,
      maxDistance: 11,
    });
  } catch {
    return null;
  }
  let best = null;
  for (const other of entities) {
    if (!other || !other.isValid) continue;
    try {
      const id = shortId(other.typeId);
      const drop = crafting.HUNT_DROPS[id];
      if (!drop) continue;
      const distance = dist3(other.location, loc);
      if (distance > 11) continue;
      if (hazardNear(comp, snap.dimensionId, other.location, 4) && traitOf(comp.profile, "bravery") < 5) {
        continue;
      }
      if (!best || distance < best.distance) {
        best = { entity: other, id, animal: id, drop: drop.drop, label: drop.label, distance };
      }
    } catch {
      // Skip entities that vanished mid-scan.
    }
  }
  void dim;
  return best;
}

function foodCount(comp) {
  return crafting.countMatching(comp, (typeId, id) => Boolean(crafting.HUNT_DROPS && id) && ["raw_beef", "raw_porkchop", "raw_chicken", "raw_mutton", "raw_rabbit", "raw_cod", "raw_salmon", "cooked_beef", "cooked_porkchop", "cooked_chicken", "cooked_mutton", "cooked_cod", "cooked_salmon", "cooked_rabbit", "bread"].includes(id));
}

function findGatherTarget(comp, snap) {
  const entity = comp.entity;
  const dim = entity.dimension;
  const dimId = dim.id;
  const loc = entity.location;
  const traits = comp.profile.traits;
  const wary = (traits.bravery ?? 5) < 6;
  const competitiveness = traits.competitiveness ?? 5;
  const pickTier = crafting.bestToolTier(comp, "pickaxe");

  let best = null;
  for (const resource of snap.resources.slice(0, 9)) {
    if (resource.kind === "ore" || resource.kind === "stone") {
      const requirement = resource.kind === "stone" ? 1 : crafting.ORE_REQUIREMENTS[resource.id.includes("coal") ? "coal" : resource.id.includes("copper") ? "copper" : "iron"] || 1;
      if (pickTier < requirement) continue;
    }
    if (wary && hazardNear(comp, dimId, resource.center, 5)) continue;
    const spot = findApproachSpot(dim, resource, loc, 2);
    if (!spot) continue;
    if (wary && hazardNear(comp, dimId, spot, 5)) continue;
    const score =
      resource.dist -
      (resource.kind === "log" ? 0.6 : 0) -
      competitiveness * 0.04;
    if (!best || score < best.score) {
      best = { resource, spot, score };
    }
  }
  return best;
}

function gatherLabelFor(resource) {
  return resource.kind === "log"
    ? withIndefiniteArticle(resource.itemLabel)
    : `some ${resource.itemLabel}`;
}

function gatherMemoryText(resource) {
  return resource.kind === "log"
    ? `brought back ${withIndefiniteArticle(resource.itemLabel)}`
    : `brought back some ${resource.itemLabel}`;
}

// ---------------------------------------------------------------------------
// Wander
// ---------------------------------------------------------------------------

function startWander(comp, a) {
  const traits = comp.profile.traits;
  const entity = comp.entity;
  const dim = entity.dimension;
  const loc = entity.location;
  const wary = (traits.bravery ?? 5) < 5;
  const maxRadius = 5.5 + (traits.playfulness ?? 5) * 0.25;
  const spot = findRandomStandingSpot(dim, loc, 3, maxRadius, {
    tries: 16,
    avoid: (position) =>
      wary && hazardNear(comp, dim.id, position, 5),
  });
  if (!spot) {
    finish(comp, "wander", "failed", {
      thought: "changing my mind about that stroll",
      cooldownTicks: 30,
    });
    return;
  }
  a.phase = "traveling";
  a.data.target = spot;
  comp.navigator.navigateTo(spot, {
    arriveRadius: 0.95,
    mode: "walk",
    dimId: dim.id,
  });
  comp.currentThought = "going for a wander";
}

function tickWander(comp, a) {
  if (comp.navStatus === "arrived") {
    finish(comp, "wander", "complete", {
      needs: { energy: -1.5 },
      stat: "wanders",
      thought: "looking for my next idea",
      cooldownTicks: 35,
    });
  } else if (comp.navStatus === "failed") {
    finish(comp, "wander", "failed", {
      thought: "changing my mind about that stroll",
      cooldownTicks: 30,
    });
  }
}

// ---------------------------------------------------------------------------
// Explore a nearby point
// ---------------------------------------------------------------------------

function startExplore(comp, a, snap) {
  if (!snap) {
    finish(comp, "explore", "failed", { cooldownTicks: 60 });
    return;
  }
  const target = findExploreTarget(comp, snap);
  if (!target) {
    finish(comp, "explore", "failed", {
      thought: "staying right here for now",
      cooldownTicks: 60,
    });
    return;
  }
  a.data = target;
  a.phase = "traveling";
  comp.navigator.navigateTo(target.spot, {
    arriveRadius: 1.0,
    mode: "walk",
    dimId: snap.dimensionId,
  });
  comp.currentThought = target.fallback
    ? "going for a little explore"
    : `going to look at ${target.label}`;
  if (
    !target.fallback &&
    snap.nearestPlayer &&
    snap.nearestDist <= 12 &&
    chance(0.3)
  ) {
    dialogue.sayBroadcast(comp, dialogue.exploreDepartureLine(comp, target.label));
  }
}

function tickExplore(comp, a, snap, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "looking";
      a.lookUntil = now + randomInt(36, 68);
      if (a.data.lookAt) facePoint(comp.entity, a.data.lookAt);
    } else if (comp.navStatus === "failed") {
      finish(comp, "explore", "failed", {
        thought: "never mind that little detour",
        cooldownTicks: 70,
      });
    }
    return;
  }

  if (a.phase === "looking") {
    if (a.data.lookAt) facePoint(comp.entity, a.data.lookAt);
    if (now < a.lookUntil) return;

    const traits = comp.profile.traits;
    const currentSnap = snap || comp.perception;
    if (
      currentSnap &&
      currentSnap.nearestPlayer &&
      currentSnap.nearestDist <= 14 &&
      chance(0.5)
    ) {
      dialogue.sayBroadcast(comp, dialogue.exploreArrivalLine(comp, a.data.label));
    }
    const dim = comp.entity.dimension;
    finish(comp, "explore", "complete", {
      needs: {
        curiosity: -(24 + (traits.curiosity ?? 5) * 1.6),
        energy: -4,
      },
      memory: { type: "explore", text: a.data.memoryText, weight: 1.2 },
      place: {
        kind: "explore",
        label: a.data.placeLabel,
        dimId: dim.id,
        loc: comp.entity.location,
      },
      stat: "explores",
      thought: "glad I had a look",
      cooldownTicks: clamp(
        250 - (traits.curiosity ?? 5) * 12 - (traits.laziness ?? 5) * 4,
        110,
        250
      ),
    });
  }
}

// ---------------------------------------------------------------------------
// Gather an exposed resource
// ---------------------------------------------------------------------------

function startGather(comp, a, snap) {
  if (!snap) {
    finish(comp, "gather", "failed", { cooldownTicks: 80 });
    return;
  }
  const dim = comp.entity.dimension;
  const loc = comp.entity.location;

  // Hunt when food is running low and an animal is nearby.
  if (foodCount(comp) < 2) {
    const prey = findHuntTarget(comp, snap, dim, loc);
    if (prey) {
      a.data = { hunt: prey, label: prey.label };
      a.phase = "hunting";
      a.nextAttack = system.currentTick + 30;
      crafting.ensureTool(comp, "sword", 1);
      comp.navigator.navigateTo(prey.entity.location, {
        arriveRadius: 1.8,
        mode: "run",
        dimId: snap.dimensionId,
      });
      comp.currentThought = `going after ${withIndefiniteArticle(prey.animal)}`;
      return;
    }
  }

  // Make sure it has a pickaxe when ores or stone are around.
  const wantsMining = snap.resources.some(
    (resource) => resource.kind === "stone" || resource.kind === "ore"
  );
  if (wantsMining && crafting.bestToolTier(comp, "pickaxe") < 2) {
    crafting.ensureTool(comp, "pickaxe", 2);
  }

  const chosen = findGatherTarget(comp, snap);
  if (!chosen) {
    finish(comp, "gather", "failed", {
      thought: "nothing worth grabbing nearby",
      cooldownTicks: 90,
    });
    return;
  }
  const resource = chosen.resource;
  const label = gatherLabelFor(resource);
  a.data = {
    resource,
    spot: chosen.spot,
    label,
  };
  a.phase = "traveling";
  comp.navigator.navigateTo(chosen.spot, {
    arriveRadius: 1.0,
    mode: "walk",
    dimId: snap.dimensionId,
  });
  comp.currentThought = `going to gather ${label}`;
}

function tickHunting(comp, a, now) {
  const hunt = a.data.hunt;
  const prey = hunt.entity;
  let alive = false;
  try {
    alive = Boolean(prey && prey.isValid && isEntityAlive(prey));
  } catch {
    alive = false;
  }
  if (!alive) {
    if (!a.data.settled) {
      a.data.settled = true;
      crafting.giveItem(comp, hunt.drop, randomInt(1, 2));
      dialogue.sayBroadcast(comp, `Caught ${withIndefiniteArticle(hunt.animal)}. Dinner sorted.`, {
        minGap: 20,
      });
      recordHunt(comp, hunt);
      finish(comp, "gather", "complete", {
        needs: { energy: -5, curiosity: -4 },
        memory: { type: "hunt", text: `hunted ${withIndefiniteArticle(hunt.animal)}`, weight: 1.0 },
        thought: "pleased with myself",
        cooldownTicks: 200,
      });
    } else {
      finish(comp, "gather", "failed", { cooldownTicks: 90 });
    }
    return;
  }
  let preyLoc;
  try {
    preyLoc = prey.location;
  } catch {
    finish(comp, "gather", "failed", { cooldownTicks: 90 });
    return;
  }
  const distance = dist3(preyLoc, comp.entity.location);
  if (distance > 16) {
    finish(comp, "gather", "failed", { thought: "lost track of it", cooldownTicks: 100 });
    return;
  }
  if (distance <= 2.4) {
    comp.navigator.stop();
    comp.navStatus = "idle";
    facePoint(comp.entity, entityHead(prey));
    if (now >= a.nextAttack) {
      const tier = crafting.bestToolTier(comp, "sword");
      try {
        prey.applyDamage(3 + tier, { cause: "entityAttack", damagingEntity: comp.entity });
      } catch {
        // Try again next swing.
      }
      a.nextAttack = now + 20;
    }
  } else if (!comp.navigator.active || comp.navStatus === "failed" || now >= (a.nextChase || 0)) {
    comp.navigator.navigateTo(preyLoc, {
      arriveRadius: 1.8,
      mode: "run",
      dimId: comp.entity.dimension.id,
    });
    a.nextChase = now + 16;
  }
}

function recordHunt(comp, hunt) {
  try {
    memoryLib.bumpStat(comp.memory, "gathers");
    comp.markDirty("memory");
  } catch {
    // Ignore.
  }
  void hunt;
}

function tickGather(comp, a, snap, now) {
  if (a.phase === "hunting") {
    tickHunting(comp, a, now);
    return;
  }
  const resource = a.data.resource;
  const dim = comp.entity.dimension;

  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      const block = getBlockSafe(dim, resource.x, resource.y, resource.z);
      if (!block || shortId(block.typeId) !== resource.id) {
        finish(comp, "gather", "failed", {
          thought: "someone beat me to it",
          cooldownTicks: 70,
        });
        return;
      }
      a.phase = "working";
      a.workUntil =
        now + 26 + traitOf(comp.profile, "laziness") * 2 + randomInt(0, 10);
      facePoint(comp.entity, resource.center);
    } else if (comp.navStatus === "failed") {
      finish(comp, "gather", "failed", {
        thought: "couldn't find a way over there",
        cooldownTicks: 80,
      });
    }
    return;
  }

  if (a.phase !== "working") return;
  facePoint(comp.entity, resource.center);
  if (now < a.workUntil) return;

  const block = getBlockSafe(dim, resource.x, resource.y, resource.z);
  if (!block || shortId(block.typeId) !== resource.id) {
    finish(comp, "gather", "failed", {
      thought: "someone beat me to it",
      cooldownTicks: 70,
    });
    return;
  }

  let removed = false;
  try {
    block.setType("minecraft:air");
    removed = true;
  } catch {
    removed = false;
  }
  if (!removed) {
    finish(comp, "gather", "failed", {
      thought: "that block is being stubborn",
      cooldownTicks: 70,
    });
    return;
  }

  // Move the drop into Player 2's inventory. If the inventory cannot take it
  // (or is full), leave the remainder on the ground so nothing is lost.
  let handled = false;
  try {
    const stack = new ItemStack(resource.drop, resource.count || 1);
    const inventory = comp.entity.getComponent("minecraft:inventory");
    if (inventory && inventory.container) {
      const remainder = inventory.container.addItem(stack);
      if (remainder === undefined) {
        handled = true;
      } else {
        handled = true;
        try {
          dim.spawnItem(remainder, {
            x: comp.entity.location.x,
            y: comp.entity.location.y + 1.0,
            z: comp.entity.location.z,
          });
        } catch {
          // The remainder stays with the inventory call result; nothing else to do.
        }
      }
    }
  } catch {
    handled = false;
  }
  if (!handled) {
    try {
      dim.spawnItem(new ItemStack(resource.drop, resource.count || 1), {
        x: resource.x + 0.5,
        y: resource.y + 0.3,
        z: resource.z + 0.5,
      });
    } catch {
      // If spawning also fails, the interaction is simply over.
    }
  }

  try {
    dim.playSound(
      resource.kind === "log" ? "dig.wood" : "dig.stone",
      resource.center,
      { volume: 0.85, pitch: 0.85 + Math.random() * 0.25 }
    );
  } catch {
    // Sound is cosmetic.
  }

  const traits = comp.profile.traits;
  const currentSnap = snap || comp.perception;
  if (
    currentSnap &&
    currentSnap.nearestPlayer &&
    currentSnap.nearestDist <= 14 &&
    chance(0.4)
  ) {
    dialogue.sayBroadcast(comp, dialogue.gatherDoneLine(comp, resource.itemLabel));
  }

  finish(comp, "gather", "complete", {
    needs: {
      curiosity: -(6 + (traits.curiosity ?? 5) * 0.5),
      energy: -4.5,
    },
    memory: {
      type: "gather",
      text: gatherMemoryText(resource),
      weight: 0.9,
    },
    stat: "gathers",
    thought: `pleased with ${a.data.label}`,
    cooldownTicks: 190 + randomInt(0, 80),
  });
}

// ---------------------------------------------------------------------------
// Rest
// ---------------------------------------------------------------------------

function startRest(comp, a, snap) {
  const traits = comp.profile.traits;
  const atNight = Boolean(snap && snap.isNight);
  const restTicks = Math.round(
    150 + (traits.laziness ?? 5) * 28 + (atNight ? 110 : 0) + randomInt(0, 50)
  );
  const now = system.currentTick;
  a.data = {
    restTicks,
    atHome: false,
    home: null,
  };

  const home = comp.memory.home;
  let dim;
  let loc;
  try {
    dim = comp.entity.dimension;
    loc = comp.entity.location;
  } catch {
    finish(comp, "rest", "failed", { cooldownTicks: 60 });
    return;
  }

  if (home && home.dim === dim.id) {
    const distance = horizDist(home, loc);
    if (distance <= 2.2) {
      a.data.atHome = true;
      a.phase = "resting";
      a.restUntil = now + restTicks;
      comp.navigator.stop();
      comp.currentThought = "resting at home";
      return;
    }
    if (distance <= 24) {
      a.data.home = home;
      a.phase = "traveling";
      comp.navigator.navigateTo(
        { x: home.x, y: home.y, z: home.z, dimId: home.dim },
        { arriveRadius: 1.2, mode: "walk" }
      );
      comp.currentThought = "heading home to rest";
      return;
    }
  }

  a.phase = "resting";
  a.restUntil = now + restTicks;
  comp.navigator.stop();
  comp.currentThought = "taking a breather";
}

function tickRest(comp, a, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.data.atHome = true;
      a.phase = "resting";
      a.restUntil = now + a.data.restTicks;
      comp.currentThought = "resting at home";
    } else if (comp.navStatus === "failed") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "resting";
      a.restUntil = now + Math.round(a.data.restTicks * 0.8);
      comp.currentThought = "taking a breather where I am";
    }
    return;
  }

  if (now >= a.restUntil || (comp.state.needs.energy >= 99 && now - a.startedAt > 60)) {
    finish(comp, "rest", "complete", {
      memory: {
        type: "rest",
        text: a.data.atHome
          ? "took a breather at home"
          : "found a quiet spot to rest",
        weight: a.data.atHome ? 0.7 : 0.4,
      },
      stat: "rests",
      thought: "ready to move again",
      cooldownTicks: 180,
    });
  }
}

// ---------------------------------------------------------------------------
// Hang around the player
// ---------------------------------------------------------------------------

function startHangAround(comp, a, snap) {
  const player = snap && snap.nearestPlayer;
  if (!player || snap.nearestDist > 14) {
    finish(comp, "hang_around_player", "failed", {
      thought: "maybe some company later",
      cooldownTicks: 60,
    });
    return;
  }
  const traits = comp.profile.traits;
  const now = system.currentTick;
  let playerDimension;
  try {
    playerDimension = player.dimension.id;
  } catch {
    finish(comp, "hang_around_player", "failed", { cooldownTicks: 60 });
    return;
  }
  a.data = {
    playerId: player.id,
    nextUpdate: 0,
    nextFace: 0,
    endAt:
      now +
      clamp(
        180 + (traits.sociability ?? 5) * 28 - (traits.laziness ?? 5) * 6 + randomInt(0, 60),
        140,
        500
      ),
  };
  a.phase = "near";
  comp.navigator.navigateTo(player.location, {
    arriveRadius: 2.7,
    mode: snap.nearestDist > 9 ? "run" : "walk",
    dimId: playerDimension,
  });
  comp.currentThought = `hanging around ${player.name}`;
}

function endHangAround(comp, playerName, text, socialDelta, cooldownTicks) {
  finish(comp, "hang_around_player", "complete", {
    needs: { social: socialDelta },
    memory: { type: "hang", text, weight: 0.9 },
    stat: "hangs",
    thought: "glad I tagged along",
    cooldownTicks,
    markHangout: true,
    playerName,
  });
}

function tickHangAround(comp, a, now) {
  const player = resolvePlayerById(a.data.playerId);
  if (!player) {
    endHangAround(
      comp,
      "them",
      "looked around for someone who had stepped away",
      -18,
      160
    );
    return;
  }

  let pLoc;
  let pDim;
  try {
    pLoc = player.location;
    pDim = player.dimension.id;
  } catch {
    endHangAround(
      comp,
      "them",
      "lost track of someone while tagging along",
      -18,
      160
    );
    return;
  }

  const entity = comp.entity;
  const ownLoc = entity.location;
  const ownDim = entity.dimension.id;
  if (pDim !== ownDim) {
    endHangAround(
      comp,
      player.name,
      `lost track of ${player.name} when they went somewhere else`,
      -15,
      180
    );
    return;
  }

  const distance = dist3(pLoc, ownLoc);
  if (distance > 24) {
    endHangAround(
      comp,
      player.name,
      `lost track of ${player.name} while tagging along`,
      -18,
      180
    );
    return;
  }

  if (distance > 3.6) {
    if (now >= a.data.nextUpdate || !comp.navigator.active) {
      comp.navigator.navigateTo(pLoc, {
        arriveRadius: 2.7,
        mode: distance > 9 ? "run" : "walk",
        dimId: pDim,
      });
      a.data.nextUpdate = now + 20;
    }
  } else if (comp.navigator.active) {
    comp.navigator.stop();
    comp.navStatus = "idle";
  }

  if (distance <= 4.5 && now >= a.data.nextFace) {
    facePoint(entity, entityHead(player));
    a.data.nextFace = now + 40;
  }

  if (now >= a.data.endAt) {
    const traits = comp.profile.traits;
    finish(comp, "hang_around_player", "complete", {
      needs: { social: -(36 + (traits.sociability ?? 5) * 1.2) },
      memory: {
        type: "hang",
        text: `spent a little while hanging around ${player.name}`,
        weight: 1.1,
      },
      stat: "hangs",
      thought: "glad I tagged along",
      cooldownTicks: clamp(300 - (traits.sociability ?? 5) * 10, 160, 300),
      markHangout: true,
    });
  }
}

// ---------------------------------------------------------------------------
// Greet the player
// ---------------------------------------------------------------------------

function beginWave(comp, a, player, now, snap) {
  comp.navigator.stop();
  comp.navStatus = "idle";
  facePoint(comp.entity, entityHead(player));
  try {
    comp.entity.playAnimation("animation.player2.greet");
  } catch {
    // The animation is cosmetic; the wave still counts.
  }
  dialogue.sayGreeting(comp, player, snap || comp.perception);
  comp.state.lastGreetAt = Date.now();
  a.data.waved = true;
  a.data.waveUntil = now + 38;
  a.deadline = Math.max(a.deadline, a.data.waveUntil + 20);
  comp.currentThought = `saying hi to ${player.name}`;
  if (typeof comp.markDirty === "function") comp.markDirty("state");
}

function startGreet(comp, a, snap) {
  const player = snap && snap.nearestPlayer;
  if (!player || snap.nearestDist > 9) {
    finish(comp, "greet", "failed", {
      thought: "maybe later",
      cooldownTicks: 40,
    });
    return;
  }
  let dimId;
  let playerLoc;
  try {
    dimId = player.dimension.id;
    playerLoc = player.location;
  } catch {
    finish(comp, "greet", "failed", { thought: "maybe later", cooldownTicks: 40 });
    return;
  }
  a.data = {
    playerId: player.id,
    waved: false,
    nextUpdate: 0,
    waveUntil: 0,
  };
  a.phase = "approach";
  comp.navigator.navigateTo(playerLoc, {
    arriveRadius: 2.4,
    mode: "walk",
    dimId,
  });
  comp.currentThought = `going to say hi to ${player.name}`;
}

function tickGreet(comp, a, snap, now) {
  const player = resolvePlayerById(a.data.playerId);
  if (!player) {
    finish(comp, "greet", "failed", {
      thought: "maybe later",
      cooldownTicks: 50,
    });
    return;
  }
  let pLoc;
  let pDim;
  try {
    pLoc = player.location;
    pDim = player.dimension.id;
  } catch {
    finish(comp, "greet", "failed", { thought: "maybe later", cooldownTicks: 50 });
    return;
  }
  const ownDim = comp.entity.dimension.id;
  if (pDim !== ownDim) {
    finish(comp, "greet", "failed", { thought: "maybe later", cooldownTicks: 60 });
    return;
  }
  const distance = dist3(pLoc, comp.entity.location);

  if (!a.data.waved) {
    if (comp.navStatus === "arrived" || distance <= 3.0) {
      beginWave(comp, a, player, now, snap);
      return;
    }
    if (comp.navStatus === "failed") {
      if (distance <= 6.5) {
        beginWave(comp, a, player, now, snap);
      } else {
        finish(comp, "greet", "failed", {
          thought: "maybe later",
          cooldownTicks: 60,
        });
      }
      return;
    }
    if (now >= a.deadline) {
      finish(comp, "greet", "failed", {
        thought: "maybe later",
        cooldownTicks: 60,
      });
      return;
    }
    if (now >= a.data.nextUpdate) {
      if (distance > 3.2) {
        comp.navigator.navigateTo(pLoc, {
          arriveRadius: 2.4,
          mode: distance > 8 ? "run" : "walk",
          dimId: pDim,
        });
      }
      a.data.nextUpdate = now + 16;
    }
    return;
  }

  facePoint(comp.entity, entityHead(player));
  if (now >= a.data.waveUntil) {
    finish(comp, "greet", "complete", {
      needs: { social: -16 },
      memory: { type: "greet", text: `said hi to ${player.name}`, weight: 0.8 },
      stat: "greets",
      thought: "glad I said hello",
      cooldownTicks: 680,
    });
  }
}

// ---------------------------------------------------------------------------
// Cave excursions
// ---------------------------------------------------------------------------

function startCave(comp, a, snap) {
  if (!snap) {
    finish(comp, "cave", "failed", { cooldownTicks: 100 });
    return;
  }
  const map = exploration.getExploreMap(comp, snap);
  const entry = map && map.caves && map.caves[0];
  if (!entry) {
    finish(comp, "cave", "failed", {
      thought: "no cave worth the trip nearby",
      cooldownTicks: 140,
    });
    return;
  }
  const wary = traitOf(comp.profile, "bravery") < 5;
  if (wary && hazardNear(comp, snap.dimensionId, entry.spot, 5)) {
    finish(comp, "cave", "failed", {
      thought: "that cave looks like trouble",
      cooldownTicks: 130,
    });
    return;
  }
  a.data = { ...entry, torchUsed: false };
  a.phase = "traveling";
  comp.navigator.navigateTo(entry.spot, {
    arriveRadius: 1.0,
    mode: "walk",
    dimId: snap.dimensionId,
  });
  comp.currentThought = "going to peek into a cave";
  if (snap.nearestPlayer && snap.nearestDist <= 14 && chance(0.35)) {
    dialogue.sayBroadcast(comp, dialogue.caveEnterLine(comp));
  }
}

function tickCave(comp, a, snap, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "exploring";
      a.lookUntil = now + randomInt(80, 130);
      facePoint(comp.entity, a.data.lookAt);
      // Light placement: set down a torch at the cave mouth when carrying one.
      try {
        if (exploration.countTorches(comp) > 0) {
          let spot = a.data.torchSpot;
          if (!spot || !exploration.placeTorch(comp, spot)) {
            const loc = comp.entity.location;
            spot = { x: Math.floor(loc.x), y: Math.floor(loc.y), z: Math.floor(loc.z) };
            exploration.placeTorch(comp, spot);
          } else {
            a.data.torchUsed = true;
            a.data.lookAt = { x: spot.x + 0.5, y: spot.y + 0.4, z: spot.z + 0.5 };
          }
        }
      } catch {
        // A stubborn block never cancels the trip.
      }
      return;
    }
    if (comp.navStatus === "failed") {
      finish(comp, "cave", "failed", {
        thought: "couldn't find a way into that cave",
        cooldownTicks: 150,
      });
    }
    return;
  }

  if (now < a.lookUntil) return;
  if (snap && snap.nearestPlayer && snap.nearestDist <= 14 && chance(0.4)) {
    dialogue.sayBroadcast(comp, dialogue.caveLine(comp));
  }
  const traits = comp.profile.traits;
  finish(comp, "cave", "complete", {
    needs: {
      curiosity: -(28 + (traits.curiosity ?? 5) * 1.6),
      energy: -5,
    },
    memory: { type: "cave", text: "explored a dark cave mouth", weight: 1.4 },
    place: {
      kind: "cave",
      label: a.data.label || "a cave mouth",
      dimId: comp.entity.dimension.id,
      loc: comp.entity.location,
    },
    stat: "caves",
    thought: a.data.torchUsed
      ? "glad I brought a torch down here"
      : "glad I took a look in there",
    cooldownTicks: clamp(430 - (traits.curiosity ?? 5) * 18, 200, 430),
  });
}

// ---------------------------------------------------------------------------
// Landmarks and structures
// ---------------------------------------------------------------------------

function startLandmark(comp, a, snap) {
  if (!snap) {
    finish(comp, "landmark", "failed", { cooldownTicks: 100 });
    return;
  }
  const map = exploration.getExploreMap(comp, snap);
  const target = map && map.landmarks && map.landmarks[0];
  if (!target) {
    finish(comp, "landmark", "failed", {
      thought: "nothing built out here worth seeing",
      cooldownTicks: 160,
    });
    return;
  }
  if (traitOf(comp.profile, "bravery") < 5 && hazardNear(comp, snap.dimensionId, target.spot, 6)) {
    finish(comp, "landmark", "failed", {
      thought: "not going near that place",
      cooldownTicks: 140,
    });
    return;
  }
  a.data = { ...target };
  a.phase = "traveling";
  comp.navigator.navigateTo(target.spot, {
    arriveRadius: 1.1,
    mode: "walk",
    dimId: snap.dimensionId,
  });
  comp.currentThought = `going to see ${target.label}`;
}

function tickLandmark(comp, a, snap, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "admiring";
      a.lookUntil = now + randomInt(90, 140);
      facePoint(comp.entity, a.data.lookAt);
    } else if (comp.navStatus === "failed") {
      finish(comp, "landmark", "failed", {
        thought: "couldn't get over to that place",
        cooldownTicks: 150,
      });
    }
    return;
  }
  facePoint(comp.entity, a.data.lookAt);
  if (now < a.lookUntil) return;
  if (snap && snap.nearestPlayer && snap.nearestDist <= 14 && chance(0.5)) {
    dialogue.sayBroadcast(comp, dialogue.landmarkLine(comp, a.data.label));
  }
  const traits = comp.profile.traits;
  finish(comp, "landmark", "complete", {
    needs: {
      curiosity: -(26 + (traits.curiosity ?? 5) * 1.5),
      energy: -4,
    },
    memory: { type: "landmark", text: `went to see ${a.data.label}`, weight: 1.3 },
    place: {
      kind: "landmark",
      label: a.data.label,
      dimId: snap ? snap.dimensionId : comp.entity.dimension.id,
      loc: comp.entity.location,
    },
    stat: "landmarks",
    thought: `glad I saw ${a.data.label}`,
    cooldownTicks: clamp(380 - (traits.curiosity ?? 5) * 12, 200, 380),
  });
}

// ---------------------------------------------------------------------------
// Scenic viewpoints, sunrise and sunset
// ---------------------------------------------------------------------------

function skyEventFor(snap) {
  const time = snap ? snap.timeOfDay : 6000;
  if (time >= 10800 && time < 13400) return "sunset";
  if (time >= 22600 || time < 1100) return "sunrise";
  return "view";
}

function startViewpoint(comp, a, snap) {
  if (!snap) {
    finish(comp, "viewpoint", "failed", { cooldownTicks: 100 });
    return;
  }
  const map = exploration.getExploreMap(comp, snap);
  const target = map && map.viewpoints && map.viewpoints[0];
  if (!target) {
    finish(comp, "viewpoint", "failed", {
      thought: "no decent view around here",
      cooldownTicks: 140,
    });
    return;
  }
  const kind = skyEventFor(snap);
  a.data = { ...target, kind };
  a.phase = "traveling";
  comp.navigator.navigateTo(target.spot, {
    arriveRadius: 1.2,
    mode: "walk",
    dimId: snap.dimensionId,
  });
  comp.currentThought =
    kind === "sunset"
      ? "going to watch the sunset"
      : kind === "sunrise"
        ? "going to catch the sunrise"
        : "going to take in the view";
}

function tickViewpoint(comp, a, snap, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "watching";
      a.lookUntil =
        now + (a.data.kind === "view" ? randomInt(90, 140) : randomInt(140, 200));
      a.lookAt = a.data.lookAt;
      facePoint(comp.entity, a.lookAt);
    } else if (comp.navStatus === "failed") {
      finish(comp, "viewpoint", "failed", {
        thought: "couldn't reach that viewpoint",
        cooldownTicks: 140,
      });
    }
    return;
  }
  facePoint(comp.entity, a.lookAt);
  if (now < a.lookUntil) return;
  if (snap && snap.nearestPlayer && snap.nearestDist <= 14 && chance(0.55)) {
    dialogue.sayBroadcast(comp, dialogue.viewpointLine(comp, a.data.kind));
  }
  const traits = comp.profile.traits;
  const text =
    a.data.kind === "sunset"
      ? "watched the sunset from a high spot"
      : a.data.kind === "sunrise"
        ? "watched the sunrise in the quiet"
        : "took in a wide view from a high spot";
  finish(comp, "viewpoint", "complete", {
    needs: {
      curiosity: -(18 + (traits.creativity ?? 5) * 1.2),
      energy: -2,
    },
    memory: { type: "viewpoint", text, weight: 1.2 },
    place: {
      kind: "viewpoint",
      label: "a scenic overlook",
      dimId: snap ? snap.dimensionId : comp.entity.dimension.id,
      loc: comp.entity.location,
    },
    stat: "views",
    thought: "that was worth the walk",
    cooldownTicks: clamp(340 - (traits.curiosity ?? 5) * 10, 180, 340),
  });
}

// ---------------------------------------------------------------------------
// Sitting by a campfire
// ---------------------------------------------------------------------------

function startCampfire(comp, a, snap) {
  if (!snap) {
    finish(comp, "campfire", "failed", { cooldownTicks: 100 });
    return;
  }
  const map = exploration.getExploreMap(comp, snap);
  const target = map && map.campfires && map.campfires[0];
  if (!target) {
    finish(comp, "campfire", "failed", {
      thought: "no campfire around to sit by",
      cooldownTicks: 150,
    });
    return;
  }
  a.data = { ...target, sitUntil: 0 };
  a.phase = "traveling";
  comp.navigator.navigateTo(target.spot, {
    arriveRadius: 2.2,
    mode: "walk",
    dimId: snap.dimensionId,
  });
  comp.currentThought = "going to sit by the campfire";
}

function tickCampfire(comp, a, snap, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "sitting";
      a.data.sitUntil = now + randomInt(130, 220) + (snap && snap.isNight ? 90 : 0);
      facePoint(comp.entity, a.data.lookAt);
      dialogue.sayBroadcast(comp, dialogue.campfireLine(comp));
    } else if (comp.navStatus === "failed") {
      finish(comp, "campfire", "failed", {
        thought: "couldn't get to that fire",
        cooldownTicks: 150,
      });
    }
    return;
  }
  facePoint(comp.entity, a.data.lookAt);
  if (now < a.data.sitUntil) return;
  const traits = comp.profile.traits;
  finish(comp, "campfire", "complete", {
    needs: {
      energy: 6,
      social: -6,
      curiosity: -(6 + (traits.laziness ?? 5)),
    },
    memory: { type: "campfire", text: "sat by a warm campfire for a while", weight: 1.0 },
    place: {
      kind: "campfire",
      label: "a campfire",
      dimId: snap ? snap.dimensionId : comp.entity.dimension.id,
      loc: comp.entity.location,
    },
    stat: "campfires",
    thought: "warm and cozy",
    cooldownTicks: clamp(380 - (traits.laziness ?? 5) * 14, 200, 380),
  });
}

// ---------------------------------------------------------------------------
// Wandering around the player's base
// ---------------------------------------------------------------------------

function startWanderBase(comp, a, snap) {
  if (!snap) {
    finish(comp, "wander_base", "failed", { cooldownTicks: 80 });
    return;
  }
  const map = exploration.getExploreMap(comp, snap);
  const base = map && map.playerBase;
  if (!base) {
    finish(comp, "wander_base", "failed", {
      thought: "not sure where their place is yet",
      cooldownTicks: 120,
    });
    return;
  }
  const dim = comp.entity.dimension;
  const spot =
    findRandomStandingSpot(
      dim,
      { x: base.center.x, y: base.center.y, z: base.center.z },
      1.2,
      4.5,
      {
        tries: 12,
        avoid: (position) => hazardNear(comp, dim.id, position, 4),
      }
    ) || base.spot;
  a.data = { base, spot };
  a.phase = "traveling";
  comp.navigator.navigateTo(spot, {
    arriveRadius: 1.2,
    mode: "walk",
    dimId: snap.dimensionId,
  });
  comp.currentThought = "wandering around the base";
  if (snap.nearestPlayer && snap.nearestDist <= 16 && chance(0.35)) {
    dialogue.sayBroadcast(comp, dialogue.baseWanderLine(comp));
  }
}

function tickWanderBase(comp, a, snap, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "looking";
      a.lookUntil = now + randomInt(40, 70);
    } else if (comp.navStatus === "failed") {
      finish(comp, "wander_base", "failed", {
        thought: "changed my mind about that stroll",
        cooldownTicks: 90,
      });
    }
    return;
  }
  if (now < a.lookUntil) return;
  const traits = comp.profile.traits;
  finish(comp, "wander_base", "complete", {
    needs: {
      social: -(6 + (traits.sociability ?? 5)),
      curiosity: -(8 + (traits.playfulness ?? 5) * 0.6),
      energy: -2,
    },
    memory: { type: "base", text: "wandered around the player's base", weight: 0.7 },
    stat: "baseWanders",
    thought: "nice place they've got here",
    cooldownTicks: 240,
  });
}

// ---------------------------------------------------------------------------
// Returning home
// ---------------------------------------------------------------------------

function startGoHome(comp, a, snap) {
  const home = comp.memory ? comp.memory.home : null;
  let dim;
  try {
    dim = comp.entity.dimension;
  } catch {
    finish(comp, "go_home", "failed", { cooldownTicks: 120 });
    return;
  }
  if (!home || home.dim !== dim.id) {
    finish(comp, "go_home", "failed", {
      thought: "nothing pulling me home right now",
      cooldownTicks: 140,
    });
    return;
  }
  const distance = horizDist(home, comp.entity.location);
  if (distance <= 3) {
    finish(comp, "go_home", "failed", {
      thought: "I'm already home, more or less",
      cooldownTicks: 140,
    });
    return;
  }
  a.data = { home };
  a.phase = "traveling";
  comp.navigator.navigateTo(
    { x: home.x, y: home.y, z: home.z, dimId: home.dim },
    { arriveRadius: 1.4, mode: distance > 14 ? "run" : "walk" }
  );
  comp.currentThought = "heading home";
  if (snap && snap.nearestPlayer && snap.nearestDist <= 14 && chance(0.25)) {
    dialogue.sayBroadcast(comp, dialogue.goHomeLine(comp));
  }
}

function tickGoHome(comp, a, snap, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "settling";
      a.settleUntil = now + randomInt(40, 70);
    } else if (comp.navStatus === "failed") {
      finish(comp, "go_home", "failed", {
        thought: "I'll find my way home later",
        cooldownTicks: 150,
      });
    }
    return;
  }
  if (now < a.settleUntil) return;
  finish(comp, "go_home", "complete", {
    needs: { energy: 2, curiosity: -4 },
    memory: { type: "home", text: "headed home and settled in for a bit", weight: 0.6 },
    stat: "homecomings",
    thought: "good to be back",
    cooldownTicks: 380,
  });
}

// ---------------------------------------------------------------------------
// Sleeping at night in a known bed
// ---------------------------------------------------------------------------

function startSleep(comp, a, snap) {
  const now = system.currentTick;
  if (!snap || !snap.isNight) {
    finish(comp, "sleep", "failed", {
      thought: "not sleepy while the sun's up",
      cooldownTicks: 160,
    });
    return;
  }
  const bed = exploration.getBedNearHome(comp, now);
  if (!bed) {
    if (snap.nearestPlayer && snap.nearestDist <= 12 && chance(0.3)) {
      dialogue.sayBroadcast(comp, dialogue.sleepNoBedLine(comp));
    }
    finish(comp, "sleep", "failed", {
      thought: "no bed of mine around here yet",
      cooldownTicks: 220,
    });
    return;
  }
  a.data = { bed };
  a.phase = "traveling";
  comp.navigator.navigateTo(bed.spot, {
    arriveRadius: 1.6,
    mode: "walk",
    dimId: comp.entity.dimension.id,
  });
  comp.currentThought = "going to bed";
  if (snap.nearestPlayer && snap.nearestDist <= 12 && chance(0.35)) {
    dialogue.sayBroadcast(comp, dialogue.sleepLine(comp));
  }
}

function tickSleep(comp, a, snap, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "sleeping";
      a.sleepUntil = now + 420;
      facePoint(comp.entity, {
        x: a.data.bed.block.x + 0.5,
        y: a.data.bed.block.y + 0.5,
        z: a.data.bed.block.z + 0.5,
      });
    } else if (comp.navStatus === "failed") {
      finish(comp, "sleep", "failed", {
        thought: "couldn't get to my bed",
        cooldownTicks: 180,
      });
    }
    return;
  }

  const morning = Boolean(snap && snap.timeLabel !== "night" && now - a.startedAt > 120);
  if (!morning && now < a.sleepUntil) return;
  if (snap && snap.nearestPlayer && snap.nearestDist <= 12 && chance(0.45)) {
    dialogue.sayBroadcast(comp, dialogue.wakeLine(comp));
  }
  finish(comp, "sleep", "complete", {
    needs: { energy: 42, curiosity: 4 },
    memory: { type: "sleep", text: "slept properly in a bed at home", weight: 1.0 },
    stat: "sleeps",
    thought: "rested and ready",
    cooldownTicks: 620,
  });
}

// ---------------------------------------------------------------------------
// Building from blueprints
// ---------------------------------------------------------------------------

function findBuildSite(comp, blueprint) {
  const dim = comp.entity.dimension;
  const loc = comp.entity.location;
  for (let attempt = 0; attempt < 10; attempt++) {
    const stand = findRandomStandingSpot(dim, loc, 1.5, 4.0, {
      tries: 6,
      avoid: (position) => hazardNear(comp, dim.id, position, 4),
    });
    if (!stand) continue;
    const angle = (attempt / 10) * Math.PI * 2 + Math.random() * 0.7;
    const offset = 2.4 + Math.random() * 1.2;
    const wanted = {
      x: stand.x + Math.cos(angle) * offset,
      y: stand.y,
      z: stand.z + Math.sin(angle) * offset,
    };
    const siteSpot = findStandingSpotNear(dim, wanted, 1);
    if (!siteSpot) continue;
    const baseX = Math.floor(siteSpot.x);
    const baseY = Math.floor(siteSpot.y);
    const baseZ = Math.floor(siteSpot.z);
    const standX = Math.floor(stand.x);
    const standY = Math.floor(stand.y);
    const standZ = Math.floor(stand.z);
    let ok = true;
    for (const cell of blueprint.cells) {
      const cx = baseX + cell.dx;
      const cy = baseY + cell.dy - 1;
      const cz = baseZ + cell.dz;
      // Never build into the space the companion is standing in.
      if (cx === standX && cz === standZ && cy >= standY && cy <= standY + 1) {
        ok = false;
        break;
      }
      const block = getBlockSafe(dim, cx, cy, cz);
      if (!block) {
        ok = false;
        break;
      }
      const id = shortId(block.typeId);
      if (isWaterId(id) || (id !== "air" && id !== "cave_air" && !isPassableId(id))) {
        ok = false;
        break;
      }
      if (cell.kind === "block" && cell.dy === 1) {
        const support = getBlockSafe(dim, cx, cy - 1, cz);
        if (!support) {
          ok = false;
          break;
        }
        const supportId = shortId(support.typeId);
        if (isPassableId(supportId) || isWaterId(supportId) || isLavaId(supportId)) {
          ok = false;
          break;
        }
      }
    }
    if (!ok) continue;
    const below = getBlockSafe(dim, baseX, baseY - 1, baseZ);
    if (!below) continue;
    const belowId = shortId(below.typeId);
    if (!belowId || isPassableId(belowId) || isWaterId(belowId) || isLavaId(belowId)) continue;
    return { x: baseX, y: baseY, z: baseZ };
  }
  return null;
}

function finishBuild(comp, a, snap, partial) {
  const blueprint = a.data.blueprint;
  const label = blueprint.label;
  const playerNear =
    snap && snap.nearestPlayer && snap.nearestDist <= 14 ? snap.nearestPlayer : null;
  let dimId = "minecraft:overworld";
  let loc = comp.entity.location;
  try {
    dimId = comp.entity.dimension.id;
    loc = comp.entity.location;
  } catch {
    // Defaults are fine.
  }
  if (partial) {
    finish(comp, "build", "failed", {
      thought: "ran out of materials partway",
      memory: { type: "build", text: `started ${label} but ran out of materials`, weight: 0.6 },
      cooldownTicks: 160,
    });
    return;
  }
  if (playerNear) {
    memoryLib.recordEvent(
      comp.memory,
      "build",
      `built ${label} while ${playerNear.name} kept me company`,
      { weight: 1.6 }
    );
    memoryLib.adjustBond(comp.memory, 4);
    comp.markDirty("memory");
  }
  dialogue.sayBroadcast(comp, dialogue.buildDoneLine(comp, label, playerNear ? playerNear.name : null), {
    minGap: 20,
  });
  finish(comp, "build", "complete", {
    needs: { energy: -6, curiosity: -8 },
    memory: { type: "build", text: `built ${label}`, weight: 1.5 },
    place: { kind: "build", label, dimId, loc },
    stat: "builds",
    thought: `proud of ${label}`,
    cooldownTicks: 460,
  });
}

function startBuild(comp, a, snap) {
  if (!snap) {
    finish(comp, "build", "failed", { cooldownTicks: 100 });
    return;
  }
  const blueprint = crafting.chooseBlueprint(comp);
  if (!blueprint) {
    finish(comp, "build", "failed", {
      thought: "nothing I can build with what I've got",
      cooldownTicks: 180,
    });
    return;
  }
  if (blueprint.kind === "campfire") {
    if (!crafting.craftCampfire(comp)) {
      finish(comp, "build", "failed", {
        thought: "missing something for a campfire",
        cooldownTicks: 180,
      });
      return;
    }
  } else {
    if (blueprint.kind === "lookout" && crafting.countItem(comp, "minecraft:torch") < 1) {
      crafting.ensureTorches(comp, 1);
    }
    let guard = 0;
    while (
      crafting.plankCount(comp) + crafting.cobbleCount(comp) < blueprint.needBlocks &&
      guard < 6
    ) {
      if (!crafting.craftPlanks(comp)) break;
      guard++;
    }
    if (crafting.plankCount(comp) + crafting.cobbleCount(comp) < blueprint.needBlocks) {
      finish(comp, "build", "failed", {
        thought: "not enough building material after all",
        cooldownTicks: 160,
      });
      return;
    }
  }
  const site = findBuildSite(comp, blueprint);
  if (!site) {
    finish(comp, "build", "failed", {
      thought: "no good spot to build here",
      cooldownTicks: 140,
    });
    return;
  }
  a.data = { blueprint, site, placed: 0 };
  a.phase = "working";
  a.nextPlaceTick = system.currentTick + 12;
  comp.currentThought = `building ${blueprint.label}`;
  if (snap.nearestPlayer && snap.nearestDist <= 14 && chance(0.35)) {
    dialogue.sayBroadcast(comp, dialogue.buildStartLine(comp, blueprint.label));
  }
}

function tickBuild(comp, a, snap, now) {
  if (now < a.nextPlaceTick) return;
  const cells = a.data.blueprint.cells;
  const dim = comp.entity.dimension;
  while (a.data.placed < cells.length) {
    const cell = cells[a.data.placed];
    const pos = {
      x: a.data.site.x + cell.dx,
      y: a.data.site.y + cell.dy - 1,
      z: a.data.site.z + cell.dz,
    };
    const block = getBlockSafe(dim, pos.x, pos.y, pos.z);
    if (!block) break;
    let itemId = null;
    let placeType = null;
    if (cell.kind === "block") {
      itemId = crafting.chooseBuildingItem(comp);
      if (!itemId) break;
      placeType = itemId;
    } else if (cell.kind === "torch") {
      if (crafting.countItem(comp, "minecraft:torch") < 1) {
        a.data.placed++;
        continue;
      }
      itemId = "minecraft:torch";
      placeType = itemId;
    } else if (cell.kind === "campfire") {
      if (crafting.countItem(comp, "minecraft:campfire") < 1) {
        a.data.placed++;
        continue;
      }
      itemId = "minecraft:campfire";
      placeType = itemId;
    }
    if (!itemId || !placeType) break;
    const existingId = shortId(block.typeId);
    if (existingId !== "air" && existingId !== "cave_air" && !isPassableId(existingId)) break;
    if (a.data.placed >= 0) {
      // Torches need support; only place when a block is underneath.
      if (cell.kind === "torch") {
        const below = getBlockSafe(dim, pos.x, pos.y - 1, pos.z);
        if (!below || isPassableId(shortId(below.typeId))) {
          a.data.placed++;
          continue;
        }
      }
    }
    if (crafting.takeItem(comp, itemId, 1) < 1) break;
    try {
      block.setType(placeType);
    } catch {
      crafting.giveItem(comp, itemId, 1);
      break;
    }
    a.data.placed++;
    a.nextPlaceTick = now + 9;
    facePoint(comp.entity, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 });
    try {
      dim.playSound(cell.kind === "block" ? "dig.wood" : "dig.stone", {
        x: pos.x + 0.5,
        y: pos.y + 0.5,
        z: pos.z + 0.5,
      }, { volume: 0.7, pitch: 0.9 + Math.random() * 0.2 });
    } catch {
      // Sound is cosmetic.
    }
    if (a.data.placed >= cells.length) {
      finishBuild(comp, a, snap, false);
      return;
    }
    return;
  }
  if (a.data.placed >= 2) {
    finishBuild(comp, a, snap, true);
  } else {
    finish(comp, "build", "failed", {
      thought: "couldn't make a start on that build",
      cooldownTicks: 120,
    });
  }
}

// ---------------------------------------------------------------------------
// Farming at home
// ---------------------------------------------------------------------------

const CROPS = Object.freeze({
  wheat: { seed: "minecraft:wheat_seeds", produce: "minecraft:wheat" },
  carrots: { seed: "minecraft:carrot", produce: "minecraft:carrot" },
  potatoes: { seed: "minecraft:potato", produce: "minecraft:potato" },
  beetroots: { seed: "minecraft:beetroot_seeds", produce: "minecraft:beetroot" },
});

function scanFarmBlocks(dim, center, radius) {
  const crops = [];
  const farmland = [];
  const soil = [];
  const bx = Math.floor(center.x);
  const by = Math.floor(center.y);
  const bz = Math.floor(center.z);
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dy = -2; dy <= 3; dy++) {
        const x = bx + dx;
        const y = by + dy;
        const z = bz + dz;
        const block = getBlockSafe(dim, x, y, z);
        if (!block) continue;
        const id = shortId(block.typeId);
        if (CROPS[id]) {
          let growth = 7;
          try {
            const value = block.permutation.getState("growth");
            if (Number.isFinite(Number(value))) growth = Number(value);
          } catch {
            growth = 7;
          }
          crops.push({ x, y, z, id, growth, block });
        } else if (id === "farmland") {
          farmland.push({ x, y, z, block });
        } else if (!crops.length && (id === "grass_block" || id === "dirt")) {
          const above = getBlockSafe(dim, x, y + 1, z);
          if (above && isPassableId(shortId(above.typeId))) soil.push({ x, y, z });
        }
      }
    }
  }
  return { crops, farmland, soil };
}

function farmWorkStep(comp, a, now) {
  const dim = comp.entity.dimension;
  const home = comp.memory.home;
  if (!home) return false;
  const plot = scanFarmBlocks(dim, home, 5);

  const mature = plot.crops.find((crop) => crop.growth >= 7);
  if (mature) {
    const info = CROPS[mature.id];
    try {
      mature.block.setType("minecraft:air");
    } catch {
      return true;
    }
    crafting.giveItem(comp, info.produce, randomInt(1, 3));
    if (mature.id === "wheat" || mature.id === "beetroots") {
      crafting.giveItem(comp, info.seed, randomInt(1, 2));
    }
    memoryLib.bumpStat(comp.memory, "farms");
    comp.markDirty("memory");
    a.data.harvested++;
    if (crafting.countItem(comp, info.seed) > 0) {
      crafting.takeItem(comp, info.seed, 1);
      try {
        mature.block.setType(`minecraft:${mature.id}`);
      } catch {
        // The harvested item still counts.
      }
    }
    return true;
  }

  if (crafting.countItem(comp, "minecraft:wheat_seeds") > 0) {
    for (const tile of plot.farmland.slice(0, 12)) {
      const above = getBlockSafe(dim, tile.x, tile.y + 1, tile.z);
      if (!above) continue;
      const id = shortId(above.typeId);
      if (id !== "air" && id !== "cave_air") continue;
      if (crafting.takeItem(comp, "minecraft:wheat_seeds", 1) < 1) break;
      try {
        above.setType("minecraft:wheat");
        a.data.planted++;
        return true;
      } catch {
        crafting.giveItem(comp, "minecraft:wheat_seeds", 1);
        break;
      }
    }
  }

  if (
    plot.farmland.length < 2 &&
    plot.crops.length < 2 &&
    crafting.bestToolTier(comp, "hoe") >= 1
  ) {
    for (const tile of plot.soil.slice(0, 8)) {
      const block = getBlockSafe(dim, tile.x, tile.y, tile.z);
      const above = getBlockSafe(dim, tile.x, tile.y + 1, tile.z);
      if (!block || !above) continue;
      try {
        if (shortId(above.typeId) !== "air") above.setType("minecraft:air");
        block.setType("minecraft:farmland");
        a.data.tilled++;
        try {
          dim.playSound("use.gravel", { x: tile.x + 0.5, y: tile.y + 1, z: tile.z + 0.5 }, { volume: 0.6 });
        } catch {
          // Sound is cosmetic.
        }
        return true;
      } catch {
        // Try another spot on the next step.
      }
    }
  }

  let watered = 0;
  for (const tile of plot.farmland.slice(0, 6)) {
    try {
      const states = tile.block.permutation.getAllStates();
      if (states && Number(states.moisture ?? 7) < 7) {
        tile.block.setPermutation(
          BlockPermutation.resolve("minecraft:farmland", { ...states, moisture: 7 })
        );
        watered++;
      }
    } catch {
      // Ignore a stubborn block.
    }
  }
  if (watered > 0) {
    a.data.watered++;
    try {
      dim.playSound("bucket.fill_water", { x: home.x, y: home.y, z: home.z }, { volume: 0.5 });
    } catch {
      // Sound is cosmetic.
    }
    return true;
  }
  void now;
  return false;
}

function startFarm(comp, a, snap) {
  const entity = comp.entity;
  const dim = entity.dimension;
  const home = comp.memory ? comp.memory.home : null;
  if (!home || home.dim !== dim.id) {
    finish(comp, "farm", "failed", {
      thought: "I don't have a home to farm around yet",
      cooldownTicks: 160,
    });
    return;
  }
  const homeDist = horizDist(home, entity.location);
  if (homeDist > 28) {
    finish(comp, "farm", "failed", {
      thought: "my patch is too far away right now",
      cooldownTicks: 140,
    });
    return;
  }
  crafting.ensureTool(comp, "hoe", 1);
  const plot = scanFarmBlocks(dim, home, 5);
  const hasSeeds = crafting.countItem(comp, "minecraft:wheat_seeds") > 0;
  const hasHoe = crafting.bestToolTier(comp, "hoe") >= 1;
  if (
    plot.crops.length === 0 &&
    plot.farmland.length === 0 &&
    !(hasSeeds && hasHoe && plot.soil.length > 0)
  ) {
    finish(comp, "farm", "failed", {
      thought: "nothing to tend at home yet",
      cooldownTicks: 180,
    });
    return;
  }
  const spot =
    findStandingSpotNear(dim, { x: home.x, y: home.y, z: home.z }, 2) ||
    findStandingSpotNear(dim, entity.location, 2) || { x: home.x, y: home.y, z: home.z };
  a.data = { harvested: 0, planted: 0, tilled: 0, watered: 0, steps: 0, emptyScans: 0 };
  a.phase = "traveling";
  a.nextWork = 0;
  comp.navigator.navigateTo(spot, { arriveRadius: 1.8, mode: "walk", dimId: dim.id });
  comp.currentThought = homeDist > 3 ? "heading home to tend the farm" : "tending the farm";
  if (snap && snap.nearestPlayer && snap.nearestDist <= 14 && chance(0.3)) {
    dialogue.sayBroadcast(comp, dialogue.farmLine(comp));
  }
}

function tickFarm(comp, a, snap, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived" || now - a.startedAt > 140) {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "working";
      a.nextWork = now + 10;
    } else if (comp.navStatus === "failed") {
      a.phase = "working";
      a.nextWork = now + 10;
    }
    return;
  }
  if (now < a.nextWork) return;
  if (a.data.steps >= 12 || now - a.startedAt > 360) {
    const didWork =
      a.data.harvested + a.data.planted + a.data.tilled + a.data.watered > 0;
    if (!didWork) {
      finish(comp, "farm", "failed", {
        thought: "the farm didn't need me today",
        cooldownTicks: 200,
      });
      return;
    }
    const parts = [];
    if (a.data.harvested > 0) parts.push(`brought in ${a.data.harvested} harvest${a.data.harvested > 1 ? "s" : ""}`);
    if (a.data.planted > 0) parts.push("planted seeds");
    if (a.data.tilled > 0) parts.push("broke new ground");
    if (a.data.watered > 0) parts.push("watered the beds");
    dialogue.sayBroadcast(comp, dialogue.farmLine(comp), { minGap: 25 });
    finish(comp, "farm", "complete", {
      needs: { energy: -4, curiosity: -5 },
      memory: {
        type: "farm",
        text: `tended the farm at home${parts.length ? ` — ${parts.join(", ")}` : ""}`,
        weight: 1.1,
      },
      place: {
        kind: "farm",
        label: "the farm at home",
        dimId: comp.entity.dimension.id,
        loc: comp.entity.location,
      },
      thought: "glad I checked on the farm",
      cooldownTicks: 360 + randomInt(0, 60),
    });
    return;
  }
  a.data.steps++;
  a.nextWork = now + 12;
  const worked = farmWorkStep(comp, a, now);
  if (!worked) {
    a.data.emptyScans++;
    if (a.data.emptyScans >= 2) a.data.steps = 12;
  }
  void snap;
}

// ---------------------------------------------------------------------------
// Fishing
// ---------------------------------------------------------------------------

const FISH_LOOT_COMMON = ["minecraft:cod", "minecraft:salmon"];
const FISH_LOOT_OTHER = ["minecraft:pufferfish", "minecraft:tropical_fish"];
const FISH_LOOT_JUNK = ["minecraft:kelp", "minecraft:leather", "minecraft:bowl", "minecraft:string", "minecraft:stick"];
const FISH_LOOT_TREASURE = ["minecraft:name_tag", "minecraft:iron_nugget"];

function fishingLoot() {
  const roll = Math.random();
  if (roll < 0.58) return pickOf(FISH_LOOT_COMMON);
  if (roll < 0.74) return pickOf(FISH_LOOT_OTHER);
  if (roll < 0.92) return pickOf(FISH_LOOT_JUNK);
  return pickOf(FISH_LOOT_TREASURE);
}

function pickOf(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function startFish(comp, a, snap) {
  if (!snap) {
    finish(comp, "fish", "failed", { cooldownTicks: 80 });
    return;
  }
  const map = exploration.getExploreMap(comp, snap);
  const spots = map && map.waterSpots ? map.waterSpots : [];
  if (spots.length === 0) {
    finish(comp, "fish", "failed", {
      thought: "no water close enough to fish in",
      cooldownTicks: 140,
    });
    return;
  }
  let chosen = spots[0];
  let bestWeight = -1;
  for (const spot of spots) {
    let weight = 0;
    for (const place of comp.memory.places || []) {
      if (place.kind === "fishing_spot" && horizDist(place, spot.water) <= 4) {
        weight = Math.max(weight, place.count || 1);
      }
    }
    if (weight > bestWeight) {
      bestWeight = weight;
      chosen = spot;
    }
  }
  a.data = { spot: chosen.spot, water: chosen.water, lookAt: chosen.lookAt, weight: bestWeight };
  a.phase = "traveling";
  comp.navigator.navigateTo(chosen.spot, {
    arriveRadius: 1.3,
    mode: "walk",
    dimId: snap.dimensionId,
  });
  comp.currentThought = "going to find a quiet spot to fish";
}

function tickFish(comp, a, snap, now) {
  if (a.phase === "traveling") {
    if (comp.navStatus === "arrived") {
      comp.navigator.stop();
      comp.navStatus = "idle";
      a.phase = "casting";
      a.castUntil = now + randomInt(70, 130);
      facePoint(comp.entity, a.data.lookAt);
      comp.currentThought = "fishing";
      try {
        comp.entity.playAnimation("animation.player2.greet");
      } catch {
        // The gesture is optional.
      }
    } else if (comp.navStatus === "failed") {
      finish(comp, "fish", "failed", {
        thought: "couldn't get to the water's edge",
        cooldownTicks: 120,
      });
    }
    return;
  }
  facePoint(comp.entity, a.data.lookAt);
  if (now < a.castUntil) return;

  const traits = comp.profile.traits;
  const chanceBase =
    0.55 +
    (traits.playfulness ?? 5) * 0.02 +
    (snap && snap.weather === "Rain" ? 0.1 : 0) +
    (snap && snap.isNight ? -0.05 : 0) +
    Math.min(a.data.weight || 0, 5) * 0.02;
  memoryLib.recordPlace(
    comp.memory,
    comp.entity.dimension.id,
    a.data.spot,
    "fishing_spot",
    "a quiet fishing spot"
  );
  comp.markDirty("memory");
  if (Math.random() > chanceBase) {
    dialogue.sayBroadcast(comp, dialogue.fishMissLine(comp), { minGap: 20 });
    finish(comp, "fish", "complete", {
      needs: { energy: -3, curiosity: -3 },
      memory: { type: "fish", text: "fished for a while but nothing bit", weight: 0.4 },
      thought: "better luck next cast",
      cooldownTicks: 220,
    });
    return;
  }
  const loot = fishingLoot();
  crafting.giveItem(comp, loot, 1);
  const itemLabel = shortId(loot).replace(/_/g, " ");
  const isFish = FISH_LOOT_COMMON.includes(loot) || FISH_LOOT_OTHER.includes(loot);
  if (isFish) {
    memoryLib.addPreference(comp.memory, "fish", shortId(loot));
    memoryLib.bumpStat(comp.memory, "fishCaught");
    comp.markDirty("memory");
    dialogue.sayBroadcast(comp, dialogue.fishCatchLine(comp, itemLabel), { minGap: 10 });
  } else if (FISH_LOOT_TREASURE.includes(loot)) {
    dialogue.sayBroadcast(comp, dialogue.fishSpecialLine(comp, itemLabel), { minGap: 10 });
  } else {
    dialogue.sayBroadcast(comp, dialogue.fishSpecialLine(comp, itemLabel), { minGap: 10 });
  }
  finish(comp, "fish", "complete", {
    needs: { energy: -3, curiosity: -8 },
    memory: { type: "fish", text: isFish ? `caught a ${itemLabel}` : `fished up ${itemLabel}`, weight: 0.9 },
    thought: isFish ? "not a bad catch" : "well, that's something",
    cooldownTicks: 300,
  });
}

// ---------------------------------------------------------------------------
// Games: races, hide-and-seek and shared expeditions
// ---------------------------------------------------------------------------

function startGame(comp, a, snap) {
  const now = system.currentTick;
  const type = a.data.gameType || games.pickGameType(comp);
  let player = null;
  if (a.data.playerId) {
    player = resolvePlayerById(a.data.playerId);
  } else if (snap && snap.nearestPlayer && snap.nearestDist <= 14) {
    player = snap.nearestPlayer;
  }
  if (!player || !player.isValid) {
    finish(comp, "game", "failed", {
      thought: "nobody around to play with",
      cooldownTicks: 160,
    });
    return;
  }
  let pLoc;
  let pDim;
  try {
    pLoc = player.location;
    pDim = player.dimension.id;
  } catch {
    finish(comp, "game", "failed", { cooldownTicks: 160 });
    return;
  }
  if (pDim !== comp.entity.dimension.id) {
    finish(comp, "game", "failed", { cooldownTicks: 160 });
    return;
  }
  a.data.playerId = player.id;
  a.data.partnerName = player.name || "friend";
  a.data.gameType = type;

  if (type === "race") {
    const finishSpot = games.findRaceFinish(comp, player);
    if (!finishSpot) {
      finish(comp, "game", "failed", {
        thought: "couldn't find a fair finish line",
        cooldownTicks: 120,
      });
      return;
    }
    a.data.phase = "countdown";
    a.data.finish = finishSpot;
    const rematch =
      comp.lastGame && comp.lastGame.type === "race" && comp.lastGame.result === "lost";
    const cheat = traitOf(comp.profile, "mischievousness") >= 7 && Math.random() < 0.35;
    a.data.goAt = now + (cheat ? 22 : 50);
    comp.navigator.stop();
    comp.navStatus = "idle";
    facePoint(comp.entity, finishSpot.spot);
    if (rematch) {
      dialogue.sendTo(comp, dialogue.rematchIntroLine(comp, player.name || "friend"), player);
    } else if (cheat) {
      dialogue.sendTo(comp, dialogue.raceCheatLine(comp), player);
    } else {
      dialogue.sendTo(comp, dialogue.raceIntroLine(comp), player);
    }
    comp.currentThought = `racing ${player.name}`;
    return;
  }

  if (type === "hide") {
    const role = Math.random() < 0.5 ? "seeker" : "hider";
    a.data.role = role;
    if (role === "seeker") {
      a.data.phase = "countdown";
      a.data.goAt = now + 60;
      comp.navigator.stop();
      comp.navStatus = "idle";
      facePoint(comp.entity, entityHead(player));
      dialogue.sendTo(comp, dialogue.hideSeekIntroLine(comp, "seeker"), player);
      comp.currentThought = `counting for hide-and-seek`;
      return;
    }
    const spot = games.findHidingSpot(comp);
    if (!spot) {
      finish(comp, "game", "failed", {
        thought: "no good hiding spots around",
        cooldownTicks: 120,
      });
      return;
    }
    a.data.phase = "to-hide";
    a.data.hideSpot = spot;
    comp.navigator.navigateTo(spot, {
      arriveRadius: 0.9,
      mode: "run",
      dimId: comp.entity.dimension.id,
    });
    dialogue.sendTo(comp, dialogue.hideSeekIntroLine(comp, "hider"), player);
    comp.currentThought = "finding a hiding spot";
    return;
  }

  // Expedition
  a.data.phase = "expedition";
  a.data.endAt = now + randomInt(240, 340);
  a.data.nextTorch = 0;
  a.data.nextFollow = 0;
  dialogue.sendTo(comp, dialogue.expeditionStartLine(comp, player.name || "friend"), player);
  comp.currentThought = `out exploring with ${player.name}`;
  void pLoc;
}

function cancelGame(comp, kid) {
  finish(comp, "game", "failed", {
    thought: "the game fizzled out",
    cooldownTicks: 140,
  });
  void kid;
}

function tickGame(comp, a, snap, now) {
  const player = resolvePlayerById(a.data.playerId);
  if (!player) {
    cancelGame(comp, "gone");
    return;
  }
  let pLoc;
  let pDim;
  try {
    pLoc = player.location;
    pDim = player.dimension.id;
  } catch {
    cancelGame(comp, "gone");
    return;
  }
  const dimId = comp.entity.dimension.id;
  if (pDim !== dimId) {
    cancelGame(comp, "dim");
    return;
  }
  const ownLoc = comp.entity.location;
  const type = a.data.gameType;

  if (type === "race") {
    if (a.data.phase === "countdown") {
      facePoint(comp.entity, a.data.finish.spot);
      if (now >= a.data.goAt) {
        a.data.phase = "racing";
        comp.navigator.navigateTo(a.data.finish.spot, {
          arriveRadius: 1.8,
          mode: "run",
          dimId,
        });
      }
      return;
    }
    const playerWon = horizDist(pLoc, a.data.finish.spot) <= 2.4;
    const companionWon = comp.navStatus === "arrived";
    if (!playerWon && !companionWon) {
      if (comp.navStatus === "failed") {
        dialogue.sendTo(comp, dialogue.raceLoseLine(comp, a.data.partnerName), player);
        games.recordGameResult(comp, "race", a.data.partnerName, "lost");
        finish(comp, "game", "complete", {
          needs: { energy: -6, social: -8 },
          thought: "you win this one",
          cooldownTicks: 380,
        });
        return;
      }
      if (dist3(pLoc, ownLoc) > 34 || now - a.startedAt > 360) {
        cancelGame(comp, "time");
      }
      return;
    }
    if (companionWon && !playerWon) {
      dialogue.sendTo(comp, dialogue.raceWinLine(comp, a.data.partnerName), player);
      games.recordGameResult(comp, "race", a.data.partnerName, "won");
      comp.navigator.stop();
      comp.navStatus = "idle";
      finish(comp, "game", "complete", {
        needs: { energy: -6, social: -10 },
        thought: "won the race",
        cooldownTicks: 420,
      });
    } else {
      dialogue.sendTo(comp, dialogue.raceLoseLine(comp, a.data.partnerName), player);
      games.recordGameResult(comp, "race", a.data.partnerName, "lost");
      comp.navigator.stop();
      comp.navStatus = "idle";
      finish(comp, "game", "complete", {
        needs: { energy: -6, social: -8 },
        thought: "good race, even if I lost",
        cooldownTicks: 380,
      });
    }
    return;
  }

  if (type === "hide") {
    if (a.data.role === "seeker") {
      if (a.data.phase === "countdown") {
        facePoint(comp.entity, entityHead(player));
        if (now >= a.data.goAt) {
          a.data.phase = "seeking";
          a.data.seekStart = now;
          comp.currentThought = `looking for ${player.name}`;
        }
        return;
      }
      const distance = dist3(pLoc, ownLoc);
      if (distance <= 2.8) {
        dialogue.sendTo(comp, dialogue.hideSeekFoundLine(comp, false), player);
        games.recordGameResult(comp, "hide", a.data.partnerName, "won");
        comp.navigator.stop();
        comp.navStatus = "idle";
        finish(comp, "game", "complete", {
          needs: { energy: -5, social: -8 },
          thought: "found them!",
          cooldownTicks: 400,
        });
        return;
      }
      if (now - a.data.seekStart > 280) {
        dialogue.sendTo(comp, dialogue.hideSeekGiveUpLine(comp, "seeker"), player);
        games.recordGameResult(comp, "hide", a.data.partnerName, "lost");
        comp.navigator.stop();
        comp.navStatus = "idle";
        finish(comp, "game", "complete", {
          needs: { energy: -4, social: -6 },
          thought: "you win at hiding",
          cooldownTicks: 360,
        });
        return;
      }
      if (!comp.navigator.active || now >= (a.data.nextFollow || 0)) {
        comp.navigator.navigateTo(pLoc, {
          arriveRadius: 2.2,
          mode: "run",
          dimId,
        });
        a.data.nextFollow = now + 18;
      }
      return;
    }

    // Hider
    if (a.data.phase === "to-hide") {
      if (comp.navStatus === "arrived") {
        comp.navigator.stop();
        comp.navStatus = "idle";
        a.data.phase = "hiding";
        a.data.hideUntil = now + 280;
        a.data.nextHint = now + 60;
        comp.currentThought = "hiding";
      } else if (comp.navStatus === "failed") {
        cancelGame(comp, "hide");
      }
      return;
    }
    const distance = dist3(pLoc, ownLoc);
    if (distance <= 2.6) {
      dialogue.sendTo(comp, dialogue.hideSeekFoundLine(comp, true), player);
      games.recordGameResult(comp, "hide", a.data.partnerName, "found");
      finish(comp, "game", "complete", {
        needs: { energy: -2, social: -8 },
        thought: "found me fair and square",
        cooldownTicks: 380,
      });
      return;
    }
    if (now >= a.data.hideUntil) {
      dialogue.sendTo(comp, dialogue.hideSeekGiveUpLine(comp, "hider"), player);
      games.recordGameResult(comp, "hide", a.data.partnerName, "won");
      finish(comp, "game", "complete", {
        needs: { energy: -2, social: -8 },
        thought: "I win at hiding",
        cooldownTicks: 380,
      });
      return;
    }
    if (now >= (a.data.nextHint || 0)) {
      dialogue.sendTo(comp, games.hideHint(distance), player);
      a.data.nextHint = now + 70;
      facePoint(comp.entity, entityHead(player));
    }
    return;
  }

  // Expedition: stay with the player, light the way, keep watch.
  const distance = dist3(pLoc, ownLoc);
  if (distance > 26) {
    games.recordGameResult(comp, "expedition", a.data.partnerName, "played");
    finish(comp, "game", "failed", {
      thought: "lost the trail",
      cooldownTicks: 160,
    });
    return;
  }
  if (distance > 4.5) {
    if (!comp.navigator.active || now >= (a.data.nextFollow || 0)) {
      comp.navigator.navigateTo(pLoc, {
        arriveRadius: 3.2,
        mode: distance > 9 ? "run" : "walk",
        dimId,
      });
      a.data.nextFollow = now + 20;
    }
  } else if (comp.navigator.active) {
    comp.navigator.stop();
    comp.navStatus = "idle";
  }
  if (distance <= 6) facePoint(comp.entity, entityHead(player));
  if (now >= (a.data.nextTorch || 0)) {
    a.data.nextTorch = now + 70;
    const dark = Boolean(snap && (snap.isNight || snap.feetId === "air" || snap.feetId === "cave_air"));
    if (dark && crafting.countItem(comp, "minecraft:torch") > 0) {
      const spot = {
        x: Math.floor(ownLoc.x),
        y: Math.floor(ownLoc.y),
        z: Math.floor(ownLoc.z),
      };
      if (exploration.placeTorch(comp, spot)) {
        dialogue.sayBroadcast(comp, dialogue.expeditionLine(comp), { minGap: 50 });
      }
    }
  }
  if (now >= a.data.endAt) {
    memoryLib.adjustBond(comp.memory, 5);
    games.recordGameResult(comp, "expedition", a.data.partnerName, "played");
    finish(comp, "game", "complete", {
      needs: { energy: -7, social: -20, curiosity: -20 },
      memory: {
        type: "expedition",
        text: `went on an expedition with ${a.data.partnerName}`,
        weight: 1.5,
      },
      stat: "expeditions",
      thought: "that was a good walk",
      cooldownTicks: 460,
    });
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

const TICKERS = Object.freeze({
  wander: tickWander,
  explore: tickExplore,
  gather: tickGather,
  rest: tickRest,
  hang_around_player: tickHangAround,
  greet: tickGreet,
  cave: tickCave,
  landmark: tickLandmark,
  viewpoint: tickViewpoint,
  campfire: tickCampfire,
  wander_base: tickWanderBase,
  go_home: tickGoHome,
  sleep: tickSleep,
  build: tickBuild,
  farm: tickFarm,
  fish: tickFish,
  game: tickGame,
});

export function startActivity(comp, candidate) {
  if (!candidate || !TICKERS[candidate.id]) return false;
  const now = system.currentTick;
  const id = candidate.id;
  const deadlineTicks = ACTIVITY_DEADLINES[id] ?? 320;
  const activity = {
    id,
    startedAt: now,
    deadline: now + deadlineTicks,
    phase: "starting",
    data: candidate.data ? { ...candidate.data } : {},
    label: candidate.label || id,
    reason: candidate.reason || "",
  };

  comp.navigator.stop();
  comp.navStatus = "idle";
  comp.decisionReason = candidate.reason || "";
  comp.currentThought = candidate.label || id;
  comp.activity = activity;

  try {
    switch (id) {
      case "wander":
        startWander(comp, activity);
        break;
      case "explore":
        startExplore(comp, activity, comp.perception);
        break;
      case "gather":
        startGather(comp, activity, comp.perception);
        break;
      case "rest":
        startRest(comp, activity, comp.perception);
        break;
      case "hang_around_player":
        startHangAround(comp, activity, comp.perception);
        break;
      case "greet":
        startGreet(comp, activity, comp.perception);
        break;
      case "cave":
        startCave(comp, activity, comp.perception);
        break;
      case "landmark":
        startLandmark(comp, activity, comp.perception);
        break;
      case "viewpoint":
        startViewpoint(comp, activity, comp.perception);
        break;
      case "campfire":
        startCampfire(comp, activity, comp.perception);
        break;
      case "wander_base":
        startWanderBase(comp, activity, comp.perception);
        break;
      case "go_home":
        startGoHome(comp, activity, comp.perception);
        break;
      case "sleep":
        startSleep(comp, activity, comp.perception);
        break;
      case "build":
        startBuild(comp, activity, comp.perception);
        break;
      case "farm":
        startFarm(comp, activity, comp.perception);
        break;
      case "fish":
        startFish(comp, activity, comp.perception);
        break;
      case "game":
        startGame(comp, activity, comp.perception);
        break;
      default:
        finish(comp, id, "failed", { cooldownTicks: 40 });
        break;
    }
  } catch {
    finish(comp, id, "failed", {
      thought: "changing my mind",
      cooldownTicks: 40,
    });
  }
  return Boolean(comp.activity);
}

export function tickActivity(comp, snap, now) {
  const a = comp.activity;
  if (!a) return;
  if (now > a.deadline) {
    finish(comp, a.id, "failed", {
      thought: "that took longer than I expected",
      cooldownTicks: 50,
    });
    return;
  }
  const ticker = TICKERS[a.id];
  if (!ticker) {
    finish(comp, a.id, "failed", { cooldownTicks: 40 });
    return;
  }
  try {
    ticker(comp, a, snap, now);
  } catch {
    finish(comp, a.id, "failed", {
      thought: "changing my mind",
      cooldownTicks: 40,
    });
  }
}

/** Stop the current activity without counting it as completed or failed. */
export function abortActivity(comp) {
  if (!comp.activity) return;
  comp.navigator.stop();
  comp.navStatus = "idle";
  comp.activity = null;
  comp.currentThought = "deciding what to do next";
  comp.decisionReason = "";
}
