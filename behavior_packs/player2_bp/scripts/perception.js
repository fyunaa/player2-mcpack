// Perception turns the surrounding world into the compact snapshot the brain and
// activities reason about. It never changes the world and degrades gracefully in
// unloaded chunks or when an optional API is unavailable.

import { world } from "@minecraft/server";
import {
  COMPANION_ID,
  FLOWER_BLOCKS,
  HOSTILE_DANGER,
  INTEREST_BLOCKS,
  LOG_BLOCKS,
  LOOKABLE_ENTITIES,
  ORE_BLOCKS,
  PASSABLE_BLOCKS,
  TIMING,
} from "./config.js";
import {
  dist3,
  entityHead,
  getBlockSafe,
  getHealthInfo,
  normalize2D,
  shortId,
} from "./util.js";

const FLOWER_LABELS = Object.freeze({
  poppy: "the poppies",
  dandelion: "the dandelions",
  blue_orchid: "the blue orchids",
  allium: "the alliums",
  azure_bluet: "the azure bluets",
  red_tulip: "the red tulips",
  orange_tulip: "the orange tulips",
  white_tulip: "the white tulips",
  pink_tulip: "the pink tulips",
  oxeye_daisy: "the oxeye daisies",
  cornflower: "the cornflowers",
  lily_of_the_valley: "the lilies of the valley",
  torchflower: "the torchflowers",
  closed_eyeblossom: "the closed eyeblossoms",
  open_eyeblossom: "the open eyeblossoms",
  sunflower: "the sunflowers",
  lilac: "the lilac",
  rose_bush: "the rose bushes",
  peony: "the peonies",
  pitcher_plant: "the pitcher plants",
});

const OTHER_INTEREST_LABELS = Object.freeze({
  brown_mushroom: "the mushrooms",
  red_mushroom: "the mushrooms",
  crimson_fungus: "the crimson fungi",
  warped_fungus: "the warped fungi",
  pumpkin: "the pumpkin patch",
  carved_pumpkin: "the carved pumpkin",
  melon_block: "the melons",
  bamboo: "the bamboo",
  sugar_cane: "the sugar cane",
  lily_pad: "the lily pads",
  sea_pickle: "the sea pickles",
  azalea: "the azaleas",
  flowering_azalea: "the flowering azaleas",
  big_dripleaf: "the dripleaf",
  small_dripleaf: "the dripleaf",
  pink_petals: "the pink petals",
  wildflowers: "the wildflowers",
  leaf_litter: "the leaf litter",
});

export function interestLabelFor(blockId) {
  if (!INTEREST_BLOCKS.has(blockId)) return null;
  if (FLOWER_BLOCKS.has(blockId) && FLOWER_LABELS[blockId]) return FLOWER_LABELS[blockId];
  return OTHER_INTEREST_LABELS[blockId] || null;
}

export function timeLabelFor(timeOfDay) {
  if (timeOfDay >= 13000 && timeOfDay < 23000) return "night";
  if (timeOfDay >= 11000 && timeOfDay < 13000) return "dusk";
  if (timeOfDay >= 23000 || timeOfDay < 1000) return "dawn";
  return "day";
}

function blockIsOpen(block) {
  if (!block) return false;
  try {
    if (block.isAir) return true;
    if (block.isLiquid) return true;
  } catch {
    // Fall back to the id check below.
  }
  return PASSABLE_BLOCKS.has(shortId(block.typeId));
}

function isExposed(dimension, x, y, z) {
  return (
    blockIsOpen(getBlockSafe(dimension, x, y + 1, z)) ||
    blockIsOpen(getBlockSafe(dimension, x + 1, y, z)) ||
    blockIsOpen(getBlockSafe(dimension, x - 1, y, z)) ||
    blockIsOpen(getBlockSafe(dimension, x, y, z + 1)) ||
    blockIsOpen(getBlockSafe(dimension, x, y, z - 1))
  );
}

function hasCanopyNear(dimension, x, y, z) {
  for (let dy = 0; dy <= 4; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const block = getBlockSafe(dimension, x + dx, y + dy, z + dz);
        if (!block) continue;
        const id = shortId(block.typeId);
        if (id.includes("leaves") || id.includes("wart_block")) return true;
      }
    }
  }
  return false;
}

function scanSurroundings(dimension, dimensionId, location) {
  const resources = [];
  const pois = [];
  const radius = TIMING.terrainScanRadius;
  const vertical = TIMING.terrainScanHeight;
  const baseX = Math.floor(location.x);
  const baseY = Math.floor(location.y);
  const baseZ = Math.floor(location.z);

  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      if (dx * dx + dz * dz > radius * radius) continue;
      for (let dy = -vertical; dy <= vertical; dy++) {
        if (dx === 0 && dz === 0 && dy === 0) continue;
        const bx = baseX + dx;
        const by = baseY + dy;
        const bz = baseZ + dz;
        const block = getBlockSafe(dimension, bx, by, bz);
        if (!block) continue;
        const id = shortId(block.typeId);
        const center = { x: bx + 0.5, y: by, z: bz + 0.5 };
        const distance = dist3(center, location);

        const ore = ORE_BLOCKS[id];
        if (ore) {
          if (!isExposed(dimension, bx, by, bz)) continue;
          resources.push({
            dim: dimensionId,
            x: bx,
            y: by,
            z: bz,
            id,
            kind: "ore",
            drop: ore.drop,
            itemLabel: ore.itemLabel,
            label: friendlyOreLabel(id, ore.itemLabel),
            count: 1,
            dist: distance,
            center,
          });
          continue;
        }

        if (LOG_BLOCKS.has(id)) {
          if (!isExposed(dimension, bx, by, bz)) continue;
          if (!hasCanopyNear(dimension, bx, by, bz)) continue;
          const label = id.replace(/_/g, " ");
          resources.push({
            dim: dimensionId,
            x: bx,
            y: by,
            z: bz,
            id,
            kind: "log",
            drop: `minecraft:${id}`,
            itemLabel: label,
            label,
            count: 1,
            dist: distance,
            center,
          });
          continue;
        }

        if (id === "stone" && isExposed(dimension, bx, by, bz)) {
          resources.push({
            dim: dimensionId,
            x: bx,
            y: by,
            z: bz,
            id,
            kind: "stone",
            drop: "minecraft:cobblestone",
            itemLabel: "cobblestone",
            label: "cobblestone",
            count: 1,
            dist: distance,
            center,
          });
          continue;
        }

        const interestLabel = interestLabelFor(id);
        if (interestLabel) {
          pois.push({
            dim: dimensionId,
            x: bx,
            y: by,
            z: bz,
            id,
            label: interestLabel,
            dist: distance,
            center,
          });
        }
      }
    }
  }

  const rank = (resource) => (resource.kind === "stone" ? 1 : 0);
  resources.sort((a, b) => rank(a) - rank(b) || a.dist - b.dist);
  pois.sort((a, b) => a.dist - b.dist);
  return {
    resources: resources.slice(0, 8),
    pois: pois.slice(0, 6),
  };
}

function friendlyOreLabel(id, itemLabel) {
  if (id.includes("coal")) return "a coal vein";
  if (id.includes("copper")) return "a copper vein";
  if (id.includes("iron")) return "an iron vein";
  return `some ${itemLabel} ore`;
}

function playerLooksAt(player, companionEntity, approximateDistance) {
  if (approximateDistance > 10) return false;
  try {
    const view = player.getViewDirection();
    const eye = entityHead(player);
    const target = entityHead(companionEntity);
    const toTarget = normalize2D(target.x - eye.x, target.z - eye.z);
    // Use the full 3D direction to avoid false positives when a player looks far
    // above or below the companion.
    const dx = target.x - eye.x;
    const dy = target.y - eye.y;
    const dz = target.z - eye.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length < 0.001) return false;
    const dot = (view.x * dx + view.y * dy + view.z * dz) / length;
    if (dot < 0.86) return false;
    // A rough horizontal sanity check keeps the helper honest even if view data
    // is momentarily odd.
    const horizontalDot = view.x * toTarget.x + view.z * toTarget.z;
    return horizontalDot > 0.25;
  } catch {
    return false;
  }
}

function makeLookTarget(kind, point, priority, distance, entity) {
  return { kind, point, priority, dist: distance, entity: entity || null };
}

export function perceive(companion) {
  const entity = companion.entity;
  const dimension = entity.dimension;
  const dimensionId = dimension.id;
  const rawLocation = entity.location;
  const location = { x: rawLocation.x, y: rawLocation.y, z: rawLocation.z };
  const nowMs = Date.now();

  let timeOfDay = 6000;
  let day = 0;
  try {
    timeOfDay = world.getTimeOfDay();
  } catch {
    // Keep a neutral daytime fallback.
  }
  try {
    day = world.getDay();
  } catch {
    day = Math.floor(timeOfDay / 24000);
  }
  const label = timeLabelFor(timeOfDay);
  const isNight = label === "night";

  let weather = "Clear";
  try {
    const raw = dimension.getWeather();
    if (typeof raw === "string") weather = raw;
    else if (raw === 1) weather = "Rain";
    else if (raw === 2) weather = "Thunder";
  } catch {
    weather = "Clear";
  }

  const health = getHealthInfo(entity);

  // --- Players -------------------------------------------------------------
  let nearestPlayer = null;
  let nearestDist = Infinity;
  let playerLookingAtMe = null;
  let playersNearby = 0;
  let players = [];
  try {
    players = world.getAllPlayers();
  } catch {
    players = [];
  }
  for (const player of players) {
    if (!player) continue;
    try {
      if (!player.isValid) continue;
      if (player.dimension.id !== dimensionId) continue;
      const distance = dist3(player.location, location);
      if (distance <= TIMING.perceptionRadius) playersNearby++;
      if (distance < nearestDist) {
        nearestDist = distance;
        nearestPlayer = player;
      }
      if (!playerLookingAtMe && playerLooksAt(player, entity, distance)) {
        playerLookingAtMe = player;
      }
    } catch {
      // Skip players who left or changed dimension mid-scan.
    }
  }

  // --- Nearby entities ------------------------------------------------------
  const threats = [];
  const lookEntities = [];
  let nearbyEntities = [];
  try {
    nearbyEntities = dimension.getEntities({
      location,
      maxDistance: TIMING.entityScanRadius,
    });
  } catch {
    nearbyEntities = [];
  }
  for (const other of nearbyEntities) {
    if (!other) continue;
    try {
      if (!other.isValid) continue;
      if (other.id === entity.id) continue;
      if (other.typeId === "minecraft:player") continue;
      if (other.typeId === COMPANION_ID) continue;
      const id = shortId(other.typeId);
      const distance = dist3(other.location, location);
      const danger = HOSTILE_DANGER[id];
      if (danger !== undefined) {
        threats.push({ entity: other, id, dist: distance, danger });
      } else if (LOOKABLE_ENTITIES.has(id)) {
        lookEntities.push({ entity: other, id, dist: distance });
      }
    } catch {
      // Ignore entities that became invalid during the scan.
    }
  }
  threats.sort((a, b) => a.dist - b.dist);
  lookEntities.sort((a, b) => a.dist - b.dist);

  // --- Terrain scan ---------------------------------------------------------
  const { resources, pois } = scanSurroundings(dimension, dimensionId, location);

  // --- Things worth looking at ---------------------------------------------
  const lookTargets = [];
  if (playerLookingAtMe) {
    const distance = dist3(playerLookingAtMe.location, location);
    lookTargets.push(
      makeLookTarget("player", entityHead(playerLookingAtMe), 10, distance, playerLookingAtMe)
    );
  }
  if (nearestPlayer && nearestPlayer !== playerLookingAtMe && nearestDist <= 8) {
    lookTargets.push(
      makeLookTarget("player", entityHead(nearestPlayer), 4, nearestDist, nearestPlayer)
    );
  }
  for (const other of lookEntities.slice(0, 2)) {
    lookTargets.push(makeLookTarget("entity", entityHead(other.entity), 5, other.dist));
  }
  for (const poi of pois.slice(0, 2)) {
    lookTargets.push(makeLookTarget("block", poi.center, 2, poi.dist));
  }
  lookTargets.sort((a, b) => b.priority - a.priority || a.dist - b.dist);

  // --- Local blocks ---------------------------------------------------------
  let isInWater = false;
  try {
    isInWater = Boolean(entity.isInWater);
  } catch {
    isInWater = false;
  }
  const feetBlock = getBlockSafe(dimension, location.x, location.y, location.z);
  const belowBlock = getBlockSafe(dimension, location.x, location.y - 1, location.z);
  const feetId = feetBlock ? shortId(feetBlock.typeId) : undefined;
  const belowId = belowBlock ? shortId(belowBlock.typeId) : undefined;
  const isInLava = feetId === "lava" || feetId === "flowing_lava" || belowId === "lava";
  if (feetId === "water" || feetId === "flowing_water") isInWater = true;

  return {
    at: nowMs,
    dimensionId,
    location,
    timeOfDay,
    day,
    timeLabel: label,
    isNight,
    weather,
    health,
    nearestPlayer,
    nearestDist,
    playersNearby,
    playerLookingAtMe,
    threats,
    lookEntities,
    resources,
    pois,
    lookTargets,
    feetId,
    belowId,
    isInWater,
    isInLava,
  };
}
