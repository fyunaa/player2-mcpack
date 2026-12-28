// Interaction dialogue: right-click / Interact on Player 2 opens a compact menu
// with quick questions plus "Say something..." which opens a free-text chat box.
// Free typed messages go through the conversation engine, so players can talk
// to a companion about anything; the answers are spoken in chat and the menu
// reopens so the conversation can keep going.

import { system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { COLORS, COMPANION_ID, TIMING } from "./config.js";
import * as conversation from "./conversation.js";
import * as dialogue from "./dialogue.js";
import * as journal from "./journal.js";
import { clamp, dist3, entityHead } from "./util.js";

const busyPlayers = new Map();
const lastOpenByPair = new Map();

function playerCanChat(player, companion, maxDistance) {
  if (!player || !player.isValid) return { ok: false, reason: "gone" };
  const entity = companion.entity;
  if (!entity || !entity.isValid) return { ok: false, reason: "gone" };
  try {
    if (player.dimension.id !== entity.dimension.id) {
      return { ok: false, reason: "away" };
    }
    if (dist3(player.location, entity.location) > maxDistance) {
      return { ok: false, reason: "away" };
    }
  } catch {
    return { ok: false, reason: "gone" };
  }
  return { ok: true };
}

function clearBusySoon(playerId) {
  busyPlayers.set(playerId, system.currentTick + 4);
}

function facePlayer(companion, player) {
  try {
    companion.entity.lookAt(entityHead(player));
  } catch {
    // Facing the player is cosmetic.
  }
  companion.lookTarget = {
    kind: "player",
    entity: player,
    priority: 12,
    reason: "talking",
  };
  companion.lookUntil = system.currentTick + 70;
  companion.nextLookApplyTick = system.currentTick + 20;
}

function sendReply(player, companion, line) {
  if (!line) return;
  facePlayer(companion, player);
  dialogue.sendTo(companion, line, player);
}

function handleQuickResponse(player, companion, selection) {
  try {
    if (selection === 1) {
      return dialogue.activityAnswer(companion, companion.perception);
    }
    if (selection === 2) {
      return dialogue.moodAnswer(companion, companion.perception);
    }
    if (selection === 3) {
      return dialogue.smallTalkAnswer(companion, companion.perception, player);
    }
    if (selection === 4) {
      conversation.resetConversation(companion, player);
      return dialogue.goodbyeLine(companion, {
        name: dialogue.playerDisplayName(companion, player),
      });
    }
  } catch {
    // A broken pool should never take down the interaction.
  }
  return "";
}

function reopenMenu(player, companion) {
  system.run(() => {
    try {
      if (!player || !player.isValid) return;
      if (!companion || !companion.entity || !companion.entity.isValid) return;
      busyPlayers.delete(player.id);
      openDialogue(player, companion, null, { force: true });
    } catch {
      // If the menu cannot be reopened immediately, the player can interact again.
    }
  });
}

function openChatBox(player, companion) {
  if (!player || !player.isValid || !companion) return;
  const state = playerCanChat(player, companion, 24);
  if (!state.ok) return;
  const name = companion.profile.name;
  busyPlayers.set(player.id, system.currentTick + 20);

  const form = new ModalFormData()
    .title(`Talk to ${name}`)
    .textField("Your message", "Type anything…", "");

  try {
    form
      .show(player)
      .then((response) => {
        try {
          clearBusySoon(player.id);
          if (!response || response.canceled) return;
          const raw = Array.isArray(response.formValues) ? response.formValues[0] : "";
          const text = typeof raw === "string" ? raw.trim() : "";
          if (!text) {
            reopenMenu(player, companion);
            return;
          }
          const reply = conversation.respond(companion, player, text, companion.perception);
          if (reply) {
            sendReply(player, companion, reply);
            try {
              companion.state.needs.social = clamp(companion.state.needs.social - 2.5, 0, 100);
              companion.markDirty("state");
            } catch {
              // Social bookkeeping is optional.
            }
          }
          reopenMenu(player, companion);
        } catch {
          clearBusySoon(player.id);
        }
      })
      .catch(() => {
        clearBusySoon(player.id);
      });
  } catch {
    clearBusySoon(player.id);
  }
}

function handleResponse(player, companion, response) {
  try {
    clearBusySoon(player.id);
    if (!response || response.canceled || response.selection === undefined) return;

    const state = playerCanChat(player, companion, 24);
    if (!state.ok) {
      try {
        if (state.reason === "away") {
          player.sendMessage(
            `${COLORS.muted}${companion.profile.name} is a little too far away to hear you now.${COLORS.reset}`
          );
        }
      } catch {
        // Player may have disconnected.
      }
      return;
    }

    const selection = response.selection;
    if (selection === 0) {
      openChatBox(player, companion);
      return;
    }
    if (selection === 5) {
      journal.openJournal(player, companion, {
        reopen: () => {
          try {
            if (player && player.isValid && companion && companion.entity && companion.entity.isValid) {
              openDialogue(player, companion, null, { force: true });
            }
          } catch {
            // The player can interact again if the menu will not reopen.
          }
        },
      });
      return;
    }

    const line = handleQuickResponse(player, companion, selection);
    if (!line) return;
    sendReply(player, companion, line);
    if (selection === 3) {
      try {
        companion.state.needs.social = clamp(companion.state.needs.social - 4, 0, 100);
        companion.markDirty("state");
      } catch {
        // Social bookkeeping is optional.
      }
    }
  } catch {
    // Never let a corrupt form response break the companion loop.
  }
}

export function openDialogue(player, companion, openingText, options = {}) {
  if (!player || !player.isValid || !companion) return;
  const now = system.currentTick;
  if (!options.force && (busyPlayers.get(player.id) || -1) > now) return;

  const state = playerCanChat(player, companion, 20);
  if (!state.ok) return;

  const name = companion.profile.name;
  const opening =
    openingText || dialogue.openingLine(companion, companion.perception || null) || "Oh, hey.";

  busyPlayers.set(player.id, now + 8);
  facePlayer(companion, player);

  const form = new ActionFormData()
    .title(`${COLORS.name}${name}${COLORS.reset}`)
    .body(`§f"${opening}"§r\n\n§7${name} looks at you, waiting.§r`)
    .button("Say something…")
    .button("What are you up to?")
    .button("How are you doing?")
    .button("Just saying hi.")
    .button("See you around.")
    .button("Open journal");

  try {
    form
      .show(player)
      .then((response) => handleResponse(player, companion, response))
      .catch(() => {
        clearBusySoon(player.id);
      });
  } catch {
    clearBusySoon(player.id);
  }
}

export function handlePlayerInteract(event, manager) {
  try {
    const player = event.player;
    const target = event.target;
    if (!player || !target) return;
    if (target.typeId !== COMPANION_ID) return;
    if (!player.isValid || !target.isValid) return;

    const companion = manager.adopt(target);
    if (!companion) return;

    const key = `${player.id}|${target.id}`;
    const now = system.currentTick;
    const last = lastOpenByPair.get(key);
    if (last !== undefined && now - last < TIMING.interactionCooldownTicks) return;
    if ((busyPlayers.get(player.id) || -1) > now) return;
    lastOpenByPair.set(key, now);

    // Run on the next safe tick so the form is never opened from a read-only phase.
    system.run(() => {
      openDialogue(player, companion);
    });
  } catch {
    // Interaction should never crash the runtime.
  }
}
