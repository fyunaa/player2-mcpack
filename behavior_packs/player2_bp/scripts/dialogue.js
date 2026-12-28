// Everything Player 2 says. Lines are assembled from context (activity, mood,
// memory, traits, time of day) and a short recent-line history so the same line
// does not come up twice in a row.

import { world } from "@minecraft/server";
import { COLORS } from "./config.js";
import { flavorOf, traitOf } from "./personality.js";
import {
  clamp,
  dist3,
  friendlyName,
  getHealthInfo,
  pickRandom,
} from "./util.js";

function format(line, vars) {
  return String(line).replace(/\{(\w+)\}/g, (match, key) =>
    key in vars ? String(vars[key]) : match
  );
}

/**
 * Choose a line that is not in the companion's recent history, remember it, and
 * fill in placeholders. Falls back to clearing just the matching pool if every
 * line has been used recently.
 */
export function pickLine(companion, lines, vars = {}) {
  if (!Array.isArray(lines) || lines.length === 0) return "";
  const recent = companion.recentLines || (companion.recentLines = []);
  let available = lines.filter((line) => !recent.includes(line));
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
  if (typeof companion.markDirty === "function") companion.markDirty("state");
  return format(chosen, vars);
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
export function sayBroadcast(companion, line) {
  if (!line) return "";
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

export function sayGreeting(companion, player, snap) {
  const line = pickLine(companion, pickGreetingPool(companion, snap), {
    player: player && player.name ? player.name : "friend",
  });
  return sayBroadcast(companion, line);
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
