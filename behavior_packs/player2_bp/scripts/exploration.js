// Exploration map: scans the surroundings for landmarks, scenic viewpoints,
// campfires, cave mouths, the player's base and nearby beds. Every candidate
// gets a cheap straight-line reachability check, and the whole map is cached
// per companion so the 1 Hz perception pass stays light on phones.

import { system } from "@minecraft/server";
import {
  CAMPFIRE_BLOCKS,
  STRUCTURE_BLOCKS,
  STRUCTURE_SUFFIXES,
} from "./config.js";
import { getBlockSafe, horizDist, shortId } from "./util.js";
import {
  findApproachSpot,
  findStandingSpotNear,
  isHazardId,
  isPassableId,
  isWaterId,
} from "./movement.js";

const MAP_CACHE_TICKS = 200;
const BED_CACHE_TICKS = 300;

function blockIdAt(dimension, x, y, z) {
  const block = getBlockSafe(dimension, x, y, z);
  return block ? shortId(block.typeId) : undefined;
}

function solidId(id) {
  return Boolean(id) && !isPassableId(id) && !isWaterId(id);
}

function isStructureBlock(id) {
  if (STRUCTURE_BLOCKS.has(id)) return true;
  for (const suffix of STRUCTURE_SUFFIXES) {
    if (id.endsWith(suffix)) return true;
  }
  return false;
}

/** Cheap reachability check along a straight line, allowing small steps up/down. */
export function canReach(dimension, from, to, maxDrop = 3, maxClimb = 1) {
  if (!from || !to) return false;
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const steps = Math.ceil(Math.sqrt(dx * dx + dz * dz));
  if (steps > 28) return false;
  if (steps <= 0) return true;
  let expectedY = Math.floor(from.y);
  for (let i = 1; i <= steps; i++) {
    const px = Math.floor(from.x + (dx / steps) * i);
    const pz = Math.floor(from.z + (dz / steps) * i);
    let found;
    for (let dy = maxClimb; dy >= -maxDrop; dy--) {
      const y = expectedY + dy;
      const id = blockIdAt(dimension, px, y, pz);
      if (id === undefined) return false;
      const below = blockIdAt(dimension, px, y - 1, pz);
      if (
        isPassableId(id) &&
        !isWaterId(id) &&
        below !== undefined &&
        solidId(below) &&
        !isHazardId(below)
      ) {
        found = y;
        break;
      }
    }
    if (found === undefined) return false;
    expectedY = found;
  }
  return true;
}

function describeStructure(counts) {
  const has = (...ids) => ids.some((id) => counts.has(id));
  if (has("bell", "composter", "hay_block")) return "a little village";
  if (has("mossy_stone_bricks", "mossy_cobblestone", "cracked_stone_bricks", "chiseled_stone_bricks")) {
    return "some old ruins";
  }
  if (has("prismarine", "prismarine_bricks", "dark_prismarine")) return "an old ocean ruin";
  if (has("sandstone", "cut_sandstone", "red_sandstone", "terracotta", "orange_terracotta")) {
    return "a desert structure";
  }
  if (has("campfire", "soul_campfire", "torch", "lantern", "soul_lantern")) return "a little camp";
  if (has("chest", "crafting_table", "furnace", "blast_furnace", "barrel")) return "someone's workshop";
  return "someone's build";
}

function scanStructures(dimension, loc, companion) {
  const counts = new Map();
  const found = [];
  const baseX = Math.floor(loc.x);
  const baseY = Math.floor(loc.y);
  const baseZ = Math.floor(loc.z);
  for (let dx = -10; dx <= 10; dx += 2) {
    for (let dz = -10; dz <= 10; dz += 2) {
      const dist = Math.sqrt(dx * dx + dz * dz);
      if (dist > 10 || dist < 2.5) continue;
      const x = baseX + dx;
      const z = baseZ + dz;
      for (let dy = -4; dy <= 4; dy++) {
        const y = baseY + dy;
        const id = blockIdAt(dimension, x, y, z);
        if (!id) continue;
        if (!isStructureBlock(id)) continue;
        counts.set(id, (counts.get(id) || 0) + 1);
        found.push({ x, y, z });
        break;
      }
    }
  }
  if (found.length < 5) return [];
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (const point of found) {
    sx += point.x;
    sy += point.y;
    sz += point.z;
  }
  const center = {
    x: Math.floor(sx / found.length),
    y: Math.floor(sy / found.length),
    z: Math.floor(sz / found.length),
  };
  const spot = findApproachSpot(
    dimension,
    { x: center.x, y: center.y, z: center.z },
    loc,
    2
  );
  if (!spot) return [];
  if (!canReach(dimension, loc, spot)) return [];
  const label = describeStructure(counts);
  return [
    {
      spot,
      center,
      lookAt: { x: center.x + 0.5, y: center.y + 0.6, z: center.z + 0.5 },
      label,
      kind: "landmark",
    },
  ];
}

function scanCampfires(dimension, loc) {
  const results = [];
  const baseX = Math.floor(loc.x);
  const baseY = Math.floor(loc.y);
  const baseZ = Math.floor(loc.z);
  for (let dx = -7; dx <= 7; dx++) {
    for (let dz = -7; dz <= 7; dz++) {
      if (dx * dx + dz * dz > 49 || (dx === 0 && dz === 0)) continue;
      const x = baseX + dx;
      const z = baseZ + dz;
      for (let dy = -2; dy <= 2; dy++) {
        const y = baseY + dy;
        const id = blockIdAt(dimension, x, y, z);
        if (!id || !CAMPFIRE_BLOCKS.has(id)) continue;
        const spot = findApproachSpot(dimension, { x, y, z }, loc, 2);
        if (!spot) continue;
        if (!canReach(dimension, loc, spot)) continue;
        results.push({
          spot,
          center: { x: x + 0.5, y, z: z + 0.5 },
          lookAt: { x: x + 0.5, y: y + 0.6, z: z + 0.5 },
          label: "a campfire",
          kind: "campfire",
        });
        break;
      }
    }
  }
  results.sort((a, b) => horizDist(a.spot, loc) - horizDist(b.spot, loc));
  return results.slice(0, 2);
}

function looksNatural(id) {
  return (
    isWaterId(id) ||
    id.endsWith("_log") ||
    id.includes("leaves") ||
    id.includes("grass") ||
    id.includes("flower") ||
    id.endsWith("_tulip") ||
    ["poppy", "dandelion", "cornflower", "sunflower", "lilac", "peony", "rose_bush", "azure_bluet", "oxeye_daisy", "lily_of_the_valley", "orchid", "bamboo", "mushroom"].some(
      (word) => id.includes(word)
    )
  );
}

function scanViewpoints(dimension, loc) {
  const results = [];
  const baseX = Math.floor(loc.x);
  const baseY = Math.floor(loc.y);
  const baseZ = Math.floor(loc.z);
  const directions = 12;
  for (const radius of [6, 10]) {
    for (let i = 0; i < directions; i++) {
      const angle = (i / directions) * Math.PI * 2 + (radius === 10 ? 0.26 : 0);
      const x = baseX + Math.round(Math.cos(angle) * radius);
      const z = baseZ + Math.round(Math.sin(angle) * radius);
      let groundY;
      for (let dy = 3; dy >= -5; dy--) {
        const y = baseY + dy;
        const id = blockIdAt(dimension, x, y, z);
        const below = blockIdAt(dimension, x, y - 1, z);
        const head = blockIdAt(dimension, x, y + 1, z);
        if (id === undefined || below === undefined || head === undefined) continue;
        if (
          isPassableId(id) &&
          !isWaterId(id) &&
          isPassableId(head) &&
          solidId(below) &&
          !isHazardId(below)
        ) {
          groundY = y;
          break;
        }
      }
      if (groundY === undefined) continue;
      let open = 0;
      for (let k = 1; k <= 5; k++) {
        const above = blockIdAt(dimension, x, groundY + k, z);
        if (above !== undefined && isPassableId(above)) open++;
        else break;
      }
      if (open < 4) continue;
      let beauty = 0;
      for (const [ox, oz] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
        for (let dy = -2; dy <= 2; dy++) {
          const id = blockIdAt(dimension, x + ox, groundY + dy, z + oz);
          if (id && looksNatural(id)) {
            beauty++;
            break;
          }
        }
      }
      const elevation = groundY - baseY;
      if (beauty === 0 && elevation < 1) continue;
      const spot = { x: x + 0.5, y: groundY, z: z + 0.5 };
      if (!canReach(dimension, loc, spot)) continue;
      results.push({
        spot,
        lookAt: {
          x: spot.x + Math.cos(angle) * 26,
          y: spot.y + 7,
          z: spot.z + Math.sin(angle) * 26,
        },
        label: "a scenic overlook",
        kind: "viewpoint",
        score: beauty + elevation,
      });
    }
  }
  results.sort((a, b) => b.score - a.score);
  return results.slice(0, 3);
}

function scanCaves(dimension, loc) {
  const results = [];
  const baseX = Math.floor(loc.x);
  const baseY = Math.floor(loc.y);
  const baseZ = Math.floor(loc.z);
  const radii = [4, 7, 10];
  for (const radius of radii) {
    const count = 8;
    for (let i = 0; i < count && results.length < 3; i++) {
      const angle = (i / count) * Math.PI * 2 + radius;
      const x = baseX + Math.round(Math.cos(angle) * radius);
      const z = baseZ + Math.round(Math.sin(angle) * radius);
      let groundY;
      for (let dy = 2; dy >= -5; dy--) {
        const y = baseY + dy;
        const id = blockIdAt(dimension, x, y, z);
        const below = blockIdAt(dimension, x, y - 1, z);
        const head = blockIdAt(dimension, x, y + 1, z);
        if (id === undefined || below === undefined || head === undefined) continue;
        if (
          isPassableId(id) &&
          !isWaterId(id) &&
          isPassableId(head) &&
          solidId(below) &&
          !isHazardId(below)
        ) {
          groundY = y;
          break;
        }
      }
      if (groundY === undefined) continue;
      let roofed = false;
      for (let k = 2; k <= 4; k++) {
        const above = blockIdAt(dimension, x, groundY + k, z);
        if (above === undefined) break;
        if (!isPassableId(above) && !isWaterId(above)) {
          roofed = true;
          break;
        }
      }
      if (!roofed) continue;
      const spot = { x: x + 0.5, y: groundY, z: z + 0.5 };
      if (!canReach(dimension, loc, spot)) continue;
      if (results.some((entry) => horizDist(entry.spot, spot) < 3.2)) continue;
      results.push({
        spot,
        lookAt: { x: spot.x, y: spot.y + 1.5, z: spot.z },
        label: "a cave mouth",
        kind: "cave",
        torchSpot: { x, y: groundY, z },
        depth: 1,
      });
    }
  }
  return results;
}

function scanWaterSpots(dimension, loc) {
  const results = [];
  const baseX = Math.floor(loc.x);
  const baseY = Math.floor(loc.y);
  const baseZ = Math.floor(loc.z);
  for (let dx = -7; dx <= 7; dx++) {
    for (let dz = -7; dz <= 7; dz++) {
      const distSq = dx * dx + dz * dz;
      if (distSq > 49 || distSq < 4) continue;
      const x = baseX + dx;
      const z = baseZ + dz;
      let waterY;
      for (let dy = -2; dy <= 1; dy++) {
        const y = baseY + dy;
        const id = blockIdAt(dimension, x, y, z);
        if (!id || !isWaterId(id)) continue;
        const above = blockIdAt(dimension, x, y + 1, z);
        if (above === undefined || !isPassableId(above) || isWaterId(above)) continue;
        waterY = y;
        break;
      }
      if (waterY === undefined) continue;
      let found = false;
      for (const [ox, oz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        if (found) break;
        const sx = x + ox;
        const sz = z + oz;
        for (let dy = -1; dy <= 1; dy++) {
          const sy = waterY + dy;
          const feet = blockIdAt(dimension, sx, sy, sz);
          const head = blockIdAt(dimension, sx, sy + 1, sz);
          const below = blockIdAt(dimension, sx, sy - 1, sz);
          if (feet === undefined || head === undefined || below === undefined) continue;
          if (!isPassableId(feet) || isWaterId(feet) || !isPassableId(head)) continue;
          if (!solidId(below) || isHazardId(below)) continue;
          const spot = { x: sx + 0.5, y: sy, z: sz + 0.5 };
          if (!canReach(dimension, loc, spot)) continue;
          results.push({
            spot,
            water: { x: x + 0.5, y: waterY, z: z + 0.5 },
            lookAt: { x: x + 0.5, y: waterY + 0.2, z: z + 0.5 },
            label: "a quiet fishing spot",
          });
          found = true;
          break;
        }
      }
    }
  }
  results.sort((a, b) => horizDist(a.spot, loc) - horizDist(b.spot, loc));
  return results.slice(0, 3);
}

function scanPlayerBase(dimension, loc, companion) {
  const places = companion.memory && Array.isArray(companion.memory.places) ? companion.memory.places : [];
  let best = null;
  for (const place of places) {
    if (!place || place.kind !== "player_base") continue;
    if (place.dim !== dimension.id) continue;
    const distance = horizDist(place, loc);
    if (distance > 26) continue;
    if (!best || (place.at || 0) > (best.at || 0)) best = place;
  }
  if (!best) return null;
  const spot =
    findStandingSpotNear(dimension, { x: best.x, y: best.y, z: best.z }, 2) || {
      x: best.x,
      y: best.y,
      z: best.z,
    };
  if (!canReach(dimension, loc, spot)) return null;
  return { spot, center: { x: best.x, y: best.y, z: best.z }, label: "your base" };
}

export function updateExploreMap(companion, snap, now = system.currentTick) {
  if (!companion || !snap) return null;
  const existing = companion.exploreMap;
  if (existing && now - existing.at < MAP_CACHE_TICKS) return existing;
  let dimension;
  let loc;
  try {
    const entity = companion.entity;
    if (!entity || !entity.isValid) return existing || null;
    dimension = entity.dimension;
    loc = entity.location;
  } catch {
    return existing || null;
  }
  const map = {
    at: now,
    landmarks: [],
    viewpoints: [],
    caves: [],
    campfires: [],
    waterSpots: [],
    playerBase: null,
  };
  try {
    map.landmarks = scanStructures(dimension, loc, companion);
  } catch {
    // Keep the map partial if a scan fails in an unloaded area.
  }
  try {
    map.viewpoints = scanViewpoints(dimension, loc);
  } catch {
    // Ignore.
  }
  try {
    map.caves = scanCaves(dimension, loc);
  } catch {
    // Ignore.
  }
  try {
    map.campfires = scanCampfires(dimension, loc);
  } catch {
    // Ignore.
  }
  try {
    map.waterSpots = scanWaterSpots(dimension, loc);
  } catch {
    // Ignore.
  }
  try {
    map.playerBase = scanPlayerBase(dimension, loc, companion);
  } catch {
    // Ignore.
  }
  companion.exploreMap = map;
  return map;
}

export function getExploreMap(companion, snap) {
  const now = system.currentTick;
  const existing = companion.exploreMap;
  if (existing && now - existing.at < MAP_CACHE_TICKS) return existing;
  return updateExploreMap(companion, snap, now) || existing || null;
}

/** Find a bed close to the companion's remembered home, cached for a few seconds. */
export function getBedNearHome(companion, now = system.currentTick) {
  const cached = companion.bedCache;
  if (cached && now - cached.at < BED_CACHE_TICKS) return cached.bed;
  let bed = null;
  try {
    const home = companion.memory && companion.memory.home;
    const entity = companion.entity;
    if (home && entity && entity.isValid && home.dim === entity.dimension.id) {
      const dimension = entity.dimension;
      const baseX = Math.floor(home.x);
      const baseY = Math.floor(home.y);
      const baseZ = Math.floor(home.z);
      for (let dx = -5; dx <= 5 && !bed; dx++) {
        for (let dz = -5; dz <= 5 && !bed; dz++) {
          for (let dy = -2; dy <= 4; dy++) {
            const x = baseX + dx;
            const y = baseY + dy;
            const z = baseZ + dz;
            const id = blockIdAt(dimension, x, y, z);
            if (!id || !id.endsWith("_bed")) continue;
            const spot =
              findApproachSpot(dimension, { x, y, z }, entity.location, 2) ||
              findStandingSpotNear(dimension, { x: x + 0.5, y, z: z + 0.5 }, 2);
            if (spot) {
              bed = { block: { x, y, z }, spot, id };
              break;
            }
          }
        }
      }
    }
  } catch {
    bed = null;
  }
  companion.bedCache = { at: now, bed };
  return bed;
}

export function countTorches(companion) {
  try {
    const inventory = companion.entity.getComponent("minecraft:inventory");
    if (!inventory || !inventory.container) return 0;
    const container = inventory.container;
    let total = 0;
    for (let slot = 0; slot < container.size; slot++) {
      const item = container.getItem(slot);
      if (item && item.typeId === "minecraft:torch") total += item.amount || 1;
    }
    return total;
  } catch {
    return 0;
  }
}

/** Take one torch from the companion's inventory; returns true when one was removed. */
export function takeTorch(companion) {
  try {
    const inventory = companion.entity.getComponent("minecraft:inventory");
    if (!inventory || !inventory.container) return false;
    const container = inventory.container;
    for (let slot = 0; slot < container.size; slot++) {
      const item = container.getItem(slot);
      if (!item || item.typeId !== "minecraft:torch") continue;
      if ((item.amount || 1) > 1) {
        item.amount = (item.amount || 1) - 1;
        container.setItem(slot, item);
      } else {
        container.setItem(slot, undefined);
      }
      return true;
    }
  } catch {
    // Fall through.
  }
  return false;
}

/** Place a standing torch at a spot when the block is air and has a solid floor. */
export function placeTorch(companion, spot) {
  try {
    if (!spot) return false;
    const dimension = companion.entity.dimension;
    const block = getBlockSafe(dimension, spot.x, spot.y, spot.z);
    if (!block) return false;
    const id = shortId(block.typeId);
    if (id !== "air" && id !== "cave_air") return false;
    if (!solidId(blockIdAt(dimension, spot.x, spot.y - 1, spot.z))) return false;
    if (!takeTorch(companion)) return false;
    block.setType("minecraft:torch");
    return true;
  } catch {
    return false;
  }
}
