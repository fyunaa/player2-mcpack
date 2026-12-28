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
import * as exploration from "./exploration.js";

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
