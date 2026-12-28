// The companion journal: a phone-friendly set of forms opened from the
// interaction menu. It shows identity, trait bars, mood, current activity,
// goal, bond, learned likes/dislikes and grouped memories, and lets the player
// rename, adjust traits or reset the companion with confirmation.

import { system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { COLORS, TRAIT_NAMES } from "./config.js";
import * as memoryStore from "./memory.js";
import { createProfile, sanitizeTraits } from "./personality.js";
import { clamp } from "./util.js";

const TRAIT_LABELS = {
  curiosity: "Curiosity",
  playfulness: "Playfulness",
  bravery: "Bravery",
  laziness: "Laziness",
  competitiveness: "Competitiveness",
  creativity: "Creativity",
  sociability: "Sociability",
  mischievousness: "Mischievousness",
};

function traitBar(value) {
  const filled = Math.round(clamp(Number(value) || 1, 1, 10));
  return `§b${"#".repeat(filled)}§8${"-".repeat(10 - filled)}§r`;
}

function traitLines(companion) {
  const traits = companion.profile.traits;
  return TRAIT_NAMES.map(
    (name) =>
      `${TRAIT_LABELS[name] || name}: ${traitBar(traits[name])} §7${traits[name]}/10§r`
  ).join("\n");
}

function moodText(companion) {
  const snap = companion.perception;
  const fraction = snap && snap.health ? snap.health.fraction : 1;
  const needs = companion.state.needs;
  if (companion.threat) return "on edge — in danger";
  if (fraction <= 0.35) return "hurt";
  if (needs.energy < 28) return "tired";
  if (needs.social < 25) return "lonely";
  if (needs.curiosity < 25) return "restless";
  if (needs.energy > 65 && needs.social > 50) return "great";
  return "okay";
}

function activityText(companion) {
  if (companion.threat) return `dealing with ${companion.threat.label}`;
  if (companion.activity) {
    const label = companion.activity.label || companion.activity.id;
    return companion.decisionReason ? `${label} — ${companion.decisionReason}` : label;
  }
  return companion.currentThought || "deciding what to do next";
}

function goalText(companion) {
  const goal = memoryStore.updateGoalProgress(companion.memory);
  if (!goal) return "no particular goal right now";
  return `${goal.text} (${goal.progress}/${goal.target})`;
}

function summaryBody(companion) {
  const learned = memoryStore.ensureLearned(companion.memory);
  const likes = learned.likes.slice(0, 4).join(", ") || "none noted yet";
  const dislikes = learned.dislikes.slice(0, 3).join(", ") || "none noted yet";
  const bond = Math.round(Number(companion.memory.bond) || 0);
  return [
    `§b${companion.profile.name}§r`,
    traitLines(companion),
    "",
    `§7Mood:§r ${moodText(companion)}`,
    `§7Doing:§r ${activityText(companion)}`,
    `§7Goal:§r ${goalText(companion)}`,
    `§7Bond:§r ${bond}/100 (${memoryStore.bondLabel(bond)})`,
    `§7Likes:§r ${likes}`,
    `§7Dislikes:§r ${dislikes}`,
  ].join("\n");
}

function memoriesBody(companion) {
  const memory = companion.memory;
  const group = (types) =>
    (memory.events || [])
      .filter((event) => types.includes(event.type))
      .slice(0, 3)
      .map((event) => `• ${event.text}`);
  const places = (memory.places || [])
    .filter((place) =>
      ["build", "farm", "fishing_spot", "landmark", "cave", "viewpoint", "campfire", "explore", "player_base"].includes(
        place.kind
      )
    )
    .slice(0, 4)
    .map((place) => `• ${place.label}${(place.count || 1) > 1 ? ` (x${place.count})` : ""}`);
  const sections = [
    ["Places", places],
    ["Adventures", group(["explore", "cave", "landmark", "viewpoint", "campfire", "hang", "rest", "sleep", "home", "base", "fall", "flee", "fight", "weather", "blast", "loss", "spawn", "gather"])],
    ["Gifts and help", group(["gift", "help"])],
    ["Creations", group(["build", "farm", "craft"])],
    ["Games", group(["game", "race", "hide", "expedition"])],
  ];
  const parts = sections
    .filter(([, items]) => items.length > 0)
    .map(([title, items]) => `§b${title}§r\n${items.join("\n")}`);
  return (parts.join("\n\n") || "Nothing remembered yet. Give it time.").slice(0, 1900);
}

function companionAlive(player, companion) {
  let ok = false;
  try {
    ok = Boolean(companion && companion.entity && companion.entity.isValid);
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      player.sendMessage(
        `${COLORS.muted}${companion && companion.profile ? companion.profile.name : "That companion"} isn't here anymore.${COLORS.reset}`
      );
    } catch {
      // Player may have left.
    }
  }
  return ok;
}

function reopen(player, companion, options) {
  system.run(() => {
    try {
      if (!player || !player.isValid) return;
      if (typeof options.reopen === "function") {
        options.reopen();
        return;
      }
      openJournal(player, companion, options);
    } catch {
      // If the journal cannot be reopened, the player can interact again.
    }
  });
}

function openMemories(player, companion, options) {
  if (!companionAlive(player, companion)) return;
  const form = new ActionFormData()
    .title(`Memories — ${companion.profile.name}`)
    .body(memoriesBody(companion))
    .button("Back")
    .button("Close");
  form
    .show(player)
    .then((response) => {
      if (!response || response.canceled || response.selection === undefined) return;
      if (response.selection === 0) reopen(player, companion, options);
    })
    .catch(() => {});
}

function openRename(player, companion, options) {
  if (!companionAlive(player, companion)) return;
  const form = new ModalFormData()
    .title("Rename companion")
    .textField("Name (1-24 letters, numbers, _ - ')", "Name", companion.profile.name);
  form
    .show(player)
    .then((response) => {
      if (!response || response.canceled) return;
      if (!companionAlive(player, companion)) return;
      const raw = Array.isArray(response.formValues) && typeof response.formValues[0] === "string"
        ? response.formValues[0]
        : "";
      const name = raw.replace(/[^a-zA-Z0-9 _'-]/g, "").replace(/\s+/g, " ").trim().slice(0, 24);
      if (!name) {
        try {
          player.sendMessage(`${COLORS.warn}That name won't work — use 1-24 letters or numbers.${COLORS.reset}`);
        } catch {
          // Ignore.
        }
      } else {
        companion.profile.name = name;
        memoryStore.saveProfile(companion.entity, companion.profile);
        try {
          companion.entity.nameTag = `${COLORS.name}${name}${COLORS.reset}`;
        } catch {
          // Cosmetic.
        }
        try {
          player.sendMessage(`${COLORS.good}Renamed to ${name}.${COLORS.reset}`);
        } catch {
          // Ignore.
        }
      }
      reopen(player, companion, options);
    })
    .catch(() => {});
}

function openTraits(player, companion, options) {
  if (!companionAlive(player, companion)) return;
  const labels = TRAIT_NAMES.map((name) => TRAIT_LABELS[name] || name);
  const form = new ModalFormData()
    .title("Adjust a trait")
    .dropdown("Trait", labels, 0)
    .slider("Value", 1, 10, 1, clamp(Number(companion.profile.traits[TRAIT_NAMES[0]]) || 5, 1, 10));
  form
    .show(player)
    .then((response) => {
      if (!response || response.canceled) return;
      if (!companionAlive(player, companion)) return;
      const values = Array.isArray(response.formValues) ? response.formValues : [];
      const traitIndex = clamp(Math.floor(Number(values[0]) || 0), 0, TRAIT_NAMES.length - 1);
      const traitName = TRAIT_NAMES[traitIndex];
      const value = clamp(Math.round(Number(values[1]) || 5), 1, 10);
      companion.profile.traits = sanitizeTraits({ ...companion.profile.traits, [traitName]: value });
      memoryStore.saveProfile(companion.entity, companion.profile);
      try {
        player.sendMessage(
          `${COLORS.good}${TRAIT_LABELS[traitName] || traitName} set to ${value}.${COLORS.reset}`
        );
      } catch {
        // Ignore.
      }
      reopen(player, companion, options);
    })
    .catch(() => {});
}

function openReset(player, companion, options) {
  if (!companionAlive(player, companion)) return;
  const form = new ActionFormData()
    .title(`Reset ${companion.profile.name}?`)
    .body("This gives the companion a new name and new traits and clears their memories, places and things you told them. It cannot be undone.")
    .button("Yes, reset everything")
    .button("Cancel");
  form
    .show(player)
    .then((response) => {
      if (!response || response.canceled || response.selection === undefined) return;
      if (!companionAlive(player, companion)) return;
      if (response.selection === 0) {
        const profile = createProfile();
        const memory = memoryStore.createMemory();
        try {
          const entity = companion.entity;
          memoryStore.setHome(memory, entity.dimension.id, entity.location);
          memoryStore.recordEvent(memory, "spawn", "started over fresh in a new world", { weight: 2 });
        } catch {
          // Home will be captured on the next tick.
        }
        const state = memoryStore.createState(profile);
        companion.profile = profile;
        companion.memory = memory;
        companion.state = state;
        companion.recentLines = state.recentLines;
        companion.activity = null;
        companion.threat = null;
        companion.pendingThreat = null;
        companion.lastActivityId = null;
        companion.cooldowns = {};
        companion.exploreMap = null;
        companion.bedCache = null;
        companion.playerAnchor = null;
        try {
          companion.navigator.stop();
          companion.navStatus = "idle";
          companion.entity.nameTag = `${COLORS.name}${profile.name}${COLORS.reset}`;
        } catch {
          // Cosmetic.
        }
        memoryStore.saveProfile(companion.entity, profile);
        memoryStore.saveMemory(companion.entity, memory);
        memoryStore.saveState(companion.entity, state);
        companion.dirty = { profile: false, memory: false, state: false };
        try {
          player.sendMessage(
            `${COLORS.name}${profile.name}${COLORS.reset} starts fresh as Player 2.`
          );
        } catch {
          // Ignore.
        }
      }
      reopen(player, companion, options);
    })
    .catch(() => {});
}

export function openJournal(player, companion, options = {}) {
  if (!player || !player.isValid || !companion) return;
  if (!companionAlive(player, companion)) return;
  const back = () => {
    if (typeof options.reopen === "function") {
      try {
        options.reopen();
      } catch {
        // Ignore.
      }
    }
  };
  const form = new ActionFormData()
    .title(`Journal — ${companion.profile.name}`)
    .body(summaryBody(companion))
    .button("Memories")
    .button("Rename")
    .button("Adjust traits")
    .button("Reset companion")
    .button("Close");
  form
    .show(player)
    .then((response) => {
      if (!response || response.canceled || response.selection === undefined) return;
      const selection = response.selection;
      if (selection === 0) openMemories(player, companion, options);
      else if (selection === 1) openRename(player, companion, options);
      else if (selection === 2) openTraits(player, companion, options);
      else if (selection === 3) openReset(player, companion, options);
      else back();
    })
    .catch(() => {});
}
