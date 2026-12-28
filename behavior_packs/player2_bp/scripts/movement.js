// Movement: a small script-driven steering layer on top of the entity's physical
// body. Bedrock's stable Script API does not expose a navigateTo() call for custom
// entities, so Player 2 probes the ground ahead, chooses a walkable direction,
// jumps one-block steps, swims, climbs ladders and recovers from being stuck.

import { BlockPermutation, system } from "@minecraft/server";
import {
  HAZARD_BLOCKS,
  LAVA_BLOCKS,
  PASSABLE_BLOCKS,
  PASSABLE_SUFFIXES,
  WATER_BLOCKS,
} from "./config.js";
import {
  clamp,
  getBlockSafe,
  horizDist,
  randomFloat,
  rotate2D,
  shortId,
  yawFromDirection,
} from "./util.js";

const PROBE_DISTANCE = 0.95;
const STEP_OFFSETS_DEG = [0, 25, -25, 50, -50, 80, -80, 110, -110, 140, -140, 180];
const JUMP_VELOCITY = 0.5;
const MAX_DROP = 3;
const DEG_TO_RAD = Math.PI / 180;

export function isWaterId(id) {
  return WATER_BLOCKS.has(id);
}

export function isLavaId(id) {
  return LAVA_BLOCKS.has(id);
}

export function isHazardId(id) {
  return HAZARD_BLOCKS.has(id);
}

export function isPassableId(id) {
  if (!id) return false;
  if (PASSABLE_BLOCKS.has(id)) return true;
  if (HAZARD_BLOCKS.has(id) || LAVA_BLOCKS.has(id)) return false;
  for (const suffix of PASSABLE_SUFFIXES) {
    if (id.endsWith(suffix)) return true;
  }
  return false;
}

/** Open a door or fence gate directly ahead so steering can walk through it. */
function openDoorsAhead(dimension, loc, dirX, dirZ) {
  try {
    const length = Math.sqrt(dirX * dirX + dirZ * dirZ) || 1;
    const aheadX = Math.floor(loc.x + (dirX / length) * 0.9);
    const aheadZ = Math.floor(loc.z + (dirZ / length) * 0.9);
    const feetY = Math.floor(loc.y);
    for (const dy of [0, 1]) {
      const block = getBlockSafe(dimension, aheadX, feetY + dy, aheadZ);
      if (!block) continue;
      const id = shortId(block.typeId);
      if (!id.endsWith("_door") && !id.endsWith("_fence_gate")) continue;
      const states = block.permutation.getAllStates();
      if (!states || states.open_bit === true) continue;
      block.setPermutation(BlockPermutation.resolve(block.typeId, { ...states, open_bit: true }));
    }
  } catch {
    // Doors are best-effort; steering still jumps and recovers around obstacles.
  }
}

export function walkSpeedFor(companion) {
  const laziness = companion?.profile?.traits?.laziness ?? 5;
  return 0.091 + (10 - laziness) * 0.0023;
}

export function runSpeedFor(companion) {
  const traits = companion?.profile?.traits ?? {};
  const bravery = traits.bravery ?? 5;
  const laziness = traits.laziness ?? 5;
  const speed = 0.148 + bravery * 0.0012 + (10 - laziness) * 0.0011;
  return Math.max(walkSpeedFor(companion) + 0.035, speed);
}

/**
 * Inspect one block column and return the nearest safe feet position relative to
 * referenceFeetY, or null when there is no reachable floor within the limits.
 */
export function columnCandidate(
  dimension,
  bx,
  bz,
  referenceFeetY,
  up = 1,
  down = MAX_DROP,
  allowWater = true
) {
  for (let feetY = referenceFeetY + up; feetY >= referenceFeetY - down; feetY--) {
    const floor = getBlockSafe(dimension, bx, feetY - 1, bz);
    const feet = getBlockSafe(dimension, bx, feetY, bz);
    const head = getBlockSafe(dimension, bx, feetY + 1, bz);
    if (!floor || !feet || !head) continue;

    const floorId = shortId(floor.typeId);
    const feetId = shortId(feet.typeId);
    const headId = shortId(head.typeId);

    // The floor must be solid and harmless.
    if (isWaterId(floorId) || isLavaId(floorId) || isHazardId(floorId)) continue;
    if (isPassableId(floorId)) continue;

    // Feet and head space must be open. Liquids other than water and fire-like
    // hazards are rejected.
    if (!isPassableId(feetId) || !isPassableId(headId)) continue;
    if (
      isHazardId(feetId) ||
      isHazardId(headId) ||
      isLavaId(feetId) ||
      isLavaId(headId)
    ) {
      continue;
    }

    const wet = isWaterId(feetId) || isWaterId(headId);
    if (wet && !allowWater) continue;

    const stepUp = feetY - referenceFeetY;
    let extraCost = 0;
    if (stepUp > 0) extraCost += 1.1;
    else if (stepUp < 0) extraCost += Math.abs(stepUp) * 0.35;
    if (wet) extraCost += 3.2;

    return {
      bx,
      bz,
      feetY,
      stepUp,
      water: wet,
      extraCost,
      climbable:
        feetId === "ladder" ||
        headId === "ladder" ||
        floorId === "ladder" ||
        (feetId.includes("vine") || headId.includes("vine")),
    };
  }
  return null;
}

/** Find a dry, safe place to stand next to a block (for gathering, looking, etc.). */
export function findApproachSpot(dimension, blockLoc, referenceLoc, maxRadius = 2) {
  const refY = Math.floor(referenceLoc.y);
  const bx0 = Math.floor(blockLoc.x);
  const by0 = Math.floor(blockLoc.y);
  const bz0 = Math.floor(blockLoc.z);
  let best = null;
  let bestScore = Infinity;

  for (let dx = -maxRadius; dx <= maxRadius; dx++) {
    for (let dz = -maxRadius; dz <= maxRadius; dz++) {
      if (dx === 0 && dz === 0) continue;
      const offset = Math.sqrt(dx * dx + dz * dz);
      if (offset > maxRadius + 0.35) continue;
      const col = columnCandidate(dimension, bx0 + dx, bz0 + dz, refY, 1, 3, false);
      if (!col) continue;
      const spot = { x: col.bx + 0.5, y: col.feetY, z: col.bz + 0.5 };
      const blockCenterX = bx0 + 0.5;
      const blockCenterZ = bz0 + 0.5;
      const distanceToBlock = Math.sqrt(
        (spot.x - blockCenterX) * (spot.x - blockCenterX) +
          (spot.z - blockCenterZ) * (spot.z - blockCenterZ)
      );
      if (distanceToBlock < 0.9) continue;
      // Don't pick a spot far above the block's own level unless nothing else is
      // available; standing on top of the target resource should be a last resort.
      const verticalToBlock = spot.y - by0;
      const score =
        distanceToBlock +
        horizDist(spot, referenceLoc) * 0.35 +
        Math.abs(spot.y - referenceLoc.y) * 0.8 +
        Math.max(0, verticalToBlock) * 0.75;
      if (score < bestScore) {
        bestScore = score;
        best = spot;
      }
    }
  }
  return best;
}

/** Find the nearest safe standing position around a point, usually for unsticking. */
export function findStandingSpotNear(dimension, origin, maxRadius = 3, options = {}) {
  const refY = Math.floor(origin.y);
  const ox = Math.floor(origin.x);
  const oz = Math.floor(origin.z);
  for (let radius = 1; radius <= maxRadius; radius++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
        const col = columnCandidate(dimension, ox + dx, oz + dz, refY, 1, 2, false);
        if (!col) continue;
        const spot = { x: col.bx + 0.5, y: col.feetY, z: col.bz + 0.5 };
        if (options.avoid && options.avoid(spot)) continue;
        return spot;
      }
    }
  }
  return null;
}

/** Sample random dry, safe ground between minRadius and maxRadius from origin. */
export function findRandomStandingSpot(dimension, origin, minRadius, maxRadius, options = {}) {
  const refY = Math.floor(origin.y);
  const tries = options.tries ?? 14;
  const up = options.up ?? 1;
  const down = options.down ?? 3;
  let best = null;
  let bestScore = Infinity;

  for (let i = 0; i < tries; i++) {
    const angle = randomFloat(0, Math.PI * 2);
    const radius = randomFloat(minRadius, maxRadius);
    const bx = Math.floor(origin.x + Math.cos(angle) * radius);
    const bz = Math.floor(origin.z + Math.sin(angle) * radius);
    if (bx === Math.floor(origin.x) && bz === Math.floor(origin.z)) continue;
    const col = columnCandidate(dimension, bx, bz, refY, up, down, false);
    if (!col) continue;
    const spot = { x: col.bx + 0.5, y: col.feetY, z: col.bz + 0.5 };
    if (options.avoid && options.avoid(spot)) continue;
    const score = Math.abs(col.stepUp) * 1.4 + Math.random() * 0.9;
    if (score < bestScore) {
      bestScore = score;
      best = spot;
      if (score < 0.7) break;
    }
  }
  return best;
}

/**
 * Find a safe spot in a general retreat direction. Used when escaping from a
 * hostile mob or backing away from a player who hit too hard.
 */
export function findRetreatSpot(dimension, origin, dirX, dirZ, distance = 8, options = {}) {
  const refY = Math.floor(origin.y);
  const baseAngle = Math.atan2(dirZ, dirX);
  const offsets = [0, 25, -25, 50, -50, 80, -80, 110, -110];
  const radii = [distance, distance - 2, distance + 1.5, 4];
  let best = null;
  let bestScore = -Infinity;

  for (const offset of offsets) {
    for (const radius of radii) {
      if (radius < 2) continue;
      const angle = baseAngle + offset * DEG_TO_RAD;
      const bx = Math.floor(origin.x + Math.cos(angle) * radius);
      const bz = Math.floor(origin.z + Math.sin(angle) * radius);
      const col = columnCandidate(dimension, bx, bz, refY, 1, 3, false);
      if (!col) continue;
      const spot = { x: col.bx + 0.5, y: col.feetY, z: col.bz + 0.5 };
      if (options.avoid && options.avoid(spot)) continue;
      const dx = spot.x - origin.x;
      const dz = spot.z - origin.z;
      const length = Math.sqrt(dx * dx + dz * dz) || 1;
      const alignment = (dx * dirX + dz * dirZ) / length;
      const score =
        alignment * 2.0 +
        Math.min(radius, 9) * 0.12 -
        Math.abs(col.stepUp) * 0.25 -
        Math.abs(offset) * 0.004;
      if (score > bestScore) {
        bestScore = score;
        best = spot;
      }
    }
  }
  return best;
}

export class Navigator {
  constructor(companion) {
    this.companion = companion;
    this.active = false;
    this.target = null;
    this.arriveRadius = 1.0;
    this.mode = "walk";
    this.status = "idle";
    this.lastTick = -1;
    this.lastPos = null;
    this.lastProgressTick = 0;
    this.stuckSamples = 0;
    this.recoveryTicks = 0;
    this.recoveryAngle = 0;
    this.recoveryAttempts = 0;
    this.rescueAttempts = 0;
    this.lastOffset = 0;
    this.lastJumpTick = -100;
    this.blockedTicks = 0;
  }

  get entity() {
    return this.companion.entity;
  }

  navigateTo(target, options = {}) {
    if (
      !target ||
      !Number.isFinite(Number(target.x)) ||
      !Number.isFinite(Number(target.y)) ||
      !Number.isFinite(Number(target.z))
    ) {
      return false;
    }
    const dimId =
      options.dimId ||
      target.dimId ||
      (this.entity && this.entity.isValid ? this.entity.dimension.id : this.target?.dimId);
    if (!dimId) return false;

    const now = system.currentTick;
    const changed =
      !this.target ||
      this.target.dimId !== dimId ||
      horizDist(this.target, target) > 3.5;

    this.target = {
      x: Number(target.x),
      y: Number(target.y),
      z: Number(target.z),
      dimId,
    };
    this.arriveRadius = options.arriveRadius ?? 1.0;
    this.mode = options.mode === "run" ? "run" : "walk";
    this.active = true;
    this.status = "moving";

    if (changed) {
      this.stuckSamples = 0;
      this.recoveryTicks = 0;
      this.recoveryAngle = 0;
      this.recoveryAttempts = 0;
      this.rescueAttempts = 0;
      this.lastOffset = 0;
      this.blockedTicks = 0;
      this.lastProgressTick = now;
      this.lastPos = null;
    } else if (this.lastProgressTick <= 0) {
      this.lastProgressTick = now;
    }
    return true;
  }

  stop() {
    this.active = false;
    this.target = null;
    this.status = "idle";
    this.recoveryTicks = 0;
    this.recoveryAngle = 0;
    this.stuckSamples = 0;
    this.blockedTicks = 0;
    this.lastOffset = 0;
    this.lastPos = null;

    const entity = this.entity;
    if (entity && entity.isValid) {
      try {
        if (entity.isOnGround) entity.clearVelocity();
      } catch {
        // Velocity is best-effort.
      }
    }
  }

  isRushing() {
    return this.active && this.mode === "run";
  }

  tick(now = system.currentTick) {
    if (!this.active || !this.target) return this.status;
    if (this.lastTick === now) return this.status;
    this.lastTick = now;

    const entity = this.entity;
    if (!entity || !entity.isValid) return this._fail();

    let loc;
    let dim;
    try {
      loc = entity.location;
      dim = entity.dimension;
    } catch {
      return this._fail();
    }
    const target = this.target;
    if (dim.id !== target.dimId) return this._fail();

    const dx = target.x - loc.x;
    const dz = target.z - loc.z;
    const hdist = Math.sqrt(dx * dx + dz * dz);
    const vdelta = target.y - loc.y;

    if (hdist <= this.arriveRadius && Math.abs(vdelta) <= 1.8) return this._arrive();
    if (hdist > 64) return this._fail();

    let onGround = false;
    let isInWater = false;
    let isClimbing = false;
    try {
      onGround = Boolean(entity.isOnGround);
      isInWater = Boolean(entity.isInWater);
      isClimbing = Boolean(entity.isClimbing);
    } catch {
      // Defaults are safe.
    }

    // Deep water: paddle toward the target and bob up when the head goes under.
    if (isInWater && !onGround) {
      this._swim(entity, dim, loc, dx, dz, hdist);
      this._noteMovement(now, loc);
      return this.status;
    }

    // Ladders and vines: keep moving toward the ladder column while climbing up.
    if (isClimbing && vdelta > 0.6) {
      const unit = hdist > 0.001 ? { x: dx / hdist, z: dz / hdist } : { x: 0, z: 0 };
      try {
        const velocity = entity.getVelocity();
        const vx = unit.x * 0.04;
        const vz = unit.z * 0.04;
        entity.applyImpulse({
          x: vx - (Number(velocity.x) || 0),
          y: 0.16 - (Number(velocity.y) || 0),
          z: vz - (Number(velocity.z) || 0),
        });
        if (unit.x !== 0 || unit.z !== 0) {
          entity.setRotation({ x: 0, y: yawFromDirection(unit.x, unit.z) });
        }
      } catch {
        // Keep trying on the next tick.
      }
      this._noteMovement(now, loc);
      return this.status;
    }

    let goalX = hdist > 0.001 ? dx / hdist : 0;
    let goalZ = hdist > 0.001 ? dz / hdist : 0;

    if (this.recoveryTicks > 0) {
      const rotated = rotate2D(goalX, goalZ, this.recoveryAngle * DEG_TO_RAD);
      goalX = rotated.x;
      goalZ = rotated.z;
      this.recoveryTicks = Math.max(0, this.recoveryTicks - 4);
    }

    if (goalX === 0 && goalZ === 0) {
      // Straight above or below. Try to hop/climb; otherwise the rescue logic
      // below will keep us from hanging forever.
      if (onGround && vdelta > 0.6 && now - this.lastJumpTick >= 8) {
        this._applyJump(entity);
        this.lastJumpTick = now;
      }
      this._noteMovement(now, loc);
      return this.status;
    }

    const speed =
      (this.mode === "run" ? runSpeedFor(this.companion) : walkSpeedFor(this.companion)) *
      clamp(hdist / 1.8, 0.5, 1);
    const probe = clamp(hdist - this.arriveRadius * 0.4, 0.4, PROBE_DISTANCE);

    openDoorsAhead(dim, loc, goalX, goalZ);
    const step = this._chooseStep(dim, loc, goalX, goalZ, probe);
    if (!step) {
      this.blockedTicks++;
      if (onGround && now - this.lastJumpTick >= 8) {
        // Hop in place; if the blocker is a one-block ledge this often clears it.
        this._jumpToward(entity, goalX, goalZ, speed * 0.4, now);
        this.lastJumpTick = now;
      }
      if (this.blockedTicks >= 2 && this.recoveryTicks <= 0) {
        this._beginRecovery();
      }
      this._noteMovement(now, loc);
      return this.status;
    }

    this.blockedTicks = 0;
    this.lastOffset = step.offset;

    let jump = false;
    if (step.stepUp > 0 && onGround && now - this.lastJumpTick >= 7) {
      jump = true;
      this.lastJumpTick = now;
    }

    this._setHorizontalVelocity(entity, step.dir.x * speed, step.dir.z * speed, jump, onGround);
    try {
      entity.setRotation({ x: 0, y: yawFromDirection(step.dir.x, step.dir.z) });
    } catch {
      // Rotation is cosmetic.
    }

    this._noteMovement(now, loc);
    return this.status;
  }

  _chooseStep(dim, loc, goalX, goalZ, probe) {
    let best = null;
    let bestCost = Infinity;
    const referenceY = Math.floor(loc.y);
    const previousOffset = this.recoveryTicks > 0 ? 0 : this.lastOffset || 0;

    for (let i = 0; i < STEP_OFFSETS_DEG.length; i++) {
      const deg = STEP_OFFSETS_DEG[i];
      const dir = rotate2D(goalX, goalZ, deg * DEG_TO_RAD);
      const px = loc.x + dir.x * probe;
      const pz = loc.z + dir.z * probe;
      const col = columnCandidate(
        dim,
        Math.floor(px),
        Math.floor(pz),
        referenceY,
        1,
        MAX_DROP,
        true
      );
      if (!col) continue;

      // Paddle through one-block puddles, but avoid stepping down into deeper
      // water where the floor may be out of jumping reach.
      if (col.water && col.stepUp < 0) continue;

      let cost = col.extraCost + Math.abs(deg) * 0.018;
      if (deg === 0) cost -= 0.06;
      if (this.recoveryTicks <= 0) {
        cost += Math.min(Math.abs(deg - previousOffset), 360) * 0.0006;
      }
      if (col.water && this.mode === "run") cost += 0.5;
      if (col.climbable) cost += 0.05;

      if (cost < bestCost) {
        bestCost = cost;
        best = {
          dir,
          offset: deg,
          stepUp: col.stepUp,
          water: col.water,
        };
      }
    }
    return best;
  }

  _swim(entity, dim, loc, dx, dz, hdist) {
    const unitX = hdist > 0.001 ? dx / hdist : 0;
    const unitZ = hdist > 0.001 ? dz / hdist : 0;
    const headBlock = getBlockSafe(dim, loc.x, loc.y + 1.6, loc.z);
    const headId = headBlock ? shortId(headBlock.typeId) : "";
    const submerged = isWaterId(headId);
    try {
      const velocity = entity.getVelocity();
      const vx = unitX * 0.085;
      const vz = unitZ * 0.085;
      let impulseY = 0;
      if (submerged) {
        impulseY = 0.1 - (Number(velocity.y) || 0);
        if (impulseY < 0.05) impulseY = 0.05;
      }
      entity.applyImpulse({
        x: vx - (Number(velocity.x) || 0),
        y: impulseY,
        z: vz - (Number(velocity.z) || 0),
      });
      if (unitX !== 0 || unitZ !== 0) {
        entity.setRotation({ x: 0, y: yawFromDirection(unitX, unitZ) });
      }
    } catch {
      // Water movement is best-effort; buoyancy behavior keeps the entity afloat.
    }
  }

  _setHorizontalVelocity(entity, vx, vz, jump, onGround) {
    try {
      if (onGround) {
        entity.clearVelocity();
        entity.applyImpulse({ x: vx, y: jump ? JUMP_VELOCITY : 0, z: vz });
      } else {
        const velocity = entity.getVelocity();
        const impulse = {
          x: vx - (Number(velocity.x) || 0),
          y: jump ? JUMP_VELOCITY - (Number(velocity.y) || 0) : 0,
          z: vz - (Number(velocity.z) || 0),
        };
        entity.applyImpulse(impulse);
      }
    } catch {
      try {
        entity.applyImpulse({ x: vx, y: jump ? JUMP_VELOCITY : 0, z: vz });
      } catch {
        // If impulses are unavailable we will be detected as stuck and rescued.
      }
    }
  }

  _jumpToward(entity, dirX, dirZ, speed, now) {
    try {
      if (entity.isOnGround) {
        entity.clearVelocity();
        entity.applyImpulse({ x: dirX * speed, y: JUMP_VELOCITY, z: dirZ * speed });
      }
    } catch {
      // Ignore.
    }
    this.lastJumpTick = now;
  }

  _applyJump(entity) {
    try {
      entity.clearVelocity();
      entity.applyImpulse({ x: 0, y: JUMP_VELOCITY, z: 0 });
    } catch {
      // Ignore.
    }
  }

  _noteMovement(now, loc) {
    const current = { x: loc.x, y: loc.y, z: loc.z };
    if (this.lastPos) {
      const moved = horizDist(current, this.lastPos) + Math.abs(current.y - this.lastPos.y) * 0.5;
      if (moved >= 0.07) {
        this.stuckSamples = 0;
        this.lastProgressTick = now;
      } else if (this.recoveryTicks <= 0) {
        this.stuckSamples++;
        if (this.stuckSamples >= 3) {
          this._beginRecovery();
        }
      }
    } else if (this.lastProgressTick <= 0) {
      this.lastProgressTick = now;
    }
    this.lastPos = current;

    // Roughly five and a half seconds with no measurable progress: try a careful
    // rescue teleport to a nearby safe tile, then give up so the activity can
    // choose something else.
    if (now - this.lastProgressTick > 110) {
      if (!this._tryRescue(now)) {
        this._fail();
      }
    }
  }

  _beginRecovery() {
    this.stuckSamples = 0;
    this.recoveryAttempts++;
    const side = this.recoveryAttempts % 2 === 1 ? 1 : -1;
    this.recoveryAngle = side * randomFloat(85, 130);
    this.recoveryTicks = 12;
    this.lastOffset = 0;
    this.lastPos = null;
    this.blockedTicks = 0;
  }

  _tryRescue(now) {
    if (this.rescueAttempts >= 2 || !this.target) return false;
    const entity = this.entity;
    if (!entity || !entity.isValid) return false;
    let dim;
    try {
      dim = entity.dimension;
    } catch {
      return false;
    }

    this.rescueAttempts++;
    // Prefer a safe spot next to the target when it is nearby and loaded.
    let spot = null;
    if (horizDist(entity.location, this.target) <= 12) {
      spot = findStandingSpotNear(dim, this.target, 2.5);
    }
    if (!spot) {
      spot = findStandingSpotNear(dim, entity.location, 2.5);
    }
    if (!spot) return false;

    try {
      entity.clearVelocity();
      entity.teleport(spot);
    } catch {
      return false;
    }
    this.lastPos = null;
    this.stuckSamples = 0;
    this.recoveryTicks = 0;
    this.blockedTicks = 0;
    this.lastProgressTick = now;
    return true;
  }

  _arrive() {
    this.active = false;
    this.target = null;
    this.status = "arrived";
    this.recoveryTicks = 0;
    this.stuckSamples = 0;
    this.blockedTicks = 0;
    const entity = this.entity;
    if (entity && entity.isValid) {
      try {
        if (entity.isOnGround) entity.clearVelocity();
      } catch {
        // Ignore.
      }
    }
    return "arrived";
  }

  _fail() {
    this.active = false;
    this.target = null;
    this.status = "failed";
    this.recoveryTicks = 0;
    this.stuckSamples = 0;
    this.blockedTicks = 0;
    return "failed";
  }
}
