// Script-side crafting, food, storage and blueprints. A custom entity cannot
// open vanilla crafting screens, so recipes are simple item transformations
// performed on the companion's own 9-slot inventory.

import { ItemStack } from "@minecraft/server";
import { getBlockSafe, shortId } from "./util.js";
import * as memoryStore from "./memory.js";

const TOOL_TIERS = {
  pickaxe: { wooden_pickaxe: 1, golden_pickaxe: 1, stone_pickaxe: 2, iron_pickaxe: 3, diamond_pickaxe: 4 },
  sword: { wooden_sword: 1, golden_sword: 1, stone_sword: 2, iron_sword: 3, diamond_sword: 4 },
  axe: { wooden_axe: 1, golden_axe: 1, stone_axe: 2, iron_axe: 3, diamond_axe: 4 },
  hoe: { wooden_hoe: 1, golden_hoe: 1, stone_hoe: 2, iron_hoe: 3, diamond_hoe: 4 },
};

export const ORE_REQUIREMENTS = Object.freeze({
  coal: 1,
  copper: 2,
  iron: 2,
  stone: 1,
});

export const HUNT_DROPS = Object.freeze({
  chicken: { drop: "minecraft:raw_chicken", label: "raw chicken" },
  cow: { drop: "minecraft:raw_beef", label: "raw beef" },
  pig: { drop: "minecraft:raw_porkchop", label: "raw porkchop" },
  sheep: { drop: "minecraft:raw_mutton", label: "raw mutton" },
  rabbit: { drop: "minecraft:raw_rabbit", label: "raw rabbit" },
});

const COOKING = Object.freeze({
  raw_beef: ["cooked_beef", "cooked beef"],
  raw_porkchop: ["cooked_porkchop", "cooked porkchop"],
  raw_chicken: ["cooked_chicken", "cooked chicken"],
  raw_mutton: ["cooked_mutton", "cooked mutton"],
  raw_rabbit: ["cooked_rabbit", "cooked rabbit"],
  raw_cod: ["cooked_cod", "cooked cod"],
  raw_salmon: ["cooked_salmon", "cooked salmon"],
});

const FOODS = Object.freeze({
  cooked_beef: 22,
  cooked_porkchop: 20,
  cooked_mutton: 18,
  cooked_chicken: 16,
  cooked_salmon: 16,
  cooked_cod: 14,
  cooked_rabbit: 16,
  bread: 16,
  baked_potato: 14,
  apple: 8,
  carrot: 8,
  melon_slice: 6,
  sweet_berries: 4,
  dried_kelp: 5,
  raw_beef: 8,
  raw_porkchop: 8,
  raw_chicken: 7,
  raw_mutton: 7,
  raw_rabbit: 7,
  raw_cod: 6,
  raw_salmon: 6,
});

const KEEP_ITEMS = Object.freeze([
  "torch",
  "wheat_seeds",
  "coal",
  "stick",
]);

function getContainer(entity) {
  try {
    const inventory = entity.getComponent("minecraft:inventory");
    return inventory && inventory.container ? inventory.container : null;
  } catch {
    return null;
  }
}

export function countItem(companion, typeId) {
  const container = getContainer(companion.entity);
  if (!container) return 0;
  let total = 0;
  try {
    for (let slot = 0; slot < container.size; slot++) {
      const item = container.getItem(slot);
      if (item && item.typeId === typeId) total += item.amount || 1;
    }
  } catch {
    // Ignore a busy inventory.
  }
  return total;
}

export function countMatching(companion, predicate) {
  const container = getContainer(companion.entity);
  if (!container) return 0;
  let total = 0;
  try {
    for (let slot = 0; slot < container.size; slot++) {
      const item = container.getItem(slot);
      if (item && predicate(item.typeId, shortId(item.typeId))) total += item.amount || 1;
    }
  } catch {
    // Ignore.
  }
  return total;
}

export function giveItem(companion, typeId, amount = 1) {
  const container = getContainer(companion.entity);
  if (!container) return false;
  try {
    const remainder = container.addItem(new ItemStack(typeId, amount));
    if (remainder) {
      try {
        const dim = companion.entity.dimension;
        const loc = companion.entity.location;
        dim.spawnItem(remainder, { x: loc.x, y: loc.y + 1, z: loc.z });
      } catch {
        // Nothing else to do.
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function takeItem(companion, typeId, amount = 1) {
  const container = getContainer(companion.entity);
  if (!container) return 0;
  let left = amount;
  try {
    for (let slot = 0; slot < container.size && left > 0; slot++) {
      const item = container.getItem(slot);
      if (!item || item.typeId !== typeId) continue;
      const have = item.amount || 1;
      const take = Math.min(have, left);
      if (have - take <= 0) {
        container.setItem(slot, undefined);
      } else {
        item.amount = have - take;
        container.setItem(slot, item);
      }
      left -= take;
    }
  } catch {
    // Best effort.
  }
  return amount - left;
}

function takeMatching(companion, predicate, amount) {
  const container = getContainer(companion.entity);
  if (!container) return 0;
  let left = amount;
  try {
    for (let slot = 0; slot < container.size && left > 0; slot++) {
      const item = container.getItem(slot);
      if (!item || !predicate(item.typeId, shortId(item.typeId))) continue;
      const have = item.amount || 1;
      const take = Math.min(have, left);
      if (have - take <= 0) {
        container.setItem(slot, undefined);
      } else {
        item.amount = have - take;
        container.setItem(slot, item);
      }
      left -= take;
    }
  } catch {
    // Best effort.
  }
  return amount - left;
}

function isLogId(id) {
  return id.endsWith("_log") || id.endsWith("_wood") || id.endsWith("_stem") || id.endsWith("_hyphae");
}

function planksForLog(id) {
  const family = id.replace(/_(log|wood|stem|hyphae)$/, "");
  return `minecraft:${family}_planks`;
}

function isPlank(id) {
  return id.endsWith("_planks");
}

function isPlankItem(item) {
  return item && item.typeId.endsWith("_planks");
}

export function plankCount(companion) {
  return countMatching(companion, (typeId) => typeId.endsWith("_planks"));
}

export function cobbleCount(companion) {
  return (
    countItem(companion, "minecraft:cobblestone") +
    countItem(companion, "minecraft:cobbled_deepslate")
  );
}

export function buildingBlockCount(companion) {
  return (
    plankCount(companion) +
    cobbleCount(companion) +
    countItem(companion, "minecraft:stone") +
    countItem(companion, "minecraft:dirt") +
    countItem(companion, "minecraft:oak_log") +
    countItem(companion, "minecraft:spruce_log") +
    countItem(companion, "minecraft:birch_log") * 4
  );
}

/** Turn one log in the inventory into four planks. Returns true on success. */
export function craftPlanks(companion) {
  const container = getContainer(companion.entity);
  if (!container) return false;
  try {
    for (let slot = 0; slot < container.size; slot++) {
      const item = container.getItem(slot);
      if (!item) continue;
      const id = shortId(item.typeId);
      if (!isLogId(id)) continue;
      if ((item.amount || 1) > 1) {
        item.amount -= 1;
        container.setItem(slot, item);
      } else {
        container.setItem(slot, undefined);
      }
      giveItem(companion, planksForLog(id), 4);
      memoryStore.bumpStat(companion.memory, "crafts");
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** Make sure at least `wanted` planks exist, crafting from logs when needed. */
export function ensurePlanks(companion, wanted) {
  let guard = 0;
  while (plankCount(companion) < wanted && guard < 8) {
    if (!craftPlanks(companion)) break;
    guard++;
  }
  return plankCount(companion) >= wanted;
}

export function stickCount(companion) {
  return countItem(companion, "minecraft:stick");
}

/** Make sure at least `wanted` sticks exist, crafting them from planks. */
export function ensureSticks(companion, wanted) {
  let guard = 0;
  while (stickCount(companion) < wanted && guard < 8) {
    const container = getContainer(companion.entity);
    if (!container) break;
    let taken = 0;
    try {
      for (let slot = 0; slot < container.size && taken < 2; slot++) {
        const item = container.getItem(slot);
        if (!isPlankItem(item)) continue;
        const have = item.amount || 1;
        const take = Math.min(have, 2 - taken);
        if (have - take <= 0) container.setItem(slot, undefined);
        else {
          item.amount = have - take;
          container.setItem(slot, item);
        }
        taken += take;
      }
    } catch {
      break;
    }
    if (taken < 2) {
      break;
    }
    giveItem(companion, "minecraft:stick", 4);
    memoryStore.bumpStat(companion.memory, "crafts");
    guard++;
  }
  return stickCount(companion) >= wanted;
}

export function bestToolTier(companion, kind) {
  const table = TOOL_TIERS[kind] || {};
  let best = 0;
  const container = getContainer(companion.entity);
  if (!container) return 0;
  try {
    for (let slot = 0; slot < container.size; slot++) {
      const item = container.getItem(slot);
      if (!item) continue;
      const tier = table[shortId(item.typeId)];
      if (tier && tier > best) best = tier;
    }
  } catch {
    // Ignore.
  }
  return best;
}

function takeCobble(companion, amount) {
  const cobble = countItem(companion, "minecraft:cobblestone");
  const deepslate = countItem(companion, "minecraft:cobbled_deepslate");
  if (cobble + deepslate < amount) return false;
  let left = amount - takeItem(companion, "minecraft:cobblestone", Math.min(cobble, amount));
  if (left > 0) left -= takeItem(companion, "minecraft:cobbled_deepslate", left);
  return left <= 0;
}

/** Craft the best tool of a kind the companion can make from what it carries. */
export function ensureTool(companion, kind, minTier = 1) {
  let guard = 0;
  while (bestToolTier(companion, kind) < minTier && guard < 4) {
    guard++;
    const isStone = minTier >= 2 && cobbleCount(companion) >= 3;
    const material = isStone ? "stone" : "planks";
    const prefix = isStone ? "stone" : "wooden";
    const needSticks = kind === "sword" ? 1 : 2;
    const needMat = kind === "sword" || kind === "hoe" ? 2 : 3;
    if (isStone) {
      if (!takeCobble(companion, needMat)) continue;
      if (!ensureSticks(companion, needSticks)) break;
      giveItem(companion, `minecraft:${prefix}_${kind}`, 1);
    } else {
      if (!ensurePlanks(companion, needMat)) break;
      if (!ensureSticks(companion, needSticks)) break;
      takeMatching(companion, (typeId) => typeId.endsWith("_planks"), needMat);
      giveItem(companion, `minecraft:${prefix}_${kind}`, 1);
    }
    void material;
    memoryStore.bumpStat(companion.memory, "crafts");
  }
  return bestToolTier(companion, kind) >= minTier;
}

export function ensureTorches(companion, wanted) {
  let guard = 0;
  while (countItem(companion, "minecraft:torch") < wanted && guard < 4) {
    guard++;
    if (countItem(companion, "minecraft:coal") < 1) break;
    if (categoryTorchNeedsStick(companion)) {
      takeItem(companion, "minecraft:coal", 1);
      takeItem(companion, "minecraft:stick", 1);
      giveItem(companion, "minecraft:torch", 4);
      memoryStore.bumpStat(companion.memory, "crafts");
    }
  }
  return countItem(companion, "minecraft:torch") >= wanted;
}

function categoryTorchNeedsStick(companion) {
  return ensureSticks(companion, 1);
}

export function canCraftCampfire(companion) {
  if (countItem(companion, "minecraft:campfire") >= 1) return true;
  return (
    countItem(companion, "minecraft:coal") >= 1 &&
    (plankCount(companion) >= 2 || countMatching(companion, (t, id) => isLogId(id)) >= 1)
  );
}

export function craftCampfire(companion) {
  if (countItem(companion, "minecraft:campfire") >= 1) return true;
  if (countItem(companion, "minecraft:coal") < 1) return false;
  const logCount = countMatching(companion, (t, id) => isLogId(id));
  if (plankCount(companion) < 2 && logCount < 1) return false;
  if (plankCount(companion) < 2) craftPlanks(companion);
  if (!ensureSticks(companion, 2)) return false;
  takeMatching(companion, (typeId) => typeId.endsWith("_planks"), 2);
  takeItem(companion, "minecraft:stick", 2);
  takeItem(companion, "minecraft:coal", 1);
  giveItem(companion, "minecraft:campfire", 1);
  memoryStore.bumpStat(companion.memory, "crafts");
  return true;
}

/** Cook raw food into cooked food (caller checks that a campfire is nearby). */
export function cookRawFood(companion) {
  let cooked = 0;
  for (const [raw, entry] of Object.entries(COOKING)) {
    const have = countItem(companion, `minecraft:${raw}`);
    if (have < 1) continue;
    const take = Math.min(have, 3);
    if (takeItem(companion, `minecraft:${raw}`, take) < take) continue;
    giveItem(companion, `minecraft:${entry[0]}`, take);
    cooked += take;
  }
  if (cooked > 0) memoryStore.bumpStat(companion.memory, "crafts");
  return cooked;
}

export function isFoodType(typeId) {
  return Boolean(FOODS[shortId(typeId)]);
}

export function bestFood(companion) {
  const container = getContainer(companion.entity);
  if (!container) return null;
  let best = null;
  try {
    for (let slot = 0; slot < container.size; slot++) {
      const item = container.getItem(slot);
      if (!item) continue;
      const id = shortId(item.typeId);
      const energy = FOODS[id];
      if (!energy) continue;
      if (!best || energy > best.energy) best = { slot, id, energy };
    }
  } catch {
    return null;
  }
  return best;
}

/** Eat the best food carried. Returns {label, energy} or null. */
export function eatBestFood(companion) {
  const food = bestFood(companion);
  if (!food) return null;
  const container = getContainer(companion.entity);
  if (!container) return null;
  try {
    const item = container.getItem(food.slot);
    if (!item) return null;
    if ((item.amount || 1) > 1) {
      item.amount -= 1;
      container.setItem(food.slot, item);
    } else {
      container.setItem(food.slot, undefined);
    }
    memoryStore.addPreference(companion.memory, "food", food.id);
    memoryStore.bumpStat(companion.memory, "foodsEaten");
    return { label: food.id.replace(/_/g, " "), energy: food.energy };
  } catch {
    return null;
  }
}

/** Choose the building block item to spend: cobblestone first, then planks. */
export function chooseBuildingItem(companion) {
  if (countItem(companion, "minecraft:cobblestone") > 0) return "minecraft:cobblestone";
  if (countItem(companion, "minecraft:cobbled_deepslate") > 0) return "minecraft:cobbled_deepslate";
  const container = getContainer(companion.entity);
  if (!container) return null;
  try {
    for (let slot = 0; slot < container.size; slot++) {
      const item = container.getItem(slot);
      if (item && item.typeId.endsWith("_planks")) return item.typeId;
    }
  } catch {
    // Ignore.
  }
  return null;
}

function shelterCells() {
  const cells = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      if (dx === 0 && dz === 0) continue;
      for (let dy = 1; dy <= 2; dy++) {
        if (dx === 0 && dz === 1) continue; // doorway
        cells.push({ dx, dy, dz, kind: "block" });
      }
    }
  }
  return cells;
}

const BLUEPRINTS = Object.freeze({
  campfire: {
    label: "a campfire",
    cells: [{ dx: 0, dy: 1, dz: 0, kind: "campfire" }],
  },
  lookout: {
    label: "a lookout post",
    cells: [
      { dx: 0, dy: 1, dz: 0, kind: "block" },
      { dx: 0, dy: 2, dz: 0, kind: "block" },
      { dx: 0, dy: 3, dz: 0, kind: "block" },
      { dx: 0, dy: 4, dz: 0, kind: "block" },
      { dx: 0, dy: 5, dz: 0, kind: "torch" },
    ],
  },
  wall: {
    label: "a low wall",
    cells: [
      { dx: -1, dy: 1, dz: 0, kind: "block" },
      { dx: 0, dy: 1, dz: 0, kind: "block" },
      { dx: 1, dy: 1, dz: 0, kind: "block" },
      { dx: -1, dy: 2, dz: 0, kind: "block" },
      { dx: 0, dy: 2, dz: 0, kind: "block" },
      { dx: 1, dy: 2, dz: 0, kind: "block" },
    ],
  },
  shelter: {
    label: "a little shelter",
    cells: shelterCells(),
  },
});

/** Pick a blueprint the companion can actually afford right now. */
export function chooseBlueprint(companion) {
  const planks = plankCount(companion);
  const cobble = cobbleCount(companion);
  const logs = countMatching(companion, (typeId, id) => isLogId(id));
  const buildable = planks + cobble + logs * 4;
  const torches = countItem(companion, "minecraft:torch");
  const cards = [];
  for (const [kind, def] of Object.entries(BLUEPRINTS)) {
    if (kind === "campfire") {
      if (canCraftCampfire(companion)) cards.push({ kind, needBlocks: 0 });
      continue;
    }
    const needBlocks = def.cells.filter((cell) => cell.kind === "block").length;
    if (kind === "lookout" && torches < 1) continue;
    if (buildable < needBlocks) continue;
    cards.push({ kind, needBlocks });
  }
  if (cards.length === 0) return null;
  const pick = cards[Math.floor(Math.random() * cards.length)];
  const def = BLUEPRINTS[pick.kind];
  return {
    kind: pick.kind,
    label: def.label,
    cells: def.cells.map((cell) => ({ ...cell })),
    needBlocks: pick.needBlocks,
  };
}

export function loseBuildingMaterials(companion, amount) {
  let left = amount;
  const cobble = takeItem(companion, "minecraft:cobblestone", left);
  left -= cobble;
  if (left > 0) left -= takeItem(companion, "minecraft:cobbled_deepslate", left);
  if (left > 0) left -= takeMatching(companion, (typeId) => typeId.endsWith("_planks"), left);
  return amount - left;
}

/** Find a storage block near the companion and move surplus items into it. */
export function depositSurplus(companion) {
  let entity;
  try {
    entity = companion.entity;
    if (!entity || !entity.isValid) return 0;
  } catch {
    return 0;
  }
  const dim = entity.dimension;
  const loc = entity.location;
  const container = getContainer(entity);
  if (!container) return 0;
  let chest = null;
  const baseX = Math.floor(loc.x);
  const baseY = Math.floor(loc.y);
  const baseZ = Math.floor(loc.z);
  outer: for (let dx = -4; dx <= 4; dx++) {
    for (let dz = -4; dz <= 4; dz++) {
      for (let dy = -1; dy <= 2; dy++) {
        const block = getBlockSafe(dim, baseX + dx, baseY + dy, baseZ + dz);
        if (!block) continue;
        const id = shortId(block.typeId);
        if (id !== "chest" && id !== "trapped_chest" && id !== "barrel") continue;
        try {
          const component =
            block.getComponent("minecraft:inventory") || block.getComponent("inventory");
          if (component && component.container) {
            chest = component.container;
            break outer;
          }
        } catch {
          // Try another block.
        }
      }
    }
  }
  if (!chest) return 0;
  let moved = 0;
  try {
    for (let slot = 0; slot < container.size && moved < 16; slot++) {
      const item = container.getItem(slot);
      if (!item) continue;
      const id = shortId(item.typeId);
      if (KEEP_ITEMS.includes(id)) {
        if (id === "torch" && (item.amount || 1) > 6) {
          // Keep a few, store the rest below.
        } else continue;
      }
      if (
        id.endsWith("_pickaxe") ||
        id.endsWith("_sword") ||
        id.endsWith("_axe") ||
        id.endsWith("_hoe") ||
        id.endsWith("_shovel") ||
        FOODS[id] ||
        id === "wheat_seeds" ||
        id === "coal" ||
        id === "stick" ||
        id.endsWith("_planks")
      ) {
        continue;
      }
      const take = Math.min(item.amount || 1, 16);
      const stack = new ItemStack(item.typeId, take);
      try {
        const remainder = chest.addItem(stack);
        const stored = take - (remainder ? remainder.amount || 0 : 0);
        if (stored <= 0) continue;
        if ((item.amount || 1) - stored <= 0) container.setItem(slot, undefined);
        else {
          item.amount = (item.amount || 1) - stored;
          container.setItem(slot, item);
        }
        moved += stored;
      } catch {
        // Chest may be full.
      }
    }
  } catch {
    // Ignore storage issues.
  }
  return moved;
}

/** Items worth keeping for the journal/roleplay lists. */
export function itemLabel(typeId) {
  return shortId(typeId).replace(/_/g, " ");
}
