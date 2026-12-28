// One Companion instance wraps one Player 2 entity: its persistent profile,
// memory and state, its perception snapshot, its navigator, and the per-tick
// orchestration of threat response, activities, needs, looking and persistence.

import { ItemStack, system, world } from "@minecraft/server";
import {
  ACTIVITY_COOLDOWNS,
  COLORS,
  COMPANION_ID,
  HOSTILE_DANGER,
} from "./config.js";
import { createProfile } from "./personality.js";
import * as memoryStore from "./memory.js";
import { perceive } from "./perception.js";
import { Navigator, findStandingSpotNear } from "./movement.js";
import * as activities from "./activities.js";
import * as combat from "./combat.js";
import * as dialogue from "./dialogue.js";
import * as exploration from "./exploration.js";
import * as crafting from "./crafting.js";
import { chooseActivity } from "./brain.js";
import {
  clamp,
  dist3,
  getBlockIdSafe,
  getHealthInfo,
  isEntityAlive,
  randomInt,
  shortId,
} from "./util.js";

export class Companion {
  constructor(entity, manager) {
    this.manager = manager;
    this.entity = entity;
    this.id = entity.id;
    this.nowTick = system.currentTick;
    this.step = 0;
    this.dirty = { profile: false, memory: false, state: false };

    this.isNewProfile = false;
    this.profile = memoryStore.loadProfile(entity);
    if (!this.profile) {
      this.profile = createProfile();
      this.isNewProfile = true;
      // If the first write fails mid-spawn, the periodic flush retries it.
      if (!memoryStore.saveProfile(entity, this.profile)) this.dirty.profile = true;
    }

    this.memory = memoryStore.loadMemory(entity);
    this.state = memoryStore.loadState(entity, this.profile);
    this.recentLines = this.state.recentLines;

    this.cooldowns = {};
    this.navigator = new Navigator(this);
    this.perception = null;
    this.navStatus = "idle";
    this.activity = null;
    this.threat = null;
    this.pendingThreat = null;
    this.ignoredThreats = new Map();
    this.currentThought = "getting my bearings";
    this.decisionReason = "";
    // Carry a light trace of the last logged activity across reloads so nothing
    // repeats immediately while still leaving the companion free to choose anew.
    this.lastActivityId =
      this.state.lastActivity && typeof this.state.lastActivity.id === "string"
        ? this.state.lastActivity.id
        : null;
    if (this.lastActivityId && ACTIVITY_COOLDOWNS[this.lastActivityId]) {
      this.cooldowns[this.lastActivityId] =
        system.currentTick + Math.min(140, Math.round(ACTIVITY_COOLDOWNS[this.lastActivityId] * 0.3));
    }
    this.rushing = null;

    this.nextDecisionTick = system.currentTick + randomInt(14, 36);
    this.nextLookTick = 0;
    this.lookUntil = 0;
    this.lookTarget = null;
    this.nextLookApplyTick = 0;
    this.lastLookAtLineTick = -1000;

    this.errorCount = 0;
    this.disposed = false;
    this.lastSpoken = null;

    this.lastBroadcastTick = -1000;
    this.exploreMap = null;
    this.bedCache = null;
    this.lastWeather = null;
    this.lastY = null;
    this.lastFallAt = -1000;
    this.lastLavaAt = -1000;
    this.lastExplosionAt = -1000;
    this.playerAnchor = null;
    this.nextEatTick = 0;
    this.nextCookTick = 0;
    this.nextStoreTick = 0;
    this.nextGiftTick = 0;
    this.nextCommentTick = 0;
    this.lastGiftAt = -10000;
    this.lastFoodGiftAt = -10000;
    this.lastInviteAt = -10000;
    this.pendingInvite = null;

    this._initialise();
  }

  _initialise() {
    const entity = this.entity;

    try {
      entity.nameTag = `${COLORS.name}${this.profile.name}${COLORS.reset}`;
    } catch {
      // The name tag is cosmetic; identity is still stored.
    }

    let memoryDirty = false;
    if (!this.memory.home) {
      try {
        memoryStore.setHome(this.memory, entity.dimension.id, entity.location);
        memoryDirty = true;
      } catch {
        // Home will be captured on a later tick if the entity is mid-load.
      }
    }

    if (this.isNewProfile) {
      memoryStore.recordEvent(
        this.memory,
        "spawn",
        "stepped into a brand-new world and spotted another player",
        { weight: 2 }
      );
      memoryDirty = true;
    }

    if (memoryDirty) {
      if (!memoryStore.saveMemory(entity, this.memory)) this.dirty.memory = true;
    }
    this.state.recentLines = this.recentLines;
    if (!memoryStore.saveState(entity, this.state)) this.dirty.state = true;
    if (!this.isNewProfile && !memoryDirty) {
      // Nothing to rewrite for an unchanged returning companion.
      this.dirty.memory = false;
    }

    // Make sure the animation property starts from a known value. If it is not
    // available on some version, the locomotion controller still walks on speed.
    this._setRushing(false, true);

    if (this.isNewProfile) {
      try {
        const inventory = entity.getComponent("minecraft:inventory");
        if (inventory && inventory.container) {
          inventory.container.addItem(new ItemStack("minecraft:torch", 8));
          inventory.container.addItem(new ItemStack("minecraft:wheat_seeds", 6));
          inventory.container.addItem(new ItemStack("minecraft:bread", 2));
        }
      } catch {
        // A companion without supplies simply crafts and forages instead.
      }
    }

    if (this.isNewProfile) {
      try {
        world.sendMessage(
          `${COLORS.name}${this.profile.name}${COLORS.reset} has joined the world as Player 2.`
        );
      } catch {
        // No players to notify yet; the name tag still shows on spawn.
      }
    }
  }

  markDirty(kind) {
    if (kind === "profile" || kind === "memory" || kind === "state") {
      this.dirty[kind] = true;
    }
  }

  flush() {
    if (!this.entity || !this.entity.isValid) return;
    if (this.dirty.profile) {
      if (memoryStore.saveProfile(this.entity, this.profile)) this.dirty.profile = false;
    }
    if (this.dirty.memory) {
      if (memoryStore.saveMemory(this.entity, this.memory)) this.dirty.memory = false;
    }
    if (this.dirty.state) {
      this.state.recentLines = this.recentLines;
      if (memoryStore.saveState(this.entity, this.state)) this.dirty.state = false;
    }
  }

  _noteError(error) {
    this.errorCount++;
    if (this.errorCount <= 3 || this.errorCount % 100 === 0) {
      try {
        console.warn(
          `[Player 2] ${this.profile ? this.profile.name : "companion"} runtime issue (${this.errorCount}): ${
            error && error.message ? error.message : error
          }`
        );
      } catch {
        // Logging is best-effort.
      }
    }
  }

  _setRushing(value, force = false) {
    if (!force && this.rushing === value) return;
    this.rushing = value;
    try {
      this.entity.setProperty("player2:rushing", Boolean(value));
    } catch {
      // The animation controller falls back to speed-based walk transitions.
    }
  }

  _syncRushing() {
    this._setRushing(this.navigator.isRushing());
  }

  // -------------------------------------------------------------------------
  // Main tick
  // -------------------------------------------------------------------------

  tick(now) {
    if (this.disposed) return;
    try {
      if (!this.entity || !this.entity.isValid) {
        this._dropInvalid();
        return;
      }
      this.nowTick = now;
      this.step++;
      const step = this.step;

      // The manager calls tick() every 2 game ticks. Count steps instead of
      // relying on absolute tick parity so callbacks never miss their cadence.
      if (step === 1 || step % 10 === 0) {
        // Every 20 game ticks (and immediately on adoption).
        this.perception = perceive(this);
        this._onPerceptionUpdate(now);
      }

      if (step % 2 === 0) {
        // Every 4 game ticks: movement and decisions / activity logic.
        this._checkFall(now);
        this.navStatus = this.navigator.tick(now);
        this._syncRushing();

        if (this.threat) {
          combat.tickThreatResponse(this, this.perception, now);
        } else if (this._maybeStartThreat(now)) {
          // Threat response has been planned and starts moving on the next nav tick.
        } else {
          this._tickNormal(now);
        }
      }

      if (step % 5 === 0) this._tickLook(now); // every 10 game ticks
      if (step % 10 === 0) {
        this._tickNeeds(); // every 20 game ticks
        this._maintenance(now);
        if (!this.memory.home) {
          // Safety net if the entity was mid-load when it was first adopted.
          try {
            memoryStore.setHome(this.memory, this.entity.dimension.id, this.entity.location);
            this.markDirty("memory");
          } catch {
            // Try again on the next needs tick.
          }
        }
      }
      if (step % 20 === 0) this.flush(); // every 40 game ticks
    } catch (error) {
      this._noteError(error);
    }
  }

  _dropInvalid() {
    this.disposed = true;
    try {
      this.navigator.stop();
    } catch {
      // The entity may already be gone.
    }
    this.manager.drop(this.id, this);
  }

  // -------------------------------------------------------------------------
  // Threat layer
  // -------------------------------------------------------------------------

  _maybeStartThreat(now) {
    const snap = this.perception;
    if (!snap) return false;

    const threats = [];
    for (const entry of snap.threats) {
      if (!entry || entry.dist > 11.0 || !isEntityAlive(entry.entity)) continue;
      const ignoredUntil = this.ignoredThreats.get(entry.entity.id) || 0;
      if (ignoredUntil > now) continue;
      threats.push(entry);
    }
    if (
      this.pendingThreat &&
      now <= this.pendingThreat.until &&
      isEntityAlive(this.pendingThreat.entity)
    ) {
      const attacker = this.pendingThreat.entity;
      // Being hit overrides any short "leave that one alone" cooldown.
      this.ignoredThreats.delete(attacker.id);
      if (!threats.some((entry) => entry.entity.id === attacker.id)) {
        let distance = 4;
        try {
          distance = dist3(attacker.location, this.entity.location);
        } catch {
          distance = 4;
        }
        const attackerId = shortId(attacker.typeId);
        threats.push({
          entity: attacker,
          id: attackerId,
          dist: distance,
          danger: HOSTILE_DANGER[attackerId] ?? 1.5,
        });
      }
    }
    if (threats.length === 0) return false;
    threats.sort((a, b) => a.dist - b.dist);
    if (threats[0].dist > 11.5) return false;

    const target = threats[0].entity;
    if (!target || target.id === this.id || target.typeId === "minecraft:player") {
      return false;
    }

    const mode = combat.chooseThreatResponse(this, target, threats, snap);
    if (this.activity) activities.abortActivity(this);
    this.navigator.stop();
    this.navStatus = "idle";
    this.lookTarget = null;
    this.lookUntil = 0;

    const started = combat.startThreatResponse(this, target, mode, snap, now);
    if (!started) {
      this.nextDecisionTick = now + 10;
      return false;
    }
    this.pendingThreat = null;
    return Boolean(this.threat);
  }

  // -------------------------------------------------------------------------
  // Normal activity flow
  // -------------------------------------------------------------------------

  _tickNormal(now) {
    if (this.activity) {
      activities.tickActivity(this, this.perception, now);
      return;
    }
    if (now < this.nextDecisionTick) return;
    if (!this.perception) {
      this.nextDecisionTick = now + 10;
      return;
    }

    const choice = chooseActivity(this, this.perception, now);
    if (!choice) {
      this.currentThought = "deciding what to do next";
      this.decisionReason = "";
      this.nextDecisionTick = now + randomInt(16, 34);
      return;
    }

    const started = activities.startActivity(this, choice);
    if (started) {
      this.decisionReason = choice.reason || "";
      this.markDirty("state");
      this._maybeInvite(choice, now);
    } else {
      this.nextDecisionTick = now + randomInt(10, 20);
    }
  }

  /**
   * Called by activity handlers once an activity completes, fails, or is wrapped
   * up. Applies needs, memory, stats, cooldowns and persistence in one place.
   */
  finishActivity(id, status, result) {
    const activity = this.activity;
    if (!activity || activity.id !== id) return;

    this.activity = null;
    this.navigator.stop();
    this.navStatus = "idle";
    this.lookTarget = null;
    this.lookUntil = 0;

    const data = result || {};

    if (data.needs && typeof data.needs === "object") {
      for (const key of Object.keys(this.state.needs)) {
        const delta = Number(data.needs[key]);
        if (Number.isFinite(delta)) {
          this.state.needs[key] = clamp(this.state.needs[key] + delta, 0, 100);
        }
      }
    }

    if (data.memory && data.memory.text) {
      memoryStore.recordEvent(
        this.memory,
        data.memory.type || id,
        data.memory.text,
        { weight: data.memory.weight ?? 1 }
      );
      this.markDirty("memory");
    }

    if (data.place && data.place.loc) {
      let dimensionId = data.place.dimId;
      if (!dimensionId) {
        try {
          dimensionId = this.entity.dimension.id;
        } catch {
          dimensionId = this.perception ? this.perception.dimensionId : "minecraft:overworld";
        }
      }
      memoryStore.recordPlace(
        this.memory,
        dimensionId,
        data.place.loc,
        data.place.kind || "explore",
        data.place.label || "somewhere nearby"
      );
      this.markDirty("memory");
    }

    if (data.hazard && data.hazard.loc) {
      const dimensionId =
        data.hazard.dimId ||
        (this.perception ? this.perception.dimensionId : "minecraft:overworld");
      memoryStore.rememberHazard(
        this.memory,
        dimensionId,
        data.hazard.loc,
        data.hazard.label || "something dangerous"
      );
      this.markDirty("memory");
    }

    if (data.stat) {
      memoryStore.bumpStat(this.memory, data.stat, 1);
      this.markDirty("memory");
    }

    if (data.markHangout) {
      this.state.lastHangAt = Date.now();
    }

    const now = system.currentTick;
    const baseCooldown = ACTIVITY_COOLDOWNS[id] ?? 80;
    let cooldownTicks = Number(data.cooldownTicks);
    if (!Number.isFinite(cooldownTicks) || cooldownTicks < 0) {
      cooldownTicks = status === "complete" ? baseCooldown : Math.round(baseCooldown * 0.35);
    }
    if (status !== "complete") {
      cooldownTicks = Math.min(cooldownTicks, Math.round(baseCooldown * 0.35));
    }
    this.cooldowns[id] = now + Math.max(10, Math.round(cooldownTicks));

    this.state.lastActivity = {
      id,
      status: status || "complete",
      at: Date.now(),
    };
    this.lastActivityId = id;
    this.currentThought = data.thought || "deciding what to do next";
    this.decisionReason = "";
    this.nextDecisionTick = now + randomInt(12, 34);

    this.state.lastGreetAt = Number.isFinite(Number(this.state.lastGreetAt))
      ? this.state.lastGreetAt
      : 0;

    this.markDirty("state");
    this.markDirty("memory");
    this.flush();
  }

  // -------------------------------------------------------------------------
  // Damage reactions
  // -------------------------------------------------------------------------

  onHurt(event) {
    try {
      if (!this.entity || !this.entity.isValid) return;
      const attacker = combat.attackerFromDamageSource(event.damageSource);
      if (!attacker || !attacker.isValid) return;
      if (attacker.id === this.id) return;

      const now = system.currentTick;

      if (attacker.typeId === "minecraft:player") {
        // A player hitting Player 2 is not a hostile mob attack. It says something
        // and, if badly hurt, backs away briefly.
        if (this.threat && this.threat.targetId !== attacker.id) return;
        const health = getHealthInfo(this.entity);
        if (!this.threat || this.threat.targetId !== attacker.id) {
          const line = dialogue.hurtLine(this, attacker.name || "Hey");
          dialogue.sendTo(this, line, attacker);
        }
        if (
          health.fraction <= 0.4 &&
          (!this.threat || this.threat.targetId !== attacker.id)
        ) {
          if (this.activity) activities.abortActivity(this);
          this.navigator.stop();
          this.navStatus = "idle";
          this.pendingThreat = null;
          this.lookTarget = null;
          this.lookUntil = 0;
          combat.startThreatResponse(
            this,
            attacker,
            "flee",
            this.perception,
            now,
            { fromPlayer: true }
          );
        }
        return;
      }

      if (attacker.typeId === COMPANION_ID) return;
      if (this.threat) return;
      this.ignoredThreats.delete(attacker.id);
      this.pendingThreat = {
        entity: attacker,
        until: now + 100,
      };
    } catch (error) {
      this._noteError(error);
    }
  }

  // -------------------------------------------------------------------------
  // World reactions and exploration bookkeeping
  // -------------------------------------------------------------------------

  _onPerceptionUpdate(now) {
    const snap = this.perception;
    if (!snap) return;
    if (this.lastWeather === null) {
      this.lastWeather = snap.weather;
    } else if (snap.weather && snap.weather !== this.lastWeather) {
      this._onWeatherChanged(snap, now);
      this.lastWeather = snap.weather;
    }
    try {
      exploration.updateExploreMap(this, snap, now);
    } catch {
      // The map simply refreshes on a later sweep.
    }
    this._trackPlayerAnchor(snap, now);
    if (snap.isInLava) this._onLava(now);
  }

  _onWeatherChanged(snap, now) {
    if (!snap) return;
    const weather = snap.weather;
    if (weather === "Thunder" || weather === "Rain") {
      dialogue.sayBroadcast(this, dialogue.weatherLine(this, weather), { minGap: 20 });
    } else if (weather === "Clear") {
      dialogue.sayBroadcast(this, "Looks like the weather's clearing up.", { minGap: 20 });
    }
    try {
      if (weather === "Thunder") {
        memoryStore.recordEvent(this.memory, "weather", "got caught outside in a thunderstorm", {
          weight: 0.6,
        });
        this.markDirty("memory");
        const bravery = this.profile.traits.bravery ?? 5;
        const home = this.memory.home;
        if (bravery < 6 && home && home.dim === this.entity.dimension.id) {
          this.nextDecisionTick = Math.min(this.nextDecisionTick, now + 10);
        }
      } else if (weather === "Rain") {
        memoryStore.recordEvent(this.memory, "weather", "felt the rain come down", { weight: 0.3 });
        this.markDirty("memory");
      }
    } catch {
      // Memory bookkeeping is best-effort.
    }
  }

  _trackPlayerAnchor(snap, now) {
    const player = snap.nearestPlayer;
    if (!player || snap.nearestDist > 20) {
      this.playerAnchor = null;
      return;
    }
    let pLoc;
    try {
      pLoc = player.location;
    } catch {
      this.playerAnchor = null;
      return;
    }
    const anchor = this.playerAnchor;
    if (
      anchor &&
      anchor.id === player.id &&
      anchor.dim === snap.dimensionId &&
      Math.hypot(pLoc.x - anchor.x, pLoc.z - anchor.z) <= 4
    ) {
      if (now - anchor.since >= 400 && now - anchor.markedAt > 600) {
        anchor.markedAt = now;
        const places = this.memory.places || [];
        const known = places.some(
          (place) =>
            place.kind === "player_base" &&
            place.dim === snap.dimensionId &&
            Math.hypot(place.x - pLoc.x, place.z - pLoc.z) <= 6
        );
        if (!known) {
          memoryStore.recordPlace(this.memory, snap.dimensionId, pLoc, "player_base", "your base");
          this.markDirty("memory");
        }
      }
      return;
    }
    this.playerAnchor = {
      id: player.id,
      dim: snap.dimensionId,
      x: pLoc.x,
      y: pLoc.y,
      z: pLoc.z,
      since: now,
      markedAt: 0,
    };
  }

  _checkFall(now) {
    try {
      const loc = this.entity.location;
      const y = Number(loc.y);
      if (!Number.isFinite(y)) return;
      if (this.lastY !== null && this.lastY - y > 3.6 && now - this.lastFallAt > 80) {
        const snap = this.perception;
        if (!(snap && (snap.isInWater || snap.isInLava))) {
          this.lastFallAt = now;
          dialogue.sayBroadcast(this, dialogue.fallLine(this), { minGap: 10 });
          memoryStore.recordEvent(this.memory, "fall", "took a tumble down a drop", { weight: 0.5 });
          memoryStore.rememberHazard(this.memory, this.entity.dimension.id, loc, "a steep drop");
          this.markDirty("memory");
        }
      }
      this.lastY = y;
    } catch {
      // Position can be unavailable for a tick during a rescue teleport.
    }
  }

  _onLava(now) {
    if (now - this.lastLavaAt < 90) return;
    this.lastLavaAt = now;
    let loc;
    let dim;
    try {
      loc = this.entity.location;
      dim = this.entity.dimension;
    } catch {
      return;
    }
    memoryStore.rememberHazard(this.memory, dim.id, loc, "lava");
    this.markDirty("memory");
    dialogue.sayBroadcast(this, dialogue.lavaLine(this), { minGap: 0 });
    if (this.threat) return;
    try {
      const spot = findStandingSpotNear(dim, loc, 5);
      if (spot) {
        if (this.activity) activities.abortActivity(this);
        this.navigator.stop();
        this.navStatus = "idle";
        this.navigator.navigateTo(spot, {
          arriveRadius: 1.2,
          mode: "run",
          dimId: dim.id,
        });
        this.nextDecisionTick = now + 90;
        this.currentThought = "getting away from the lava";
      }
    } catch {
      // The next perception tick will try again.
    }
  }

  // -------------------------------------------------------------------------
  // Extended threat reactions (helping the player, big events)
  // -------------------------------------------------------------------------

  onPlayerHurt(event) {
    try {
      if (!this.entity || !this.entity.isValid) return;
      const player = event && event.hurtEntity;
      if (!player || player.typeId !== "minecraft:player") return;
      const attacker = combat.attackerFromDamageSource(event.damageSource);
      if (!attacker || !attacker.isValid) return;
      if (attacker.typeId === "minecraft:player" || attacker.typeId === COMPANION_ID) return;
      if (HOSTILE_DANGER[shortId(attacker.typeId)] === undefined) return;
      if (this.threat) return;
      const traits = this.profile.traits;
      const brave = (traits.bravery ?? 5) >= 6;
      const competitive = (traits.competitiveness ?? 5) >= 7;
      if (!brave && !competitive) return;
      let distance = 99;
      try {
        if (attacker.dimension.id !== this.entity.dimension.id) return;
        distance = dist3(attacker.location, this.entity.location);
      } catch {
        return;
      }
      if (distance > 20) return;
      const health = getHealthInfo(this.entity);
      if (health.fraction < 0.45) return;
      const snap = this.perception;
      const mode = combat.chooseThreatResponse(
        this,
        attacker,
        snap ? snap.threats : [],
        snap
      );
      if (mode !== "defend") return;
      if (this.activity) activities.abortActivity(this);
      this.navigator.stop();
      this.navStatus = "idle";
      this.lookTarget = null;
      this.lookUntil = 0;
      combat.startThreatResponse(this, attacker, "defend", snap, system.currentTick, {
        helpingPlayer: true,
        playerName: player.name || "friend",
      });
      this.nextDecisionTick = system.currentTick + 30;
      this.markDirty("state");
    } catch (error) {
      this._noteError(error);
    }
  }

  onPlayerDied(deadPlayer) {
    try {
      if (!this.entity || !this.entity.isValid || !deadPlayer) return;
      let loc;
      let dimId;
      try {
        loc = deadPlayer.location;
        dimId = deadPlayer.dimension.id;
      } catch {
        return;
      }
      if (dimId !== this.entity.dimension.id) return;
      if (dist3(loc, this.entity.location) > 24) return;
      const now = system.currentTick;
      if (!this.threat) {
        if (this.activity) activities.abortActivity(this);
        this.navigator.stop();
        this.navStatus = "idle";
        this.lookTarget = {
          kind: "block",
          point: { x: loc.x, y: loc.y + 1, z: loc.z },
          priority: 10,
          reason: "sad",
        };
        this.lookUntil = now + 140;
        this.nextLookApplyTick = now + 16;
      }
      try {
        this.entity.lookAt({ x: loc.x, y: loc.y + 1, z: loc.z });
      } catch {
        // Looking is cosmetic.
      }
      dialogue.sayBroadcast(
        this,
        dialogue.playerDeathLine(this, deadPlayer.name || "friend"),
        { minGap: 0 }
      );
      memoryStore.recordEvent(
        this.memory,
        "loss",
        `saw ${deadPlayer.name || "a player"} fall nearby`,
        { weight: 1.6 }
      );
      this.markDirty("memory");
      this.nextDecisionTick = now + 90;
    } catch (error) {
      this._noteError(error);
    }
  }

  onExplosion(location, dimensionId) {
    try {
      if (!this.entity || !this.entity.isValid || !location) return;
      const now = system.currentTick;
      if (now - this.lastExplosionAt < 50) return;
      let loc;
      let dim;
      try {
        dim = this.entity.dimension;
        if (dimensionId && dim.id !== dimensionId) return;
        loc = this.entity.location;
      } catch {
        return;
      }
      const distance = dist3(loc, location);
      if (distance > 18) return;
      this.lastExplosionAt = now;
      memoryStore.rememberHazard(this.memory, dim.id, location, "an explosion");
      memoryStore.recordEvent(this.memory, "blast", "was close to an explosion", {
        weight: 1.2,
      });
      this.markDirty("memory");
      dialogue.sayBroadcast(this, dialogue.explosionLine(this), { minGap: 0 });
      if (this.threat) return;
      if (this.activity) activities.abortActivity(this);
      this.navigator.stop();
      this.navStatus = "idle";
      this.lookTarget = {
        kind: "block",
        point: { x: location.x, y: location.y + 0.5, z: location.z },
        priority: 11,
        reason: "startled",
      };
      this.lookUntil = now + 70;
      this.nextLookApplyTick = now + 12;
      this.state.needs.energy = clamp(this.state.needs.energy - 1.5, 0, 100);
      if (distance < 7) {
        const awayX = loc.x - location.x;
        const awayZ = loc.z - location.z;
        const length = Math.sqrt(awayX * awayX + awayZ * awayZ) || 1;
        const wanted = {
          x: loc.x + (awayX / length) * 4,
          y: loc.y,
          z: loc.z + (awayZ / length) * 4,
        };
        const spot = findStandingSpotNear(dim, wanted, 2);
        if (spot) {
          this.navigator.navigateTo(spot, {
            arriveRadius: 1.2,
            mode: "run",
            dimId: dim.id,
          });
        }
      }
      this.nextDecisionTick = now + 70;
      this.currentThought = "startled by an explosion";
      this.markDirty("state");
    } catch (error) {
      this._noteError(error);
    }
  }

  // -------------------------------------------------------------------------
  // Looking around
  // -------------------------------------------------------------------------

  _tickLook(now) {
    if (this.threat) {
      this.lookTarget = null;
      return;
    }
    if (this.navigator.active) return;
    if (this.activity) {
      if (this.activity.id !== "rest") return;
    }
    if (!this.perception) return;

    if (now < this.lookUntil) {
      if (this.lookTarget && now >= this.nextLookApplyTick) {
        const point = this._lookPoint(this.lookTarget);
        if (point) {
          try {
            this.entity.lookAt(point);
          } catch {
            // Cosmetic.
          }
        }
        this.nextLookApplyTick = now + 20;
      }
      return;
    }

    if (now < this.nextLookTick) return;

    const target = this._pickLookTarget();
    if (target) {
      this.lookTarget = target;
      this.lookUntil = now + randomInt(30, 65);
      this.nextLookApplyTick = now + 20;
      this.nextLookTick = now + randomInt(22, 55);
      const point = this._lookPoint(target);
      if (point) {
        try {
          this.entity.lookAt(point);
        } catch {
          // Cosmetic.
        }
      }
      if (
        target.kind === "player" &&
        target.reason === "looking" &&
        now - this.lastLookAtLineTick > 420 &&
        Math.random() < 0.3
      ) {
        this.lastLookAtLineTick = now;
        dialogue.sayBroadcast(this, dialogue.reactionToPlayerLooking(this));
      }
    } else {
      this.lookTarget = null;
      this.lookUntil = now + randomInt(18, 36);
      this.nextLookTick = now + randomInt(34, 70);
    }
  }

  _pickLookTarget() {
    const snap = this.perception;
    if (!snap) return null;
    const candidates = [];
    if (snap.playerLookingAtMe && isEntityAlive(snap.playerLookingAtMe)) {
      candidates.push({
        kind: "player",
        entity: snap.playerLookingAtMe,
        priority: 10,
        reason: "looking",
      });
    }
    for (const entry of snap.lookEntities.slice(0, 3)) {
      if (Math.random() < 0.55 && isEntityAlive(entry.entity)) {
        candidates.push({
          kind: "entity",
          entity: entry.entity,
          priority: 5,
          reason: "nearby",
        });
      }
    }
    if (
      snap.nearestPlayer &&
      snap.nearestPlayer !== snap.playerLookingAtMe &&
      snap.nearestDist <= 8 &&
      Math.random() < 0.35
    ) {
      candidates.push({
        kind: "player",
        entity: snap.nearestPlayer,
        priority: 4,
        reason: "nearby",
      });
    }
    for (const poi of snap.pois.slice(0, 2)) {
      if (Math.random() < 0.35) {
        candidates.push({
          kind: "block",
          point: poi.center,
          priority: 2,
          reason: "interesting",
        });
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.priority - a.priority);
    return candidates[0];
  }

  _lookPoint(target) {
    if (!target) return null;
    if (target.point && Number.isFinite(target.point.x)) return target.point;
    if (target.entity && target.entity.isValid) {
      try {
        return target.entity.getHeadLocation();
      } catch {
        return null;
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Slowly changing needs
  // -------------------------------------------------------------------------

  _tickNeeds() {
    const needs = this.state.needs;
    const activeId = this.activity ? this.activity.id : null;
    const resting = Boolean(
      this.activity && this.activity.id === "rest" && this.activity.phase === "resting"
    );

    let energyDelta;
    if (resting) energyDelta = 1.8;
    else if (this.threat) energyDelta = -0.34;
    else if (activeId) energyDelta = -0.1;
    else energyDelta = -0.035;

    needs.energy = clamp(needs.energy + energyDelta, 0, 100);

    let socialDelta = 0.24;
    if (this.perception && this.perception.nearestDist <= 6) socialDelta += 0.04;
    needs.social = clamp(needs.social + socialDelta, 0, 100);

    const curiosityDelta =
      activeId === "rest" || activeId === "hang_around_player" || !activeId ? 0.32 : 0.22;
    needs.curiosity = clamp(needs.curiosity + curiosityDelta, 0, 100);

    this.markDirty("state");
  }

  // -------------------------------------------------------------------------
  // Upkeep: goals, eating, cooking, storage, gifts, comments and invitations
  // -------------------------------------------------------------------------

  _maintenance(now) {
    this._maintainGoal();
    this._expireInvite(now);
    if (this.threat) return;
    this._maintainEating(now);
    this._maintainCooking(now);
    this._maintainStorage(now);
    this._maintainGifts(now);
    this._maintainComments(now);
  }

  _maintainGoal() {
    try {
      if (!this.memory.goal) {
        const goal = memoryStore.ensureGoal(this.memory, this.profile.traits);
        if (goal) {
          this.markDirty("memory");
          if (Math.random() < 0.35) {
            dialogue.sayBroadcast(this, dialogue.goalLine(this, goal.text), { minGap: 180 });
          }
        }
        return;
      }
      if (memoryStore.syncGoal(this.memory) !== "completed") return;
      const goal = this.memory.goal;
      dialogue.sayBroadcast(this, dialogue.goalDoneLine(this, goal.text), { minGap: 20 });
      memoryStore.recordEvent(this.memory, "goal", `managed to ${goal.text}`, { weight: 1.6 });
      memoryStore.adjustBond(this.memory, 3);
      memoryStore.clearGoal(this.memory);
      this.markDirty("memory");
    } catch {
      // Goals are optional flavour; never let one break the tick.
    }
  }

  _expireInvite(now) {
    if (this.pendingInvite && now > this.pendingInvite.until) {
      this.pendingInvite = null;
    }
  }

  _maybeInvite(choice, now) {
    if (!choice || !["viewpoint", "campfire", "landmark", "cave"].includes(choice.id)) return;
    if (this.pendingInvite && this.pendingInvite.until > now) return;
    if (now - this.lastInviteAt < 500) return;
    const snap = this.perception;
    const player = snap && snap.nearestPlayer;
    if (!player || snap.nearestDist > 10) return;
    if (Math.random() > 0.55) return;
    const kind =
      choice.id === "viewpoint" && /sunset/i.test(String(choice.label || "")) ? "sunset" : choice.id;
    this.lastInviteAt = now;
    this.pendingInvite = { kind, until: now + 160, playerId: player.id };
    dialogue.sendTo(this, dialogue.inviteLine(this, kind), player);
  }

  _maintainEating(now) {
    if (now < this.nextEatTick) return;
    if (this.state.needs.energy >= 60) {
      this.nextEatTick = now + 40;
      return;
    }
    this.nextEatTick = now + randomInt(120, 220);
    const eaten = crafting.eatBestFood(this);
    if (!eaten) return;
    this.state.needs.energy = clamp(this.state.needs.energy + eaten.energy, 0, 100);
    this.markDirty("state");
    this.markDirty("memory");
    if (Math.random() < 0.6) {
      dialogue.sayBroadcast(this, dialogue.eatLine(this, eaten.label), { minGap: 140 });
    }
  }

  _nearCampfire() {
    try {
      const loc = this.entity.location;
      const dim = this.entity.dimension;
      const bx = Math.floor(loc.x);
      const by = Math.floor(loc.y);
      const bz = Math.floor(loc.z);
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          for (let dy = -1; dy <= 1; dy++) {
            const id = getBlockIdSafe(dim, bx + dx, by + dy, bz + dz);
            if (id === "campfire" || id === "soul_campfire") return true;
          }
        }
      }
    } catch {
      return false;
    }
    return false;
  }

  _maintainCooking(now) {
    if (now < this.nextCookTick) return;
    this.nextCookTick = now + randomInt(140, 200);
    if (!this._nearCampfire()) return;
    const cooked = crafting.cookRawFood(this);
    if (cooked <= 0) return;
    this.markDirty("memory");
    dialogue.sayBroadcast(this, dialogue.cookLine(this), { minGap: 100 });
  }

  _maintainStorage(now) {
    if (now < this.nextStoreTick) return;
    this.nextStoreTick = now + randomInt(320, 480);
    if (crafting.depositSurplus(this) > 0) this.markDirty("memory");
  }

  _maintainGifts(now) {
    const snap = this.perception;
    const player = snap && snap.nearestPlayer;
    if (!player || snap.nearestDist > 6) return;

    if (now - this.lastFoodGiftAt > 800) {
      let hurt = false;
      try {
        hurt = getHealthInfo(player).fraction <= 0.6;
      } catch {
        hurt = false;
      }
      if (hurt) {
        const food = crafting.bestFood(this);
        if (food && crafting.takeItem(this, `minecraft:${food.id}`, 1) > 0) {
          if (this._giveToPlayer(player, `minecraft:${food.id}`)) {
            const label = food.id.replace(/_/g, " ");
            const playerName = dialogue.playerDisplayName(this, player);
            dialogue.sayBroadcast(this, dialogue.giftFoodLine(this, label, playerName), {
              minGap: 0,
            });
            memoryStore.recordEvent(
              this.memory,
              "gift",
              `gave ${playerName} some ${label} when they needed it`,
              { weight: 1.3 }
            );
            memoryStore.bumpStat(this.memory, "giftsGiven");
            memoryStore.adjustBond(this.memory, 3);
            this.markDirty("memory");
            this.lastFoodGiftAt = now;
            this.lastGiftAt = now;
            return;
          }
          crafting.giveItem(this, `minecraft:${food.id}`, 1);
        }
        this.lastFoodGiftAt = now;
      }
    }

    if (now < this.nextGiftTick) return;
    this.nextGiftTick = now + randomInt(480, 860);
    if (now - this.lastGiftAt < 900) return;
    const bond = Number(this.memory.bond) || 0;
    const gift = this._pickGift(bond);
    if (!gift) return;
    if (crafting.takeItem(this, gift.typeId, 1) <= 0) return;
    if (!this._giveToPlayer(player, gift.typeId)) {
      crafting.giveItem(this, gift.typeId, 1);
      return;
    }
    const playerName = dialogue.playerDisplayName(this, player);
    dialogue.sayBroadcast(this, dialogue.giftLine(this, gift.label, playerName), { minGap: 0 });
    memoryStore.recordEvent(this.memory, "gift", `gave ${playerName} a ${gift.label} just because`, {
      weight: 1.1,
    });
    memoryStore.bumpStat(this.memory, "giftsGiven");
    memoryStore.adjustBond(this.memory, 3);
    this.markDirty("memory");
    this.lastGiftAt = now;
  }

  _pickGift(bond) {
    let container = null;
    try {
      const inventory = this.entity.getComponent("minecraft:inventory");
      container = inventory && inventory.container ? inventory.container : null;
    } catch {
      container = null;
    }
    if (!container) return null;
    const likes = (this.memory.learned && this.memory.learned.likes) || [];
    const essential = ["coal", "stick", "wheat_seeds", "bone_meal"];
    const toolRe = /(pickaxe|sword|axe|shovel|hoe|bow|crossbow|shield|flint_and_steel)$/;
    let best = null;
    let bestScore = 0;
    try {
      for (let slot = 0; slot < container.size; slot++) {
        const item = container.getItem(slot);
        if (!item) continue;
        const id = shortId(item.typeId);
        if (essential.includes(id) || toolRe.test(id)) continue;
        const amount = item.amount || 1;
        if (id === "torch" && amount < 4) continue;
        const isFood = crafting.isFoodType(item.typeId);
        if (isFood && amount < 2 && bond < 25) continue;
        const label = crafting.itemLabel(item.typeId);
        let score = 1 + Math.min(amount, 8) * 0.1 + (isFood ? 0.4 : 0);
        for (const like of likes) {
          const wanted = String(like || "").toLowerCase().trim();
          if (wanted.length < 3) continue;
          if (wanted === label || label.includes(wanted) || wanted.includes(label)) {
            score += 5;
            break;
          }
        }
        if (score > bestScore) {
          bestScore = score;
          best = { typeId: item.typeId, label };
        }
      }
    } catch {
      return null;
    }
    if (!best) return null;
    if (bond < 8 && bestScore < 5) return null;
    return best;
  }

  _giveToPlayer(player, typeId, amount = 1) {
    try {
      const inventory = player.getComponent("minecraft:inventory");
      if (inventory && inventory.container) {
        const rest = inventory.container.addItem(new ItemStack(typeId, amount));
        if (!rest) return true;
      }
    } catch {
      // Fall through to spawning the item at their feet.
    }
    try {
      player.dimension.spawnItem(new ItemStack(typeId, amount), player.location);
      return true;
    } catch {
      return false;
    }
  }

  _maintainComments(now) {
    if (now < this.nextCommentTick) return;
    this.nextCommentTick = now + randomInt(300, 540);
    if (Math.random() > 0.45) return;
    if (this.activity) return;
    const snap = this.perception;
    const player = snap && snap.nearestPlayer;
    if (!player || snap.nearestDist > 7) return;
    let item = null;
    try {
      const equippable = player.getComponent("minecraft:equippable");
      if (equippable && typeof equippable.getEquipment === "function") {
        item = equippable.getEquipment("Mainhand");
      }
    } catch {
      item = null;
    }
    if (!item) return;
    const id = shortId(item.typeId);
    let kind = "other";
    if (/(pickaxe|axe|shovel|hoe)$/.test(id)) kind = "tool";
    else if (/(sword|bow|crossbow|trident|mace)$/.test(id)) kind = "weapon";
    else if (id === "torch") kind = "torch";
    else if (crafting.isFoodType(item.typeId)) kind = "food";
    else if (/(planks|log|cobblestone|stone|dirt|bricks|glass|sand)$/.test(id)) kind = "block";
    const line = dialogue.commentOnPlayerActivity(
      this,
      dialogue.playerDisplayName(this, player),
      kind
    );
    if (line) dialogue.sayBroadcast(this, line, { minGap: 100 });
  }
}
