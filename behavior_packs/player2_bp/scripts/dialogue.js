// Everything Player 2 says. Lines are assembled from context (activity, mood,
// memory, traits, time of day) and a short recent-line history so the same line
// does not come up twice in a row.

import { system, world } from "@minecraft/server";
import { COLORS } from "./config.js";
import { flavorOf, traitOf } from "./personality.js";
import {
  clamp,
  dist3,
  friendlyName,
  getHealthInfo,
  pickRandom,
} from "./util.js";

// Lines recently spoken by any companion. Keeps a group of companions from
// echoing the same sentence at the same time.
const globalRecentLines = [];
const MAX_GLOBAL_RECENT = 16;
let lastAnyBroadcastTick = -1000;

function format(line, vars) {
  return String(line).replace(/\{(\w+)\}/g, (match, key) =>
    key in vars ? String(vars[key]) : match
  );
}

/**
 * Choose a line that is not in the companion's recent history (and, where
 * possible, not just said by another companion), remember it, and fill in
 * placeholders. Falls back to clearing just the matching pool if every line
 * has been used recently.
 */
export function pickLine(companion, lines, vars = {}) {
  if (!Array.isArray(lines) || lines.length === 0) return "";
  const recent = companion.recentLines || (companion.recentLines = []);
  let available = lines.filter(
    (line) => !recent.includes(line) && !globalRecentLines.includes(line)
  );
  if (available.length === 0) {
    available = lines.filter((line) => !recent.includes(line));
  }
  if (available.length === 0) {
    for (const line of lines) {
      const index = recent.indexOf(line);
      if (index !== -1) recent.splice(index, 1);
    }
    available = lines.slice();
  }
  const chosen = pickRandom(available);
  recent.push(chosen);
  while (recent.length > 6) recent.shift();
  globalRecentLines.push(chosen);
  while (globalRecentLines.length > MAX_GLOBAL_RECENT) globalRecentLines.shift();
  if (typeof companion.markDirty === "function") companion.markDirty("state");
  return format(chosen, vars);
}

/** Remember a line the companion has just said without choosing from a pool. */
export function rememberLine(companion, line) {
  if (!line) return;
  const recent = companion.recentLines || (companion.recentLines = []);
  recent.push(line);
  while (recent.length > 6) recent.shift();
  globalRecentLines.push(line);
  while (globalRecentLines.length > MAX_GLOBAL_RECENT) globalRecentLines.shift();
  if (typeof companion.markDirty === "function") companion.markDirty("state");
}

/** Display name for a player: the name they told the companion, else their account name. */
export function playerDisplayName(companion, player) {
  try {
    const playerId = player && player.id ? player.id : "";
    const learned =
      companion && companion.memory && companion.memory.learned
        ? companion.memory.learned
        : null;
    if (playerId && learned && learned.names && learned.names[playerId]) {
      return learned.names[playerId];
    }
  } catch {
    // Fall back to the account name.
  }
  return player && player.name ? player.name : "friend";
}

function nearbyPlayers(companion) {
  const result = [];
  try {
    const entity = companion.entity;
    if (!entity || !entity.isValid) return result;
    const loc = entity.location;
    const dimId = entity.dimension.id;
    for (const player of world.getAllPlayers()) {
      try {
        if (!player.isValid) continue;
        if (player.dimension.id !== dimId) continue;
        if (dist3(player.location, loc) <= 22) result.push(player);
      } catch {
        // Skip players that left during iteration.
      }
    }
  } catch {
    // No players reachable.
  }
  return result;
}

/** Send a line to a specific player. */
export function sendTo(companion, line, player) {
  if (!line) return "";
  companion.lastSpoken = line;
  const text = `${COLORS.name}<${companion.profile.name}>${COLORS.reset} ${line}`;
  try {
    if (player && player.isValid) player.sendMessage(text);
  } catch {
    // The player may have disconnected.
  }
  return line;
}

/** Send a line to every player close enough to hear it. */
export function sayBroadcast(companion, line, options = {}) {
  if (!line) return "";
  const now = system.currentTick;
  const minGap = options.minGap === undefined ? 45 : Number(options.minGap) || 0;
  if (companion.lastBroadcastTick !== undefined && now - companion.lastBroadcastTick < minGap) {
    return "";
  }
  if (now - lastAnyBroadcastTick < 25 && minGap > 0) {
    return "";
  }
  companion.lastBroadcastTick = now;
  lastAnyBroadcastTick = now;
  companion.lastSpoken = line;
  const text = `${COLORS.name}<${companion.profile.name}>${COLORS.reset} ${line}`;
  for (const player of nearbyPlayers(companion)) {
    try {
      player.sendMessage(text);
    } catch {
      // Ignore disconnected players.
    }
  }
  return line;
}

// ---------------------------------------------------------------------------
// Greetings
// ---------------------------------------------------------------------------

const GREETINGS = {
  generic: [
    "Hey, {player}! Good to see you out here.",
    "Oh, hey {player}. I was hoping you'd wander by.",
    "Hi {player}! I'm just doing my own thing, but it's nice to see a familiar face.",
    "There you are, {player}. How's the world treating you?",
    "Hey hey, {player}. Fancy meeting you in a place like this.",
  ],
  playful: [
    "There you are, {player}! I was starting to think a creeper got you.",
    "Hey {player}! Fancy meeting you in a world this big.",
    "Look who it is! Hi, {player}. I was just about to do something interesting.",
    "{player}! Perfect timing. I was getting bored of my own company.",
  ],
  curious: [
    "Oh! Hi {player}. I found something interesting nearby — I'll show you if I don't get distracted.",
    "Hey {player}! Do you ever wonder what's over the next hill? ...Anyway, hi.",
    "Hello, {player}! I was just looking at something and wondering about it. You do that too, right?",
    "{player}! Good, you're here. What have you been poking around at?",
  ],
  bold: [
    "Hey {player}. If anything nasty shows up, I've got it.",
    "Good timing, {player}. I was just scouting the area.",
    "Hey {player}! Everything quiet on your side? Good. Let's keep it that way.",
    "There you are, {player}. I was starting to get restless.",
  ],
  mischievous: [
    "Well, well. Look who finally showed up, {player}.",
    "Hey {player}. I definitely wasn't about to borrow anything from your chests. Probably.",
    "Oh, hi {player}. Don't mind me. I'm being completely innocent.",
    "Hey {player}! I had nothing to do with whatever you're about to notice.",
  ],
  shy: [
    "Oh — hi, {player}. Didn't hear you come up.",
    "Hey, {player}. I'm around. Just, you know, doing stuff.",
    "Hm? Oh, hello {player}. I was off in my own little world.",
    "Hey {player}. Nice of you to stop by. I think.",
  ],
  lazy: [
    "Hey {player}. I'm taking the scenic route today. Or maybe just a break.",
    "Hi {player}... I'd wave, but that sounds like effort.",
    "Hey {player}. I'm having a very productive day of not rushing.",
    "Oh, hi {player}. I was resting my eyes. And the rest of me.",
  ],
  competitive: [
    "Hey {player}! Good to see you. I hope you're ready to lose at something.",
    "There you are, {player}. I was getting ahead of you on my own.",
    "Hi {player}. I've been busy being excellent. How about you?",
    "Hey {player}! Race you to... somewhere. I haven't decided yet.",
  ],
  dreamy: [
    "Hey {player}. I was just noticing how the light hits everything out here.",
    "Oh, hi {player}. I was miles away. In my head, I mean. Not literally.",
    "Hello, {player}. I found the strangest little detail nearby. I'll have to tell you about it.",
    "Hey {player}. I like days like this. You never know what's going to catch your eye.",
  ],
  friendly: [
    "Hey {player}! Good to see you. I was hoping you'd come by.",
    "Hi {player}! How's it going? I'm glad you're here.",
    "Oh, hey! {player}, right? Just checking. Good to see you.",
    "Hey {player}! I was just thinking it'd be nice to run into you.",
  ],
  night: [
    "Still up, {player}? Me too. The mobs are... lively tonight.",
    "Hey {player}. Keep an eye out — it's dark and things are shuffling around out here.",
    "Oh, hi {player}. Bit spooky tonight, isn't it? Good thing we've both got our wits about us.",
  ],
};

function pickGreetingPool(companion, snap) {
  const flavor = flavorOf(companion.profile.traits);
  const bucket = GREETINGS[flavor] || GREETINGS.generic;
  // At night there is a chance to mention the darkness, regardless of flavor.
  if (snap && snap.isNight && Math.random() < 0.35) {
    return GREETINGS.night;
  }
  // Blend in a generic line sometimes so the flavor lines stay fresh.
  return Math.random() < 0.35 ? GREETINGS.generic : bucket;
}

export function greetingLine(companion, player, snap, nameOverride) {
  const name = nameOverride || playerDisplayName(companion, player);
  return pickLine(companion, pickGreetingPool(companion, snap), {
    player: name,
  });
}

export function sayGreeting(companion, player, snap) {
  const line = greetingLine(companion, player, snap);
  return sayBroadcast(companion, line, { minGap: 30 });
}

// ---------------------------------------------------------------------------
// Activity answers
// ---------------------------------------------------------------------------

const ACTIVITY_LINES = {
  wander: [
    "Just stretching my legs and seeing what's around. Nothing urgent.",
    "Wandering a bit. I like to keep moving — or at least keep the scenery changing.",
    "Taking a little stroll. You never know what you'll stumble across.",
    "Oh, just poking around nearby. {reason}",
    "Getting a bit of air and looking at things. I'll find something to do eventually.",
  ],
  explore: [
    "I'm heading over to check out {label}. {reason}",
    "There's {label} nearby. I want a closer look before I decide what's next.",
    "Snooping around {label}. It's not much, but it's interesting to me.",
    "{reason} So I'm off to see {label}.",
    "I spotted {label} and my feet started moving before I fully decided. Curiosity does that.",
  ],
  gather: [
    "I'm going after {label}. Figured it wouldn't hurt to have a little something on hand.",
    "Collecting {label}. I like having a few supplies with me, even if I'm not sure what for yet.",
    "{reason} So {label} is the plan.",
    "Going to gather {label}. I spotted it earlier and I've been thinking about it since.",
    "I'm after {label}. Call it stocking up. Or call it an excuse to poke around.",
  ],
  rest: [
    "Taking a breather{where}. Even I run out of steam eventually.",
    "Resting up for a bit. I'll be ready to wander again soon.",
    "Just recharging{where}. Walking around all day is surprisingly tiring.",
    "Having a quiet moment{where}. {reason}",
    "Taking a load off{where}. Don't worry, I'm not turning into a statue.",
  ],
  hang_around_player: [
    "Hanging around you for a bit. Hope you don't mind the company.",
    "I felt like tagging along near you for a while. No agenda, really.",
    "Just keeping you company. Or maybe you're keeping me company. Same thing.",
    "{reason} So I figured I'd drift near you for a bit.",
    "Felt like being social. You're the most interesting person around here, {player}.",
  ],
  greet: [
    "Just coming over to say hi, properly.",
    "I wanted to catch you before you ran off again. So — hi!",
    "Taking a moment to say hello. It seemed like the thing to do.",
  ],
  cave: [
    "I'm heading down into a cave mouth I spotted. {reason}",
    "Checking out a dark opening nearby. I'll keep close to the way back out.",
    "Cave exploring. It's dark, it's a bit drafty, and I'm curious what's inside.",
  ],
  landmark: [
    "There's {label} nearby and I want a closer look.",
    "Going to see {label}. Call it sightseeing.",
    "I spotted {label} from a distance earlier. Time to go have a proper look.",
  ],
  viewpoint: [
    "I'm climbing up to a viewpoint to see how far the land goes.",
    "Going to take in the view from somewhere high. {reason}",
    "Off to find a good spot to look out from. It clears my head.",
  ],
  campfire: [
    "Sitting by a campfire for a bit. The warmth is worth the smoke.",
    "There's a fire nearby and I intend to enjoy it.",
    "Warming up by a campfire. You're welcome to pull up a log.",
  ],
  wander_base: [
    "Poking around your base, if you don't mind. It's a nice place to wander.",
    "Having a look around near your place. Very homey.",
    "Just drifting around the base. I like the company even when nobody's talking.",
  ],
  go_home: [
    "Heading home to my own little spot for a while.",
    "Time to get back home before anything else catches my attention.",
    "Walking back home. {reason}",
  ],
  sleep: [
    "Going to sleep at my bed. It's been a long day.",
    "It's late and I've got a bed waiting. See you in the morning.",
    "Time to sleep. Even wanderers need to close their eyes sometimes.",
  ],
  build: [
    "I'm working on {label}. Give me a bit and come see.",
    "Building {label} while I've got the materials for it. {reason}",
    "Making {label} with my own two hands. I'm a bit proud of this one already.",
  ],
  farm: [
    "Tending the crops. Watering, planting, keeping the soil in order.",
    "Checking on the farm. {reason}",
    "Doing a bit of farm work. It's slower than exploring, but it's satisfying.",
  ],
  fish: [
    "Fishing by the water. Nothing to do but wait and watch the line.",
    "Trying my luck at a quiet fishing spot. Patience is most of it.",
    "Fishing. {reason}",
  ],
  game: [
    "Playing a game. {reason}",
    "Joining in for {label}. Wish me luck.",
    "We're playing something together. It's good to have company for it.",
  ],
};

const IDLE_LINES = [
  "Trying to decide what to do next. I've got a few ideas.",
  "Thinking. It's harder than it looks.",
  "Nothing at the moment. Give me a second and I'll probably be up to something.",
  "Just taking things in. Something will catch my eye soon enough.",
  "I'm between plans right now. Ask me again in a minute.",
  "Weighing my options. There are more of them than you'd think.",
];

function labelForActivity(companion, activityId) {
  const activity = companion.activity;
  if (!activity) return "something nearby";
  if (activity.data && activity.data.label) return String(activity.data.label);
  if (activityId === "gather" && activity.data && activity.data.resource) {
    return activity.data.resource.itemLabel || "some supplies";
  }
  if (activityId === "rest") {
    return activity.data && activity.data.atHome ? " at home" : "";
  }
  if (activityId === "build") return activity.label || "a little build";
  if (activityId === "game") return activity.label || "a game";
  if (activityId === "fish") return "a quiet fishing spot";
  if (activityId === "farm") return "the farm";
  if (activityId === "cave") return "a cave mouth";
  if (activityId === "viewpoint") return "a viewpoint";
  if (activityId === "campfire") return "a campfire";
  if (activityId === "sleep") return "my bed";
  if (activityId === "go_home") return "home";
  if (activityId === "wander_base") return "around the base";
  if (activityId === "landmark") return "something built nearby";
  return "something interesting";
}

export function activityAnswer(companion, snap, options = {}) {
  const activity = companion.activity;
  if (companion.threat) {
    return threatAnswer(companion, snap);
  }
  if (!activity) return pickLine(companion, IDLE_LINES);

  const player = snap && snap.nearestPlayer ? snap.nearestPlayer : null;
  const vars = {
    label: labelForActivity(companion, activity.id),
    reason: companion.decisionReason || "It just seemed like a good idea.",
    player: player && player.name ? player.name : "you",
    where: activity.id === "rest" && activity.data && activity.data.atHome ? " at home" : "",
  };
  // The opening line in the interaction form should lean towards a shorter,
  // scene-setting line; the dedicated question can be more detailed.
  if (options.opening) {
    const pool = ACTIVITY_LINES[activity.id] || IDLE_LINES;
    const shorter = pool.filter((line) => line.length < 110);
    return pickLine(companion, shorter.length > 0 ? shorter : pool, vars);
  }
  const pool = ACTIVITY_LINES[activity.id] || IDLE_LINES;
  return pickLine(companion, pool, vars);
}

function threatAnswer(companion) {
  const threat = companion.threat;
  const label = threat
    ? threat.isPlayer
      ? threat.label
      : friendlyArticleName(threat.label || "a mob")
    : "a mob";
  if (threat && threat.mode === "flee") {
    return pickLine(companion, [
      "A little busy right now — {threat} is chasing me!",
      "Can't talk! Running from {threat}!",
      "Ask me again when {threat} isn't right behind me!",
    ], { threat: label });
  }
  return pickLine(companion, [
    "A little busy right now — {threat} picked a fight with me.",
    "Can't stop to chat! I'm dealing with {threat}.",
    "One moment — {threat} and I are having a disagreement.",
  ], { threat: label });
}

function friendlyArticleName(label) {
  const clean = String(label || "").trim();
  if (!clean) return "a mob";
  return /^(a|an)\s/i.test(clean) ? clean : `a ${friendlyName(clean)}`;
}

// ---------------------------------------------------------------------------
// Mood answers
// ---------------------------------------------------------------------------

const MOOD_LINES = {
  threat: [
    "Running on adrenaline at the moment! There's {threat} nearby.",
    "I'm in the middle of a disagreement with {threat}. Ask me again in a minute.",
    "Honestly? A bit busy staying alive. {threat} is around.",
  ],
  hurt: [
    "A bit sore, honestly. I've taken a few knocks today.",
    "Not my best. A little battered, but I'll walk it off.",
    "I've felt better. Give me a minute and I'll be back to my usual self.",
  ],
  tired: [
    "Pretty tired, honestly. A breather sounds really good right now.",
    "Low on steam. Don't ask me to race anyone.",
    "I could use a quiet sit-down. Exploring is tiring work.",
  ],
  lonely: [
    "A little lonely, actually. Glad you came over.",
    "I've been keeping myself busy, but some company sounds nice.",
    "I'm alright. It's just nicer having someone to talk to.",
  ],
  night: [
    "It's getting dark, so I'm a bit on edge. I'll stick near home unless something interesting pulls me away.",
    "Night makes me jumpy. The mobs are lively tonight.",
    "I'm okay. Just keeping one eye on the shadows.",
  ],
  restless: [
    "I'm okay, just a little restless. I haven't poked around anywhere interesting in a while.",
    "Fine, but bored. There's a whole world out there I haven't looked at.",
    "I've got that itchy-feet feeling. I want to go see something new.",
  ],
  great: [
    "Honestly? Pretty good. The world's interesting today and nothing's tried to eat me yet.",
    "Can't complain. There's always something to poke around at.",
    "I'm doing great, actually. Good company helps.",
    "Pretty good! I've got ideas, I've got energy, and I've got a nice place to come back to.",
  ],
  okay: [
    "I'm doing alright. Better now that there's someone to talk to.",
    "Can't complain. Could use a little adventure, though.",
    "Oh, you know. Same as usual. Taking things as they come.",
    "I'm fine. Just figuring out what I'm in the mood for.",
  ],
};

const MOOD_FLAVORS = {
  lazy: [
    "I'm doing fine. Taking it slow is a valid strategy, you know.",
    "Can't complain. I'm a big fan of not rushing.",
    "Good. I've mastered the art of doing one thing at a time.",
  ],
  competitive: [
    "Doing well. Honestly, I could use a challenge.",
    "Pretty good. I feel like winning at something today.",
    "Great. I've got a lot of pent-up ambition and nowhere to put it yet.",
  ],
  curious: [
    "I'm well. Mostly wondering what's over the next hill.",
    "Good! There's a lot out there I haven't poked at yet.",
    "Curious, as always. It's exhausting and wonderful.",
  ],
  dreamy: [
    "I'm alright. My head's full of ideas that don't have names yet.",
    "Doing good. I keep noticing little details today.",
    "Fine. I've been thinking about colours and shapes and nonsense. The good kind of nonsense.",
  ],
  mischievous: [
    "Never better. I'm behaving. Mostly.",
    "I'm good. Suspiciously good, some might say.",
    "Oh, I'm wonderful. That's all you're getting out of me.",
  ],
  playful: [
    "Pretty great! Ask me again after I've found some trouble to get into.",
    "Good mood. The day feels full of possibilities.",
    "I'm feeling bouncy, honestly. In a good way.",
  ],
  friendly: [
    "Better now that you're here.",
    "Good! It's nice having someone to chat with.",
    "I'm doing well. Thanks for asking — people don't always ask.",
  ],
  bold: [
    "Feeling sturdy. I could take on whatever the day throws at me.",
    "Good. A little restless, but the confident kind of restless.",
    "I'm well. Ready for whatever happens next.",
  ],
  shy: [
    "Oh, I'm okay. A bit quiet today, that's all.",
    "I'm fine. I'm just happy to be left to my own devices, mostly.",
    "Doing alright. Thanks for checking in.",
  ],
};

export function moodAnswer(companion, snap) {
  const traits = companion.profile.traits;
  const health = snap ? snap.health : getHealthInfo(companion.entity);
  let pool = MOOD_LINES.okay;

  if (companion.threat) {
    const threat = companion.threat;
    return pickLine(
      companion,
      MOOD_LINES.threat,
      {
        threat: threat.isPlayer
          ? threat.label
          : friendlyArticleName(threat.label || "a mob"),
      }
    );
  }
  if (health.fraction <= 0.35) {
    pool = MOOD_LINES.hurt;
  } else if (snap && snap.isNight && traitOf(companion.profile, "bravery") < 6) {
    pool = MOOD_LINES.night;
  } else if (companion.state.needs.energy < 28) {
    pool = MOOD_LINES.tired;
  } else if (companion.state.needs.social < 25) {
    pool = MOOD_LINES.lonely;
  } else if (companion.state.needs.curiosity < 25) {
    pool = MOOD_LINES.restless;
  } else if (
    companion.state.needs.energy > 65 &&
    companion.state.needs.social > 50 &&
    health.fraction > 0.7
  ) {
    pool = MOOD_LINES.great;
  }

  // Add a personality-coloured alternative for ordinary moods.
  if (pool === MOOD_LINES.great || pool === MOOD_LINES.okay) {
    const flavor = flavorOf(traits);
    const flavored = MOOD_FLAVORS[flavor];
    if (flavored && Math.random() < 0.55) {
      return pickLine(companion, flavored);
    }
  }
  return pickLine(companion, pool);
}

// ---------------------------------------------------------------------------
// Small talk and memory callbacks
// ---------------------------------------------------------------------------

const SMALL_TALK = {
  generic: [
    "Consider yourself greeted. I'm around if you need me — or even if you don't.",
    "Hi! Don't let me keep you. I've got my own plans, but I'm glad you stopped by.",
    "Well, hello to you too. I was just being mysterious and independent over here.",
    "Hey! Nice to know I'm not just talking to myself.",
    "Hi. Good to see you. Now go on, you've got things to do and so do I.",
  ],
  playful: [
    "Hi yourself! I was just about to invent a game out of nothing. You're welcome to watch.",
    "Hello! If I look guilty, it's only because I'm having fun.",
    "Hey! You caught me between adventures. Very dramatic timing.",
    "Hi! Say the word and I'll pretend I wasn't just talking to a tree.",
  ],
  mischievous: [
    "Hi yourself. I'm up to absolutely nothing suspicious.",
    "Oh, hello. I was just thinking about how quiet it is. Suspiciously quiet.",
    "Hey! I may or may not have been planning something. You'll find out.",
    "Hello, {player}. I'm innocent until proven otherwise.",
  ],
  curious: [
    "Hi! I keep seeing things out of the corner of my eye. The world's full of surprises.",
    "Hey. Do you ever look at something ordinary and wonder why it's like that?",
    "Hello! I was just wondering about something. It's a long list.",
    "Hi! If you see me staring at nothing, I'm probably thinking about something.",
  ],
  shy: [
    "Oh. Hi. That's... nice of you. I think.",
    "Hey. I'm glad you said something. I never know what to say first.",
    "Hi. I'm not ignoring you, I promise. I'm just quiet.",
    "Hello. It's good to have someone to say hello to.",
  ],
  friendly: [
    "Hi! I like that we can just say hello and it doesn't have to be a whole thing.",
    "Hello! Consider this a proper greeting, with feeling.",
    "Hey, good to see you. I mean it.",
    "Hi! You made my day a little more interesting just by stopping by.",
  ],
};

const MEMORY_CALLBACKS = [
  "I'm still thinking about how I {text}.",
  "You know what's been stuck in my head? How I {text}.",
  "Earlier I {text}. I'm still kind of pleased about it.",
  "I keep coming back to how I {text}. Funny what sticks with you.",
];

export function smallTalkAnswer(companion, snap, player) {
  const vars = { player: player && player.name ? player.name : "you" };
  const memory = companion.memory;
  const event = memory && memory.events && memory.events.length > 0 ? memory.events[0] : null;
  if (event && Date.now() - event.at < 10 * 60 * 1000 && Math.random() < 0.5) {
    return pickLine(companion, MEMORY_CALLBACKS, { text: event.text });
  }
  const flavor = flavorOf(companion.profile.traits);
  const pool = SMALL_TALK[flavor] && Math.random() < 0.6 ? SMALL_TALK[flavor] : SMALL_TALK.generic;
  return pickLine(companion, pool, vars);
}

const GOODBYES = [
  "See you around, {player}.",
  "Catch you later. I'll try not to start any trouble.",
  "Later, {player}! Come find me when you've got a story to tell.",
  "Go on, then. I'll be around.",
  "Bye for now. Don't do anything I wouldn't do.",
  "See you, {player}. I've got stuff to do anyway.",
  "Until next time. Try to stay out of trouble — or don't, and tell me about it.",
  "Off you go. I'll be here, being fascinating.",
];

export function goodbyeLine(companion, player) {
  return pickLine(companion, GOODBYES, {
    player: player && player.name ? player.name : "friend",
  });
}

// ---------------------------------------------------------------------------
// Openings, reactions, and one-off lines
// ---------------------------------------------------------------------------

export function openingLine(companion, snap) {
  if (companion.threat) return activityAnswer(companion, snap, { opening: true });
  if (companion.activity) {
    return activityAnswer(companion, snap, { opening: true });
  }
  const event = companion.memory && companion.memory.events && companion.memory.events.length > 0
    ? companion.memory.events[0]
    : null;
  if (event && Date.now() - event.at < 8 * 60 * 1000 && Math.random() < 0.5) {
    return pickLine(companion, MEMORY_CALLBACKS, { text: event.text });
  }
  // A simple, contextual hello when the companion has nothing in particular to report.
  const flavor = flavorOf(companion.profile.traits);
  const pool = GREETINGS[flavor] || GREETINGS.generic;
  return pickLine(companion, pool, {
    player: snap && snap.nearestPlayer ? snap.nearestPlayer.name : "you",
  });
}

export function hurtLine(companion, attackerName) {
  const name = attackerName || "Hey";
  const bravery = traitOf(companion.profile, "bravery");
  if (bravery >= 8) {
    return pickLine(companion, [
      "Trying to start something, {player}?",
      "Hey! If you want a fight, at least warn me first.",
      "Ow. Bold move, {player}.",
    ], { player: name });
  }
  return pickLine(companion, [
    "Hey! Watch it, {player}!",
    "Ow! What was that for?",
    "Easy there! I bruise, you know.",
    "Yowch! A little warning next time, {player}?",
  ], { player: name });
}

export function threatLine(companion, mode, targetLabel) {
  const label = friendlyArticleName(targetLabel);
  if (mode === "flee") {
    return pickLine(companion, [
      "Nope. Not today, {threat}!",
      "{threat}? I'm choosing the better part of valour!",
      "Time to be somewhere that isn't here!",
      "That {threat} looks way too confident. I'm out.",
      "Sorry, {threat}, I have somewhere else to be!",
    ], { threat: label });
  }
  return pickLine(companion, [
    "Hold on — {threat} incoming. I've got this.",
    "Back off, {threat}. I'm not in the mood.",
    "{threat}? Fine. Let's dance.",
    "I can handle {threat}. Probably. Let's find out.",
    "Not today, {threat}. Not today.",
  ], { threat: label });
}

export function victoryLine(companion, targetLabel) {
  const name = friendlyName(targetLabel || "mob");
  return pickLine(companion, [
    "And stay out, {mob}.",
    "Told you I had it. Mostly.",
    "Whew. Good thing I was here.",
    "That's one {mob} that won't bother us again.",
    "I'd like to thank my fists for their hard work.",
  ], { mob: name });
}

export function escapeLine(companion, targetLabel) {
  const name = friendlyName(targetLabel || "mob");
  return pickLine(companion, [
    "I think we lost the {mob}. Let's not do that again.",
    "Outran a {mob}. I'm counting that as a victory.",
    "Phew. That {mob} was faster than it looked.",
    "I need a moment to catch my breath after that {mob}.",
  ], { mob: name });
}

export function exploreArrivalLine(companion, label) {
  return pickLine(companion, [
    "Well, would you look at {label}.",
    "Ha! Worth the walk. Look at {label}.",
    "I knew something interesting was over here. {label}, just like I thought.",
    "Huh. {label}. That's neat.",
    "Okay, {label} was worth getting off my feet for.",
  ], { label: label || "this place" });
}

export function exploreDepartureLine(companion, label) {
  return pickLine(companion, [
    "I'm going to go take a look at {label}. Back in a bit.",
    "Something caught my eye — {label}. I'll be around.",
    "I'll be over by {label} if anyone needs me.",
  ], { label: label || "something nearby" });
}

export function restStartLine(companion, atHome) {
  return pickLine(companion, [
    atHome ? "I'm going to rest at home for a bit." : "I'm going to take a breather here for a minute.",
    atHome ? "Home sweet home. I'm taking five." : "Taking five. Don't let anything eat me.",
    atHome ? "Back at my little corner. Time to recharge." : "Just going to sit and catch my breath.",
  ]);
}

export function gatherDoneLine(companion, itemLabel) {
  const label = friendlyName(itemLabel || "supplies");
  return pickLine(companion, [
    "Got some {item}. Not bad for a quick trip.",
    "One {item}, safely collected.",
    "Hauling back some {item}. I feel useful already.",
    "That's some {item} for my stash.",
  ], { item: label });
}

export function hurtReassurance(companion) {
  return pickLine(companion, [
    "I'm fine, by the way. Just a bit banged up.",
    "Don't worry about me. I've had worse.",
    "I'll walk it off.",
  ]);
}

export function reactionToPlayerLooking(companion) {
  const sociability = traitOf(companion.profile, "sociability");
  if (sociability >= 7) {
    return pickLine(companion, [
      "What? Do I have something on my face?",
      "Oh, hey. I noticed you looking. Everything okay?",
      "Yes? ...No? Okay, I'll go back to what I was doing.",
    ]);
  }
  return pickLine(companion, [
    "Hm?",
    "...What?",
    "Oh — were you looking at me?",
  ]);
}

export function moodSummaryForDebug(companion) {
  const needs = companion.state.needs;
  return `energy ${Math.round(clamp(needs.energy, 0, 100))}, social ${Math.round(
    clamp(needs.social, 0, 100)
  )}, curiosity ${Math.round(clamp(needs.curiosity, 0, 100))}`;
}

// ---------------------------------------------------------------------------
// Reactions to other events and the newer pastimes
// ---------------------------------------------------------------------------

export function helpLine(companion, playerName, targetLabel) {
  const label = friendlyArticleName(targetLabel);
  return pickLine(companion, [
    "Hang on, {player}! I'm coming for that {threat}!",
    "Hey — leave {player} alone, {threat}!",
    "I've got your back, {player}!",
    "Nice try, {threat}. I'm helping {player}.",
    "Two against one now, {threat}!",
  ], { player: playerName || "friend", threat: friendlyName(label.replace(/^an?\s+/i, "")) });
}

export function overwhelmedLine(companion) {
  return pickLine(companion, [
    "There are too many of them — I'm backing off!",
    "This is getting out of hand! Falling back!",
    "I can't take them all! Give me some room!",
    "Nope, too many! I'm getting out of here!",
  ]);
}

export function explosionLine(companion) {
  return pickLine(companion, [
    "Whoa! What was that?!",
    "Did something just blow up?",
    "That was loud! Everyone in one piece?",
    "Boom! I felt that in my boots.",
    "Okay. Nobody surprise me like that again.",
  ]);
}

export function weatherLine(companion, weather) {
  if (weather === "Thunder") {
    return pickLine(companion, [
      "Thunder! I don't love standing out in the open during this.",
      "That sky sounds angry. Maybe I should find some cover.",
      "Lightning out here? I'll keep my head down.",
      "A storm's rolling in. Loud one, too.",
    ]);
  }
  return pickLine(companion, [
    "It's raining. I like the sound the drops make on the leaves.",
    "Rain's starting. Not a bad day for it, honestly.",
    "Oh, it's raining now. Hope the clouds stick around a bit.",
    "Rain. My hair's going to be a mess. More of a mess.",
    "Feels like rain. I don't mind it much.",
  ]);
}

export function playerDeathLine(companion, playerName) {
  return pickLine(companion, [
    "No — {player}!",
    "{player}? Oh no. I'll remember where this happened.",
    "I saw it. I'm sorry, {player}. I'll be more careful out here.",
    "That's a hard thing to watch. Rest easy, {player}.",
    "{player}! Wait... they're gone.",
  ], { player: playerName || "friend" });
}

export function fallLine(companion) {
  return pickLine(companion, [
    "Whoa—! That drop was bigger than it looked.",
    "Oof. Gravity wins again.",
    "I'm fine! Mostly. That was a long way down.",
    "That's going to bruise tomorrow.",
    "Ack! Should have looked before I stepped.",
  ]);
}

export function lavaLine(companion) {
  return pickLine(companion, [
    "Hot hot hot! Lava! Move!",
    "Ow! That was lava. Not doing that again.",
    "Too close to the lava — backing up!",
    "Now I know why the ground was glowing.",
  ]);
}

export function caveEnterLine(companion) {
  return pickLine(companion, [
    "There's a cave opening nearby. I want a look while the sun's out.",
    "Dark hole in the ground? I'm curious. Just a quick look.",
    "Going to peek into that cave for a minute.",
    "I keep wondering what's down there. Let's find out.",
  ]);
}

export function caveLine(companion) {
  return pickLine(companion, [
    "It's dark and it echoes down here. Interesting, though.",
    "Hear that? Little drips. Caves have their own soundtrack.",
    "A torch makes all the difference down here.",
    "I wouldn't want to get lost in here. Good thing I'm careful.",
    "Not too deep this time. Curiosity satisfied, mostly.",
  ]);
}

export function landmarkLine(companion, label) {
  return pickLine(companion, [
    "Would you look at {label}. Someone put work into this.",
    "I had to come see {label} up close.",
    "{label}? I didn't expect that out here.",
    "This is why I wander. You find {label}.",
    "Huh. {label}. I'm impressed, honestly.",
  ], { label: label || "this place" });
}

export function viewpointLine(companion, kind) {
  if (kind === "sunset") {
    return pickLine(companion, [
      "Look at that sky. Worth climbing up here for.",
      "The sun's going down. Everything looks warm for a minute.",
      "I don't want to miss this. Look at the colours.",
      "This is my favourite part of the day. Right here.",
    ]);
  }
  if (kind === "sunrise") {
    return pickLine(companion, [
      "The sun's coming up. New day, same interesting world.",
      "First light. I'm glad I got up for this.",
      "Look — morning. Everything starts over.",
      "That's a good sunrise. Worth being awake for.",
    ]);
  }
  return pickLine(companion, [
    "Nice view from up here. You can see for ages.",
    "I like high places. The world makes more sense from up here.",
    "Good spot. Quiet, open, and nobody bothering me.",
    "Just taking in the view for a minute.",
    "You can see the whole area from here. Neat.",
  ]);
}

export function campfireLine(companion) {
  return pickLine(companion, [
    "A crackling fire. I'm staying by this for a minute.",
    "Warm little fire. Just what I needed.",
    "Nothing to do but watch the flames for a bit.",
    "Campfire. My feet are grateful already.",
    "I could sit by a fire like this all evening.",
  ]);
}

export function sleepLine(companion) {
  return pickLine(companion, [
    "It's late. I'm turning in at home.",
    "Time to sleep. The night can sort itself out without me.",
    "Bedtime. Everything's safer in the morning.",
    "I'm tired enough to actually sleep for once.",
  ]);
}

export function wakeLine(companion) {
  return pickLine(companion, [
    "Morning. That was a proper sleep.",
    "Up again. Feeling much better.",
    "Sun's up. Time to see what the day's got.",
    "I slept like a stone. Ready to go.",
  ]);
}

export function baseWanderLine(companion) {
  return pickLine(companion, [
    "Just poking around near your place for a bit. Looks like home.",
    "I like your base. Quiet, sturdy, and there's room to wander.",
    "Walking around your build. Don't mind me.",
    "This place has your mark on it. I'm just looking around.",
  ]);
}

export function goHomeLine(companion) {
  return pickLine(companion, [
    "I'm heading back home for a while.",
    "Time to go home. I'll keep an eye on things there.",
    "Back to my spot. I won't be far.",
    "I'm going to settle in at home for a bit.",
  ]);
}

export function sleepNoBedLine(companion) {
  return pickLine(companion, [
    "I'd sleep if I had a proper bed to go to.",
    "No bed of mine yet. I'll just rest where I am.",
  ]);
}

// ---------------------------------------------------------------------------
// Crafting, building, farming, fishing, gifts, games and goals
// ---------------------------------------------------------------------------

export function buildStartLine(companion, label) {
  return pickLine(companion, [
    `I'm going to put together ${label} while I've got the materials.`,
    `Got an idea for ${label}. Give me a minute.`,
    `Time to make something: ${label}.`,
    `I'm building ${label}. Watch this.`,
  ], { label: label || "something useful" });
}

export function buildDoneLine(companion, label, playerName) {
  if (playerName) {
    return pickLine(companion, [
      `There — ${label}. Thanks for keeping me company, ${player}.`,
      `${label} is done, ${player}! Not bad, right?`,
      `Finished ${label}. Having you around made it better, ${player}.`,
    ], { label: label || "it", player: playerName });
  }
  return pickLine(companion, [
    `There. ${label} done. Not bad for an afternoon.`,
    `Finished ${label}. I'm a little proud of that.`,
    `Look at that — ${label}, built with my own two hands.`,
  ], { label: label || "it" });
}

export function farmLine(companion) {
  return pickLine(companion, [
    "Checking on the crops. Water, dirt, seeds — simple things, but they work.",
    "My little patch needs tending. I like this part of the day.",
    "Farm work. Nothing dramatic, just a bit of patience.",
    "The plants are coming along. I'll water them and keep the weeds down.",
  ]);
}

export function fishCatchLine(companion, label) {
  return pickLine(companion, [
    `Got one! A ${label}. Not bad for a quiet afternoon.`,
    `Aha — ${label}! I knew that spot looked promising.`,
    `Fished up ${label}. Patience pays off.`,
    `${label}. Fresh out of the water. I'm keeping this spot in mind.`,
  ], { label: label || "fish" });
}

export function fishMissLine(companion) {
  return pickLine(companion, [
    "Missed it. It slipped right off the line.",
    "Nothing biting. Maybe the fish are somewhere else.",
    "Well, that's fishing. I'll try again in a bit.",
  ]);
}

export function fishSpecialLine(companion, label) {
  return pickLine(companion, [
    `Huh! ${label}? That's a bit of luck.`,
    `Look what I pulled out: ${label}.`,
    `${label}? Wasn't expecting that on the end of the line.`,
  ], { label: label || "something odd" });
}

export function giftLine(companion, itemLabel, playerName) {
  return pickLine(companion, [
    `Here, {player} — I found this and thought of you. ${itemLabel || "It's yours"}.`,
    `I've been carrying this ${itemLabel || "thing"} around. You should have it, {player}.`,
    `{player}! This is for you: ${itemLabel || "a little something"}. No reason, really.`,
    `Hold onto this ${itemLabel || "thing"} for me, {player}. A little thank you.`,
  ], { player: playerName || "friend" });
}

export function giftFoodLine(companion, itemLabel, playerName) {
  return pickLine(companion, [
    `{player}, you look like you need this more than I do — ${itemLabel || "some food"}.`,
    `Brought you some ${itemLabel || "food"}, {player}. Eat something.`,
    `Here, {player}. ${itemLabel || "Food"}, still warm.`,
  ], { player: playerName || "friend" });
}

export function eatLine(companion, label) {
  return pickLine(companion, [
    `Taking a moment for a bite of ${label}. Much better.`,
    `${label} — that hits the spot.`,
    `A quick ${label} break. I feel human again. Well. Close enough.`,
  ], { label: label || "food" });
}

export function cookLine(companion) {
  return pickLine(companion, [
    "Cooking up what I've got while the fire's going.",
    "The fire's hot — good time to cook something proper.",
    "Nothing beats properly cooked food. Give it a minute on the flames.",
  ]);
}

export function commentOnPlayerActivity(companion, playerName, kind) {
  const vars = { player: playerName || "friend" };
  if (kind === "tool") {
    return pickLine(companion, [
      "Nice tool you've got there, {player}. Looks well used.",
      "Heading off to dig something up, {player}?",
      "That's a proper tool. I respect someone who comes prepared.",
    ], vars);
  }
  if (kind === "weapon") {
    return pickLine(companion, [
      "Got your weapon out, {player}. Expecting trouble?",
      "Ooh, scary. I'm glad that's on our side.",
      "You look ready for a fight, {player}. Hopefully it won't come to that.",
    ], vars);
  }
  if (kind === "torch") {
    return pickLine(companion, [
      "A torch — good thinking, {player}. It's dark out there.",
      "You brought light. I approve.",
    ], vars);
  }
  if (kind === "food") {
    return pickLine(companion, [
      "That looks tasty, {player}. Don't eat it in front of me if it's the last one.",
      "Snack time, {player}? Good idea, I'm a bit peckish myself.",
    ], vars);
  }
  if (kind === "block") {
    return pickLine(companion, [
      "Building something, {player}? I'd lend a hand if you asked.",
      "You've got building materials there. What are we making?",
    ], vars);
  }
  return pickLine(companion, [
    "That's an interesting thing to be holding, {player}.",
    "What have you got there, {player}?",
    "I see you're keeping busy, {player}.",
  ], vars);
}

export function inviteAcceptedLine(companion) {
  return pickLine(companion, [
    "Great, come on then!",
    "Perfect. Let's go.",
    "Glad to hear it — follow me.",
    "Good. I was hoping you'd say that.",
  ]);
}

export function inviteLine(companion, kind) {
  if (kind === "sunset") {
    return pickLine(companion, [
      "The sun's going down — want to come watch it with me?",
      "I'm heading up to see the sunset. Come along if you like.",
    ]);
  }
  if (kind === "campfire") {
    return pickLine(companion, [
      "There's a campfire nearby. Want to sit by it with me for a bit?",
      "I'm going to warm up by the fire. You're welcome to join.",
    ]);
  }
  if (kind === "viewpoint") {
    return pickLine(companion, [
      "I found a nice view nearby. Want to come see it?",
      "Going to look out from somewhere high. Come with me if you want.",
    ]);
  }
  return pickLine(companion, [
    "Come see this with me if you're not busy.",
    "I'm heading out to look at something interesting. Want to come?",
  ]);
}

export function raceIntroLine(companion) {
  return pickLine(companion, [
    "Race you! Ready... set... go!",
    "A foot race? You're on! Ready... go!",
    "First one there wins. Three... two... one... go!",
    "Hope you've got legs, friend. Go!",
  ]);
}

export function raceCheatLine(companion) {
  return pickLine(companion, [
    "Ready... set... go! Wait — did I start early? I hadn't noticed.",
    "Three... two... go! What? You were still counting?",
    "Ready... set... go! I'll give you a head start. Or maybe I won't.",
  ]);
}

export function rematchIntroLine(companion, playerName) {
  return pickLine(companion, [
    "Rematch, {player}! I've been thinking about that last race.",
    "Oh, you're back for another go, {player}? Good. Ready... go!",
    "{player}! Perfect timing. I owe you a rematch.",
  ], { player: playerName || "friend" });
}

export function raceWinLine(companion, playerName) {
  return pickLine(companion, [
    `Ha! I win! Good race though, ${player}.`,
    `First! That was fun, ${player}. Worth it.`,
    `I knew I had it in me. Nice try, ${player}!`,
    `Winner! Rematch whenever you want, ${player}.`,
  ], { player: playerName || "friend" });
}

export function raceLoseLine(companion, playerName) {
  return pickLine(companion, [
    `You got me, ${player}. Fair and square.`,
    `So close! Rematch soon, ${player}.`,
    `You're faster than you look, ${player}. I'll get you next time.`,
    `Good race, ${player}. Next time I'm winning.`,
  ], { player: playerName || "friend" });
}

export function hideSeekIntroLine(companion, role) {
  if (role === "seeker") {
    return pickLine(companion, [
      "Hide and seek! I'll count to ten. Ready or not, here I come!",
      "Okay, you hide. I'll count. One... two... three...",
      "Hide! I'll give you a head start. Counting now!",
    ]);
  }
  return pickLine(companion, [
    "You're it! I'm hiding — count to ten and come find me!",
    "Try to find me! I'll pick a good spot.",
    "I'm hiding! No peeking until you've counted.",
  ]);
}

export function hideSeekFoundLine(companion, companionWasFound) {
  if (companionWasFound) {
    return pickLine(companion, [
      "You found me! Took you long enough.",
      "Aha, you got me. Good eyes!",
      "Okay, okay, you win. That was a good spot too.",
    ]);
  }
  return pickLine(companion, [
    "Found you! I knew I saw something move.",
    "Gotcha! You picked a decent spot, though.",
    "There you are! I win this round.",
  ]);
}

export function hideSeekGiveUpLine(companion, role) {
  if (role === "seeker") {
    return pickLine(companion, [
      "I give up — you win this one. Where were you?",
      "No luck finding you. Fine, you win!",
      "You're too good at hiding. I'll admit it.",
    ]);
  }
  return pickLine(companion, [
    "You couldn't find me! Still got it.",
    "I win! You walked right past me, you know.",
    "Safe and sound. That was a good game.",
  ]);
}

export function expeditionStartLine(companion, playerName) {
  return pickLine(companion, [
    `Come on, ${player}. Let's see what's out there. I'll keep an eye out.`,
    `Expedition time, ${player}? I'll bring the torches and watch your back.`,
    `Lead the way, ${player}. I've got torches and eyes open.`,
  ], { player: playerName || "friend" });
}

export function expeditionLine(companion) {
  return pickLine(companion, [
    "Light over here. Can't be too careful in the dark.",
    "Keeping my eyes peeled. Nothing sneaking up on us.",
    "Not a bad place to wander. What's around the next bend?",
  ]);
}

export function goalLine(companion, goal) {
  const text = typeof goal === "string" ? goal : goal && goal.text ? String(goal.text) : "";
  if (!text) {
    return pickLine(companion, [
      "No big goal right now. I sort of make it up as I go.",
      "Nothing set in stone yet. I usually find something to aim for before long.",
    ]);
  }
  return pickLine(companion, [
    `My goal right now? To ${text}.`,
    `I've decided I want to ${text}.`,
    `Lately I've been set on one thing: I want to ${text}.`,
  ]);
}

export function goalDoneLine(companion, goal) {
  const text = typeof goal === "string" ? goal : goal && goal.text ? String(goal.text) : "";
  if (!text) {
    return pickLine(companion, [
      "I did it! Whatever it was, I did it.",
      "Finally finished something I've been meaning to do.",
    ]);
  }
  return pickLine(companion, [
    `I did it — I managed to ${text}! That's been on my mind a while.`,
    `Finally: ${text}. I feel pretty good about that.`,
    `Done at last — ${text}. Onto the next thing.`,
  ]);
}


