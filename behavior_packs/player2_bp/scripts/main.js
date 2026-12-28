// Player 2 runtime entry point. Subscribes to world events, adopts companion
// entities that already exist when the world loads, and drives every loaded
// companion from a single lightweight interval.

import { system, world } from "@minecraft/server";
import { COMPANION_ID, TIMING } from "./config.js";
import { Companion } from "./companion.js";
import { handlePlayerInteract } from "./interaction.js";

const DIMENSIONS = ["overworld", "nether", "the_end"];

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
    }
  } catch {
    // Ignore.
  }
});

// --- Damage and interaction --------------------------------------------------

safeSubscribe(world.afterEvents.entityHurt, (event) => {
  try {
    const hurt = event && event.hurtEntity;
    if (!hurt || hurt.typeId !== COMPANION_ID) return;
    const companion = manager.get(hurt.id) || manager.adopt(hurt);
    if (companion) companion.onHurt(event);
  } catch {
    // A failed reaction must never take down the ticking runtime.
  }
});

safeSubscribe(world.afterEvents.playerInteractWithEntity, (event) => {
  handlePlayerInteract(event, manager);
});

safeSubscribe(world.afterEvents.worldLoad, () => {
  system.run(() => {
    try {
      manager.reconcile();
    } catch {
      // The regular sweep will try again shortly.
    }
  });
});

// --- Startup and loops -------------------------------------------------------

system.run(() => {
  try {
    manager.reconcile();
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

// Low-frequency safety sweep to adopt companions whose load event was missed.
system.runInterval(() => {
  try {
    manager.reconcile();
  } catch {
    // Ignore.
  }
}, TIMING.reconcileTicks);
