// The small set of autonomous activities available to Player 2 in this milestone:
// wandering, exploring a nearby point, gathering an exposed resource, resting,
// hanging around the player, and greeting them. Each activity is a tiny state
// machine driven by tickActivity(); persistence, needs and memory are applied by
// Companion.finishActivity() when a handler calls finish().

import { ItemStack, system, world } from "@minecraft/server";
import { ACTIVITY_DEADLINES } from "./config.js";
import {
  chance,
  clamp,
  dist3,
  entityHead,
  getBlockSafe,
  horizDist,
  randomInt,
  shortId,
  withIndefiniteArticle,
} from "./util.js";
import {
  findApproachSpot,
  findRandomStandingSpot,
} from "./movement.js";
import { nearestHazard } from "./memory.js";
import { traitOf } from "./personality.js";
import * as dialogue from "./dialogue.js";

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

function findGatherTarget(comp, snap) {
  const entity = comp.entity;
  const dim = entity.dimension;
  const dimId = dim.id;
  const loc = entity.location;
  const traits = comp.profile.traits;
  const wary = (traits.bravery ?? 5) < 6;
  const competitiveness = traits.competitiveness ?? 5;

  let best = null;
  for (const resource of snap.resources.slice(0, 7)) {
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

function tickGather(comp, a, snap, now) {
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
// Lifecycle
// ---------------------------------------------------------------------------

const TICKERS = Object.freeze({
  wander: tickWander,
  explore: tickExplore,
  gather: tickGather,
  rest: tickRest,
  hang_around_player: tickHangAround,
  greet: tickGreet,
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
    data: {},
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
