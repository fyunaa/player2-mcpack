// Interaction dialogue: right-click / Interact on Player 2 opens a compact
// context-aware conversation form. Questions are answered using the companion's
// current activity, mood, memories and personality, and every answer goes through
// the same no-repeat line picker used by spoken lines.

import { system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { COLORS, COMPANION_ID, TIMING } from "./config.js";
import * as dialogue from "./dialogue.js";
import {
  clamp,
  dist3,
  entityHead,
} from "./util.js";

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
    let line;
    if (selection === 0) {
      line = dialogue.activityAnswer(companion, companion.perception);
    } else if (selection === 1) {
      line = dialogue.moodAnswer(companion, companion.perception);
    } else if (selection === 2) {
      line = dialogue.smallTalkAnswer(companion, companion.perception, player);
      companion.state.needs.social = clamp(companion.state.needs.social - 4, 0, 100);
      companion.markDirty("state");
    } else if (selection === 3) {
      line = dialogue.goodbyeLine(companion, player);
    } else {
      return;
    }

    if (!line) return;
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

    dialogue.sendTo(companion, line, player);
  } catch {
    // Never let a corrupt form response break the companion loop.
  }
}

export function openDialogue(player, companion, openingText) {
  if (!player || !player.isValid || !companion) return;
  const now = system.currentTick;
  if ((busyPlayers.get(player.id) || -1) > now) return;

  const state = playerCanChat(player, companion, 20);
  if (!state.ok) return;

  const name = companion.profile.name;
  const opening =
    openingText || dialogue.openingLine(companion, companion.perception || null) || "Oh, hey.";

  busyPlayers.set(player.id, now + 12);

  try {
    companion.entity.lookAt(entityHead(player));
  } catch {
    // Cosmetic.
  }

  const form = new ActionFormData()
    .title(`${COLORS.name}${name}${COLORS.reset}`)
    .body(`§f"${opening}"§r\n\n§7${name} looks at you, waiting.§r`)
    .button("What are you up to?")
    .button("How are you doing?")
    .button("Just saying hi.")
    .button("See you around.");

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
