// Utility-based decision making. Every activity gets a score derived from the
// companion's traits, current needs, surroundings and simple memory. The highest
// scoring available activity wins; a tiny amount of noise and a penalty for
// repeating the last activity keep life varied without making choices random.

import {
  getInventoryCount,
  horizDist,
  hoursSince,
} from "./util.js";
import { traitOf } from "./personality.js";
import { getBedNearHome, getExploreMap } from "./exploration.js";
import * as crafting from "./crafting.js";
import * as games from "./games.js";

function reasonFor(id, companion, snap, extra = {}) {
  const t = (name) => traitOf(companion.profile, name);
  const needs = companion.state.needs;
  switch (id) {
    case "wander":
      if (t("playfulness") >= 7) return "I feel like stretching my legs and seeing what's around.";
      if (t("laziness") >= 7) return "A slow stroll sounds about my speed.";
      return "I just feel like stretching my legs.";
    case "explore":
      if (extra.hasPoi) return "Something nearby caught my eye.";
      if (snap.isNight && t("bravery") >= 6) return "The night has a different look to it. I want to see.";
      return "I want to see what's over the next rise.";
    case "gather":
      if (extra.inventoryCount < 6) return "Our supplies are looking a little thin.";
      if (t("competitiveness") >= 7) return "I feel like getting something done with my own two hands.";
      return "I feel like collecting something useful.";
    case "rest":
      if (needs.energy < 30) return "I'm running low on energy.";
      if (snap.isNight) return "It's getting dark and I'd rather take it easy.";
      if (t("laziness") >= 7) return "I'm a firm believer in pacing myself.";
      return "A short break sounds nice.";
    case "hang_around_player":
      if (needs.social > 60) return "I could use some company.";
      return "I feel like being around someone for a bit.";
    case "greet":
      return "I haven't said hello in a while.";
    case "cave":
      if (t("bravery") >= 7) return "Dark corners don't bother me. I want to see what's in there.";
      return "There's a dark little spot nearby and I'm curious about it.";
    case "landmark":
      if (extra.label) return `I want a closer look at ${extra.label}.`;
      return "Something built out there caught my eye.";
    case "viewpoint":
      if (extra.sunset) return "The sky's turning — I don't want to miss the sunset.";
      if (extra.sunrise) return "Morning light like this is worth climbing for.";
      return "I want to see a bit further than usual.";
    case "campfire":
      if (snap.isNight) return "A fire sounds warm right about now.";
      return "A campfire seems like a good place to pause.";
    case "wander_base":
      return "Their place looks like somewhere I'd enjoy poking around.";
    case "go_home":
      if (snap.isNight || snap.timeLabel === "dusk") return "Time to get back before it gets any darker.";
      if (snap.weather === "Thunder") return "I'd rather be home while it storms.";
      return "I feel like heading back for a bit.";
    case "sleep":
      return "It's late and there's a bed waiting at home.";
    case "build":
      if (extra.label) return `I've got an idea and the materials for ${extra.label}.`;
      return "I feel like making something with my own two hands.";
    case "farm":
      if (extra.morning) return "Morning's the right time to check the crops.";
      return "The farm could use a bit of attention.";
    case "fish":
      if (extra.evening) return "Evening's a fine time to sit by the water and fish.";
      return "I wouldn't mind a quiet hour with a fishing line.";
    case "game":
      return extra.gameType === "race"
        ? "I feel like a race. Let's see who's faster."
        : extra.gameType === "hide"
          ? "A game of hide-and-seek sounds fun."
          : "I want to go out and explore with company.";
    default:
      return "It seemed like a good idea.";
  }
}

export function scoreActivities(companion, snap, nowTick) {
  const t = (name) => traitOf(companion.profile, name);
  const needs = companion.state.needs;
  const nowMs = Date.now();
  const candidates = [];
  const last = companion.lastActivityId;
  const cooldowns = companion.cooldowns || {};

  const available = (id) => nowTick >= (cooldowns[id] || 0);

  // --- Wander ---------------------------------------------------------------
  if (available("wander")) {
    let score =
      6 +
      t("curiosity") * 1.0 +
      t("playfulness") * 0.8 +
      t("creativity") * 0.2 +
      t("mischievousness") * 0.45 -
      t("laziness") * 0.9 +
      (100 - needs.energy) * 0.03;
    candidates.push({
      id: "wander",
      score,
      label: "going for a wander",
      reason: reasonFor("wander", companion, snap),
    });
  }

  // --- Explore a nearby point ----------------------------------------------
  if (available("explore") && needs.energy > 10) {
    const hasPoi = snap.pois.length > 0;
    let score =
      2 +
      t("curiosity") * 2.0 +
      t("creativity") * 0.35 +
      t("bravery") * 0.55 -
      t("laziness") * 0.7 +
      needs.curiosity * 0.1 +
      (hasPoi ? 3.0 : 0) +
      (snap.timeLabel === "day" ? 1.0 : -(1 - t("bravery") / 10) * 2.5);
    if (!hasPoi) score -= 1.5;
    candidates.push({
      id: "explore",
      score,
      label: hasPoi
        ? `taking a closer look at ${snap.pois[0].label}`
        : "going for a short explore",
      reason: reasonFor("explore", companion, snap, { hasPoi }),
    });
  }

  // --- Gather exposed resources --------------------------------------------
  if (available("gather") && snap.resources.length > 0 && needs.energy > 12) {
    const inventoryCount = getInventoryCount(companion.entity);
    const supplyNeed =
      inventoryCount < 4 ? 7 : inventoryCount < 10 ? 3 : inventoryCount < 20 ? 0 : -5;
    let score =
      3 +
      t("creativity") * 1.15 +
      t("competitiveness") * 0.8 +
      t("curiosity") * 0.35 -
      t("laziness") * 0.9 +
      supplyNeed +
      (snap.resources.length > 2 ? 2 : 0);
    candidates.push({
      id: "gather",
      score,
      label: `going to gather ${snap.resources[0].label}`,
      reason: reasonFor("gather", companion, snap, { inventoryCount }),
    });
  }

  // --- Rest -----------------------------------------------------------------
  if (available("rest")) {
    let score =
      6 +
      t("laziness") * 1.6 +
      (100 - needs.energy) * 0.28 +
      (snap.isNight ? 3.0 + t("laziness") * 0.4 : 0) -
      t("mischievousness") * 0.1;
    if (snap.health.fraction < 0.55) score += (1 - snap.health.fraction) * 9;
    if (needs.social > 70) score -= t("sociability") * 0.3;
    if (needs.energy > 92) score *= 0.55;
    candidates.push({
      id: "rest",
      score,
      label: "taking a rest",
      reason: reasonFor("rest", companion, snap),
    });
  }

  // --- Hang around the player ----------------------------------------------
  if (
    available("hang_around_player") &&
    snap.nearestPlayer &&
    snap.nearestDist <= 14 &&
    needs.energy > 8
  ) {
    let score =
      1 +
      t("sociability") * 1.8 +
      t("playfulness") * 0.45 +
      t("mischievousness") * 0.25 -
      t("laziness") * 0.35 +
      needs.social * 0.09 +
      (hoursSince(companion.state.lastHangAt, nowMs) > 0.4 ? 2.0 : 0) +
      (snap.playerLookingAtMe ? 1.0 : 0) +
      (companion.memory.stats && companion.memory.stats.hangs > 0 ? 0.8 : 0);
    if (needs.social < 18) score -= 3;
    candidates.push({
      id: "hang_around_player",
      score,
      label: `hanging around ${snap.nearestPlayer.name}`,
      reason: reasonFor("hang_around_player", companion, snap),
    });
  }

  // --- Greet the player -----------------------------------------------------
  if (
    available("greet") &&
    snap.nearestPlayer &&
    snap.nearestDist <= 8.5 &&
    nowMs - (companion.state.lastGreetAt || 0) > 28000
  ) {
    let score =
      4 +
      t("sociability") * 1.2 +
      t("playfulness") * 0.7 +
      t("mischievousness") * 0.45 -
      t("laziness") * 0.25 +
      (nowMs - (companion.state.lastGreetAt || 0) > 90000 ? 4.0 : 0) +
      (snap.playerLookingAtMe ? 1.5 : 0) +
      (companion.memory.stats && companion.memory.stats.greets === 0 ? 3.0 : 0.3);
    candidates.push({
      id: "greet",
      score,
      label: `saying hi to ${snap.nearestPlayer.name}`,
      reason: reasonFor("greet", companion, snap),
    });
  }

  // --- Exploration map based pastimes --------------------------------------
  const map = getExploreMap(companion, snap);
  const home = companion.memory ? companion.memory.home : null;
  const atHomeDim = Boolean(home && home.dim === snap.dimensionId);
  const homeDist = atHomeDim ? horizDist(home, snap.location) : Infinity;

  const cave = map && map.caves && map.caves[0];
  if (available("cave") && cave && needs.energy > 18) {
    const score =
      1.5 +
      t("curiosity") * 1.6 +
      t("bravery") * 1.0 +
      t("playfulness") * 0.25 -
      t("laziness") * 0.7 +
      needs.curiosity * 0.06 +
      (snap.timeLabel === "night" ? -1.2 : 0.4) -
      (snap.health.fraction < 0.7 ? 2.5 : 0);
    candidates.push({
      id: "cave",
      score,
      label: "checking out a cave mouth",
      reason: reasonFor("cave", companion, snap),
    });
  }

  const landmark = map && map.landmarks && map.landmarks[0];
  if (available("landmark") && landmark && needs.energy > 12) {
    const score =
      2 +
      t("curiosity") * 1.7 +
      t("creativity") * 0.5 +
      t("playfulness") * 0.3 -
      t("laziness") * 0.6 +
      needs.curiosity * 0.07 -
      (snap.isNight && t("bravery") < 6 ? 2.5 : 0);
    candidates.push({
      id: "landmark",
      score,
      label: `going to look at ${landmark.label}`,
      reason: reasonFor("landmark", companion, snap, { label: landmark.label }),
    });
  }

  const viewpoint = map && map.viewpoints && map.viewpoints[0];
  if (available("viewpoint") && viewpoint && needs.energy > 10) {
    const sunset = snap.timeOfDay >= 10800 && snap.timeOfDay < 13400;
    const sunrise = snap.timeOfDay >= 22600 || snap.timeOfDay < 1100;
    const score =
      1.5 +
      t("curiosity") * 1.0 +
      t("creativity") * 0.8 +
      t("playfulness") * 0.3 -
      t("laziness") * 0.5 +
      needs.curiosity * 0.04 +
      (sunset || sunrise ? 5.5 : 0);
    candidates.push({
      id: "viewpoint",
      score,
      label: sunset
        ? "going to watch the sunset"
        : sunrise
          ? "going to catch the sunrise"
          : "going to take in the view",
      reason: reasonFor("viewpoint", companion, snap, { sunset, sunrise }),
    });
  }

  const campfire = map && map.campfires && map.campfires[0];
  if (available("campfire") && campfire && needs.energy > 8) {
    const score =
      1.5 +
      t("laziness") * 0.8 +
      t("sociability") * 0.4 +
      (snap.isNight ? 5.0 : 0.5) +
      (100 - needs.energy) * 0.04 -
      t("curiosity") * 0.2 +
      (snap.weather !== "Clear" ? 1.5 : 0);
    candidates.push({
      id: "campfire",
      score,
      label: "sitting by a campfire",
      reason: reasonFor("campfire", companion, snap),
    });
  }

  const playerBase = map && map.playerBase;
  if (
    available("wander_base") &&
    playerBase &&
    snap.nearestPlayer &&
    snap.nearestDist <= 20 &&
    needs.energy > 8
  ) {
    const score =
      1 +
      t("sociability") * 1.0 +
      t("playfulness") * 0.7 +
      t("mischievousness") * 0.3 -
      t("laziness") * 0.4;
    candidates.push({
      id: "wander_base",
      score,
      label: "wandering around the base",
      reason: reasonFor("wander_base", companion, snap),
    });
  }

  if (
    available("go_home") &&
    home &&
    atHomeDim &&
    homeDist > 7 &&
    homeDist <= 28 &&
    needs.energy > 6
  ) {
    const dark = snap.isNight || snap.timeLabel === "dusk";
    const score =
      1 +
      (dark ? 4.2 : 0) +
      t("laziness") * 0.5 +
      (snap.weather === "Thunder" ? 2.5 : 0) -
      t("bravery") * 0.15 +
      (homeDist > 18 ? 1.0 : 0);
    candidates.push({
      id: "go_home",
      score,
      label: "heading home",
      reason: reasonFor("go_home", companion, snap),
    });
  }

  const bed = snap.isNight && available("sleep") ? getBedNearHome(companion) : null;
  if (bed && home && atHomeDim && homeDist <= 30 && needs.energy < 86) {
    const nightProgress = snap.timeOfDay >= 16500 ? 3 : 0;
    const score =
      7 +
      t("laziness") * 0.9 +
      (100 - needs.energy) * 0.2 +
      nightProgress -
      (snap.health.fraction < 0.5 ? 3 : 0);
    candidates.push({
      id: "sleep",
      score,
      label: "going to sleep at home",
      reason: reasonFor("sleep", companion, snap),
    });
  }

  const goal = companion.memory ? companion.memory.goal : null;
  const wants = (id) => (goal && goal.id === id ? 3.2 : 0);
  const bond = Number(companion.memory && companion.memory.bond) || 0;

  if (available("build") && needs.energy > 15) {
    const blueprint = crafting.chooseBlueprint(companion);
    if (blueprint) {
      const score =
        2 +
        t("creativity") * 1.5 +
        t("competitiveness") * 0.6 +
        t("playfulness") * 0.3 -
        t("laziness") * 0.8 +
        wants("build");
      candidates.push({
        id: "build",
        score,
        label: `building ${blueprint.label}`,
        reason: reasonFor("build", companion, snap, { label: blueprint.label }),
      });
    }
  }

  if (available("farm") && home && atHomeDim && homeDist <= 28 && needs.energy > 12) {
    const morning = snap.timeOfDay >= 0 && snap.timeOfDay < 6000;
    const score =
      1 +
      t("laziness") * 0.6 +
      t("curiosity") * 0.3 +
      (morning ? 3.5 : 0) +
      wants("garden");
    candidates.push({
      id: "farm",
      score,
      label: "tending the farm",
      reason: reasonFor("farm", companion, snap, { morning }),
    });
  }

  if (available("fish") && map && map.waterSpots && map.waterSpots.length > 0 && needs.energy > 12) {
    const evening = snap.timeOfDay >= 9000 && snap.timeOfDay < 13800;
    const score =
      1.5 +
      t("laziness") * 0.8 +
      t("curiosity") * 0.6 -
      t("bravery") * 0.1 +
      (evening ? 3.2 : 0) +
      (snap.weather === "Rain" ? 0.8 : 0) +
      wants("fish");
    candidates.push({
      id: "fish",
      score,
      label: "going fishing",
      reason: reasonFor("fish", companion, snap, { evening }),
    });
  }

  if (
    available("game") &&
    snap.nearestPlayer &&
    snap.nearestDist <= 10 &&
    needs.energy > 20
  ) {
    const gameType = games.pickGameType(companion);
    const score =
      2 +
      t("playfulness") * 1.2 +
      t("competitiveness") * 0.8 +
      t("sociability") * 0.5 -
      t("laziness") * 0.7 +
      (bond / 100) * 2 +
      wants("game");
    candidates.push({
      id: "game",
      score,
      label: `playing ${games.gameLabel(gameType)}`,
      reason: reasonFor("game", companion, snap, { gameType }),
      data: { gameType },
    });
  }

  for (const candidate of candidates) {
    candidate.score += (Math.random() - 0.5) * 1.6;
    if (candidate.id === last) candidate.score -= 6;
    candidate.score = Math.max(0, candidate.score);
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

export function chooseActivity(companion, snap, nowTick) {
  const candidates = scoreActivities(companion, snap, nowTick);
  if (candidates.length === 0) return null;
  const best = candidates[0];
  if (best.score < 1.5) return null;
  return best;
}
