// Player 2 runtime entry point. Subscribes to world events, adopts companion
// entities that already exist when the world loads, and drives every loaded
// companion from a single lightweight interval.

import { system, world } from "@minecraft/server";
import { COLORS, COMPANION_ID, TIMING } from "./config.js";
import { Companion } from "./companion.js";
import { handlePlayerInteract } from "./interaction.js";
import { isHazardId, isPassableId, isWaterId } from "./movement.js";
import { getBlockIdSafe } from "./util.js";

const DIMENSIONS = ["overworld", "nether", "the_end"];
const AUTO_SPAWN_PROPERTY = "player2:auto_spawned";

class CompanionManager {
  constructor() {
    this.companions = new Map();
  }

  /** Attach to a loaded companion entity, reusing the controller when possible. */
  adopt(entity) {
    if (!entity) return null;
    try {
      if (entity.typeId !== COMPANION_ID) return null;
      if (!entity.isValid) return null;
    } catch {
      return null;
    }

    const existing = this.companions.get(entity.id);
    if (existing && !existing.disposed && existing.entity === entity) return existing;
    if (existing) {
      // Same id, new JS entity object after a chunk or world reload. The old
      // controller is retired and the new one rehydrates from dynamic properties.
      existing.disposed = true;
    }

    try {
      const companion = new Companion(entity, this);
      this.companions.set(entity.id, companion);
      return companion;
    } catch (error) {
      try {
        console.warn(
          `[Player 2] Could not adopt companion: ${error && error.message ? error.message : error}`
        );
      } catch {
        // Ignore logging failures.
      }
      return null;
    }
  }

  drop(id, companion) {
    const current = this.companions.get(id);
    if (!current) return;
    if (!companion || current === companion) this.companions.delete(id);
  }

  forgetRemoved(id, typeId) {
    if (typeId !== COMPANION_ID) return;
    const companion = this.companions.get(id);
    if (companion) {
      companion.disposed = true;
      this.companions.delete(id);
    }
  }

  get(id) {
    return this.companions.get(id);
  }

  all() {
    const result = [];
    for (const companion of this.companions.values()) {
      if (companion && !companion.disposed) result.push(companion);
    }
    return result;
  }

  /** Pick up companions that loaded without an event and retire stale handles. */
  reconcile() {
    for (const name of DIMENSIONS) {
      try {
        const dimension = world.getDimension(name);
        const loaded = dimension.getEntities({ type: COMPANION_ID });
        for (const entity of loaded) {
          try {
            if (entity && entity.isValid) this.adopt(entity);
          } catch {
            // Skip entities that unloaded mid-scan.
          }
        }
      } catch {
        // A dimension that isn't available is simply skipped.
      }
    }

    for (const [id, companion] of Array.from(this.companions.entries())) {
      let valid = false;
      try {
        valid = Boolean(companion.entity && companion.entity.isValid);
      } catch {
        valid = false;
      }
      if (!valid) {
        companion.disposed = true;
        this.companions.delete(id);
      }
    }
  }

  tick(now) {
    for (const companion of Array.from(this.companions.values())) {
      if (companion.disposed) {
        this.companions.delete(companion.id);
        continue;
      }
      companion.tick(now);
    }
  }
}

const manager = new CompanionManager();

// --- One-step setup -----------------------------------------------------------
// The first time a player enters a world with the packs enabled, Player 2
// arrives beside them so no spawn egg or command is needed. The world property
// keeps later joins from spawning duplicates.

let autoSpawnAttempted = false;

function worldHasCompanion() {
  for (const name of DIMENSIONS) {
    try {
      const dimension = world.getDimension(name);
      const found = dimension.getEntities({ type: COMPANION_ID });
      if (found && found.length > 0) return true;
    } catch {
      // An unavailable dimension is simply skipped.
    }
  }
  return false;
}

function findSpawnSpot(player) {
  const dimension = player.dimension;
  const origin = player.location;
  const baseX = Math.floor(origin.x);
  const baseY = Math.floor(origin.y);
  const baseZ = Math.floor(origin.z);
  const offsets = [
    [2, 0], [-2, 0], [0, 2], [0, -2],
    [2, 2], [-2, 2], [2, -2], [-2, -2],
    [1, 1], [-1, 1], [1, -1], [-1, -1],
    [3, 0], [-3, 0], [0, 3], [0, -3],
  ];
  for (const [dx, dz] of offsets) {
    const x = baseX + dx;
    const z = baseZ + dz;
    for (let dy = 3; dy >= -6; dy--) {
      const y = baseY + dy;
      const groundId = getBlockIdSafe(dimension, x, y - 1, z);
      if (!groundId || isHazardId(groundId) || isWaterId(groundId)) continue;
      const feetId = getBlockIdSafe(dimension, x, y, z);
      const headId = getBlockIdSafe(dimension, x, y + 1, z);
      if (!isPassableId(feetId) || !isPassableId(headId) || isWaterId(feetId)) continue;
      return { x: x + 0.5, y, z: z + 0.5 };
    }
  }
  return null;
}

function ensureCompanion(player) {
  if (autoSpawnAttempted || !player || !player.isValid) return;
  autoSpawnAttempted = true;
  try {
    let alreadySpawned = false;
    try {
      alreadySpawned = world.getDynamicProperty(AUTO_SPAWN_PROPERTY) === true;
    } catch {
      alreadySpawned = false;
    }
    if (alreadySpawned) return;

    if (worldHasCompanion()) {
      try {
        world.setDynamicProperty(AUTO_SPAWN_PROPERTY, true);
      } catch {
        // Already-adopted companions are enough; skip spawning again.
      }
      return;
    }

    const spot = findSpawnSpot(player);
    if (!spot) {
      autoSpawnAttempted = false;
      return;
    }
    const entity = player.dimension.spawnEntity(COMPANION_ID, spot);
    if (!entity) {
      autoSpawnAttempted = false;
      return;
    }
    try {
      world.setDynamicProperty(AUTO_SPAWN_PROPERTY, true);
    } catch {
      // The loaded companion check still prevents duplicates nearby.
    }
    const companion = manager.adopt(entity);
    try {
      const name = companion && companion.profile ? companion.profile.name : "Player 2";
      player.sendMessage(
        `${COLORS.name}${name}${COLORS.reset}${COLORS.text} is here! Look at them and tap Interact (or right-click) to talk.${COLORS.reset}`
      );
    } catch {
      // A message failure must not undo the spawn.
    }
  } catch (error) {
    autoSpawnAttempted = false;
    try {
      console.warn(
        `[Player 2] Could not place the companion: ${error && error.message ? error.message : error}`
      );
    } catch {
      // Ignore.
    }
  }
}

function ensureCompanionForWorld() {
  if (autoSpawnAttempted) return;
  try {
    const players = world.getAllPlayers();
    if (players && players.length > 0) ensureCompanion(players[0]);
  } catch {
    // Try again on the next spawn or reconcile pass.
  }
}

function safeSubscribe(signal, callback) {
  if (!signal || typeof signal.subscribe !== "function") return;
  try {
    signal.subscribe(callback);
  } catch {
    // An optional event being unavailable should not stop the addon.
  }
}

// --- Entity lifecycle --------------------------------------------------------

safeSubscribe(world.afterEvents.entitySpawn, (event) => {
  try {
    if (event && event.entity && event.entity.typeId === COMPANION_ID) {
      manager.adopt(event.entity);
    }
  } catch {
    // Ignore transient entity states while spawning.
  }
});

safeSubscribe(world.afterEvents.entityLoad, (event) => {
  try {
    if (event && event.entity && event.entity.typeId === COMPANION_ID) {
      manager.adopt(event.entity);
    }
  } catch {
    // The reconcile pass will catch it on the next sweep if the entity was busy.
  }
});

safeSubscribe(world.afterEvents.entityRemove, (event) => {
  try {
    if (event && event.typeId === COMPANION_ID) {
      manager.forgetRemoved(event.removedEntityId, event.typeId);
    }
  } catch {
    // Ignore.
  }
});

safeSubscribe(world.afterEvents.entityDie, (event) => {
  try {
    if (event && event.deadEntity && event.deadEntity.typeId === COMPANION_ID) {
      manager.forgetRemoved(event.deadEntity.id, COMPANION_ID);
    } else if (event && event.deadEntity && event.deadEntity.typeId === "minecraft:player") {
      for (const companion of manager.all()) {
        try {
          companion.onPlayerDied(event.deadEntity);
        } catch {
          // One companion failing must not stop the others from reacting.
        }
      }
    }
  } catch {
    // Ignore.
  }
});

// --- Damage and interaction --------------------------------------------------

safeSubscribe(world.afterEvents.entityHurt, (event) => {
  try {
    const hurt = event && event.hurtEntity;
    if (!hurt) return;
    if (hurt.typeId === COMPANION_ID) {
      const companion = manager.get(hurt.id) || manager.adopt(hurt);
      if (companion) companion.onHurt(event);
      return;
    }
    if (hurt.typeId === "minecraft:player") {
      for (const companion of manager.all()) {
        try {
          companion.onPlayerHurt(event);
        } catch {
          // Ignore individual failures.
        }
      }
    }
  } catch {
    // A failed reaction must never take down the ticking runtime.
  }
});

safeSubscribe(world.afterEvents.explosion, (event) => {
  try {
    if (!event || !event.location) return;
    const dimId = event.dimension && event.dimension.id ? event.dimension.id : null;
    for (const companion of manager.all()) {
      try {
        companion.onExplosion(event.location, dimId);
      } catch {
        // Ignore individual failures.
      }
    }
  } catch {
    // Explosion events are optional.
  }
});

safeSubscribe(world.afterEvents.playerInteractWithEntity, (event) => {
  handlePlayerInteract(event, manager);
});

safeSubscribe(world.afterEvents.playerSpawn, (event) => {
  try {
    if (event && event.initialSpawn && event.player) ensureCompanion(event.player);
  } catch {
    // The reconcile pass will try again shortly.
  }
});

safeSubscribe(world.afterEvents.worldLoad, () => {
  system.run(() => {
    try {
      manager.reconcile();
      ensureCompanionForWorld();
    } catch {
      // The regular sweep will try again shortly.
    }
  });
});

// --- Startup and loops -------------------------------------------------------

system.run(() => {
  try {
    manager.reconcile();
    ensureCompanionForWorld();
  } catch (error) {
    try {
      console.warn(
        `[Player 2] Startup scan failed: ${error && error.message ? error.message : error}`
      );
    } catch {
      // Ignore.
    }
  }
});

// One interval for every companion: each instance advances its own cadence by
// counting calls, so nothing depends on absolute tick parity.
system.runInterval(() => {
  try {
    manager.tick(system.currentTick);
  } catch (error) {
    try {
      console.warn(
        `[Player 2] Tick failed: ${error && error.message ? error.message : error}`
      );
    } catch {
      // Ignore.
    }
  }
}, 2);

// Low-frequency safety sweep to adopt companions whose load event was missed,
// and to place Player 2 if the first-join event was missed.
system.runInterval(() => {
  try {
    manager.reconcile();
    ensureCompanionForWorld();
  } catch {
    // Ignore.
  }
}, TIMING.reconcileTicks);
