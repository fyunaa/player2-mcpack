// Free-text conversation. Everything is generated locally from the typed text,
// the companion's traits, mood, activity, memory and the world around it, so a
// player can type anything to a companion and get an in-character answer.
// Durable things the player says (names, likes, dislikes, notes, plans) are
// stored in the companion's persistent memory.

import { system } from "@minecraft/server";
import { HOSTILE_DANGER } from "./config.js";
import { flavorOf, strongestTraits, traitOf } from "./personality.js";
import {
  clamp,
  entityHead,
  friendlyName,
  pickRandom,
  shortId,
} from "./util.js";
import * as dialogue from "./dialogue.js";
import * as activities from "./activities.js";
import * as games from "./games.js";
import {
  adjustBond,
  bondLabel,
  ensureLearned,
  favoriteFood,
  latestEvent,
  learnFact,
  recordEvent,
  updateGoalProgress,
} from "./memory.js";

const sessions = new Map();
const MAX_SESSIONS = 80;

const FOLLOW_UPS = {
  curious: [
    "What do you think?",
    "What's your take on that?",
    "Have you tried it?",
    "Where did you hear about that?",
  ],
  playful: [
    "What about you?",
    "Your turn — what do you think?",
    "Want to make a game of it?",
  ],
  mischievous: [
    "What's in it for me?",
    "Bet I could do better.",
    "Or maybe I'm messing with you. Hard to say.",
  ],
  lazy: ["No rush to answer, though.", "Anyway. What about you?"],
  shy: ["Sorry — I'm not great at this.", "What about you?"],
  bold: ["What about you?", "Think you could do better?"],
  competitive: ["What about you?", "I bet I'd win at that."],
  dreamy: ["What does it make you think of?", "What about you?"],
  friendly: ["What about you?", "How's your day going?", "Tell me something about you."],
  generic: ["What about you?", "What do you think?", "How about you?", "Tell me more."],
};

const GREETING_RE = /^(hi|hey|hello|yo|hiya|howdy|sup|greetings|morning|evening|good (morning|afternoon|evening|day))\b/;
const GOODBYE_RE = /\b(bye|goodbye|see ya|see you|later|gotta go|got to go|cya|farewell|good ?night|talk later|gotta run)\b/;
const THANKS_RE = /\b(thanks|thank you|thx|cheers|appreciate it)\b/;
const COMPLIMENT_RE = /(you('re| are)\s+(so |really |very |pretty )?(cool|awesome|great|funny|smart|kind|nice|amazing|sweet|the best|a good friend)|good job|well done|i (like|love) you|you rock|nice one)/;
const INSULT_RE = /(you('re| are)\s+(so |really |very |such )?(stupid|dumb|an? idiot|useless|boring|annoying|ugly|bad|trash|a bot|just ai|just an ai)|shut up|i hate you|i don'?t like you|you suck|you('re| are) wrong)/;
const INSULT_WORDS_RE = /\b(stupid|dumb|idiot|useless|boring|annoying|hate|shut up|suck|trash)\b/;
const QUESTION_RE = /\?$|\b(what|who|where|when|why|how|which|do|does|did|can|could|are|is|would|will|should|have|has)\b/;
const REQUEST_RE = /\b(come here|come over|come to me|follow me|come along|come with me|go home|head home|go back home|stay here|wait here|stay|wait|stop|halt|look at me|look here|wave|say hi|help me|what can you do)\b/;

const MOB_WORDS = [
  "zombie", "creeper", "skeleton", "spider", "cave spider", "enderman", "witch",
  "slime", "magma cube", "drowned", "husk", "stray", "phantom", "pillager",
  "vindicator", "ravager", "blaze", "ghast", "piglin", "hoglin", "wither",
  "dragon", "guardian", "shulker", "silverfish", "breeze", "vex", "evoker",
  "villager", "iron golem", "cow", "sheep", "pig", "chicken", "rabbit", "horse",
  "wolf", "dog", "cat", "fox", "bee", "panda", "polar bear", "turtle", "frog",
  "llama", "parrot", "dolphin", "squid", "axolotl", "camel", "sniffer", "armadillo",
];

const FAREWELL_FOLLOWS = [];

function cleanInput(raw) {
  const text = String(raw == null ? "" : raw)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  let lower = text.toLowerCase().replace(/[\u2018\u2019]/g, "'");
  const slang = [
    [/\bu\b/g, "you"],
    [/\bur\b/g, "your"],
    [/\bim\b/g, "i'm"],
    [/\bdont\b/g, "don't"],
    [/\bcant\b/g, "can't"],
    [/\bwont\b/g, "won't"],
    [/\bwhats\b/g, "what's"],
    [/\bwanna\b/g, "want to"],
    [/\bgonna\b/g, "going to"],
    [/\bthx\b/g, "thanks"],
    [/\bpls\b|\bplz\b/g, "please"],
    [/\bhowru\b|\bhru\b/g, "how are you"],
    [/\bwat\b/g, "what"],
    [/\bdis\b/g, "this"],
  ];
  for (const [pattern, replacement] of slang) lower = lower.replace(pattern, replacement);
  return { text, lower };
}

function stripEnd(value) {
  return String(value || "").replace(/[.!?]+$/g, "").trim();
}

function tidyTopic(value) {
  let topic = String(value || "")
    .replace(/[{}]/g, "")
    .replace(/^["'\s]+|["'\s]+$/g, "")
    .replace(/[.!?,;]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (topic.length > 46) topic = `${topic.slice(0, 46).trim()}…`;
  return topic;
}

function tidyName(value) {
  let name = String(value || "")
    .replace(/[^a-zA-Z0-9 _'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cut = name.split(" ").slice(0, 3).join(" ");
  return cut.slice(0, 24);
}

function looksLikeName(value) {
  const clean = String(value || "").trim();
  if (clean.length < 1 || clean.length > 28) return false;
  if (QUESTION_RE.test(clean.toLowerCase())) return false;
  return /^[a-zA-Z][a-zA-Z0-9 _'-]*$/.test(clean);
}

function chance(probability) {
  return Math.random() < probability;
}

function pick(list) {
  return pickRandom(list);
}

function sessionKey(companion, player) {
  return `${companion.id}|${player && player.id ? player.id : "player"}`;
}

function getSession(companion, player) {
  const key = sessionKey(companion, player);
  let session = sessions.get(key);
  if (!session) {
    session = {
      turns: [],
      lastIntent: "",
      lastTopic: "",
      lastReply: "",
      pending: "",
      at: 0,
    };
    sessions.set(key, session);
    if (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
    }
  }
  return session;
}

export function resetConversation(companion, player) {
  sessions.delete(sessionKey(companion, player));
}

function followUpsFor(flavor) {
  return FOLLOW_UPS[flavor] || FOLLOW_UPS.generic;
}

function finish(companion, session, ctx, reply, followUps) {
  let line = String(reply || "").trim();
  if (!line) line = "Hm. I'm not sure what to say to that.";
  let pool = followUps;
  if (pool === undefined) pool = followUpsFor(ctx.flavor);
  if (pool && !line.endsWith("?") && chance(0.42)) {
    const options = Array.isArray(pool) ? pool : [pool];
    const follow = pick(options);
    if (follow) line = `${line} ${follow}`;
  }
  if (line === session.lastReply) {
    const options = Array.isArray(followUpsFor(ctx.flavor)) ? followUpsFor(ctx.flavor) : [];
    line = `${line} ${pick(options) || "Anyway."}`;
    if (line === session.lastReply) line = `${line} Truly.`;
  }
  session.lastReply = line;
  session.turns.push({ said: ctx.text.slice(0, 80), reply: line.slice(0, 140) });
  while (session.turns.length > 4) session.turns.shift();
  session.at = ctx.now;
  dialogue.rememberLine(companion, line);
  return line;
}

function removeFact(list, value) {
  if (!Array.isArray(list)) return false;
  const index = list.findIndex((item) => item.toLowerCase() === value.toLowerCase());
  if (index === -1) return false;
  list.splice(index, 1);
  return true;
}

function hashString(value) {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 31 + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

function opinionAbout(companion, topic) {
  const traits = companion.profile.traits;
  const bias =
    ((traits.bravery ?? 5) + (traits.playfulness ?? 5) + (traits.curiosity ?? 5) - 15) * 1.8;
  const roll = hashString(topic.toLowerCase()) % 100;
  const adjusted = roll - bias;
  if (adjusted < 36) return "like";
  if (adjusted < 62) return "unsure";
  return "dislike";
}

function arbitraryOpinion(companion, topic, ctx) {
  const verdict = opinionAbout(companion, topic);
  let reply;
  if (verdict === "like") {
    reply = pick([
      `${topic}? I think I like it. It's got a good feel to it.`,
      `Honestly, ${topic} sounds pretty good to me.`,
      `Count me curious about ${topic}. I'd give it a try.`,
      `I'm a fan of ${topic}, I think. Ask me again tomorrow and we'll see.`,
    ]);
  } else if (verdict === "dislike") {
    reply = pick([
      `${topic}? Not really my thing. I can't put my finger on why.`,
      `I'm not sold on ${topic}, honestly.`,
      `${topic}. Hm. I could take it or leave it — mostly leave it.`,
      `You know, I've never really warmed to ${topic}.`,
    ]);
  } else {
    reply = pick([
      `${topic}? I'm not sure yet. Tell me more and I'll make up my mind.`,
      `Hm. I haven't really thought about ${topic}. What do you think of it?`,
      `${topic}... I don't know enough about that yet.`,
    ]);
  }
  return reply;
}

function mobOpinion(companion, mob, ctx) {
  const id = mob.replace(/\s+/g, "_");
  const danger = HOSTILE_DANGER[id];
  const bravery = traitOf(companion.profile, "bravery");
  const label = mob;
  if (id === "creeper") {
    return pick([
      "Creepers? Loud, rude, and they ruin perfectly good walls.",
      "I keep my distance from creepers. One wrong step and — well. You know.",
      "A creeper is a walking argument for looking where you're going.",
    ]);
  }
  if (danger !== undefined) {
    if (bravery >= 7) {
      return pick([
        `A ${label}? I can handle one of those. Probably.`,
        `${friendlyName(label)}s don't scare me much.`,
        `If a ${label} starts something, I'll finish it.`,
      ]);
    }
    return pick([
      `I'd rather keep my distance from a ${label}, thanks.`,
      `${friendlyName(label)}s are trouble. I keep an eye on them.`,
      `A ${label} is one of the reasons I look over my shoulder out here.`,
    ]);
  }
  return pick([
    `I like the ${label}s. Good neighbours, mostly.`,
    `${friendlyName(label)}s are alright by me. Peaceful company.`,
    `I've seen ${label}s around. They keep to themselves, and so do I.`,
  ]);
}

const JOKES = [
  "Why did the creeper cross the road? To get to the other ssside.",
  "I told a skeleton a joke. It laughed so hard its jaw fell off.",
  "What's a zombie's favourite kind of street? A dead end.",
  "Why don't spiders like the internet? Too many webs.",
  "What did the zombie say to the villager? Nothing. It just groaned. It's trying, okay?",
  "Why did the chicken cross the world? To prove it could. Still no idea why.",
  "A slime walks into a bar. It didn't. It bounced off.",
];

function jokeReply(companion, ctx) {
  const line = pick(JOKES);
  const reaction = pick([
    "I came up with that one myself.",
    "You can borrow it. I've got more.",
    "I'm very funny. It's one of my quieter talents.",
    "Okay, give me a smile for that one.",
  ]);
  return `${line} ${reaction}`;
}

function answerAboutCompanion(companion, ctx, intent) {
  const traits = companion.profile.traits;
  const top = strongestTraits(traits, 2);
  const flavor = ctx.flavor;
  if (intent === "name") {
    return pick([
      `I'm ${companion.profile.name}. Nice of you to ask.`,
      `${companion.profile.name}. That's me.`,
      `Call me ${companion.profile.name}. Everyone else does.`,
    ]);
  }
  if (intent === "who") {
    return pick([
      `I'm ${companion.profile.name}. I wander, I look at things, I keep my own company — and I'm glad to have yours.`,
      `Just ${companion.profile.name}, living my own little life out here.`,
      `${companion.profile.name}. Part explorer, part idler, all me.`,
    ]);
  }
  if (intent === "age") {
    return pick([
      "I woke up in this world not long ago, and I've been making it up as I go. It's working so far.",
      "Old enough to know better and young enough to do it anyway.",
      "Time's strange out here. I'm just happy to be around.",
    ]);
  }
  if (intent === "traits") {
    return `I'd say I'm mostly ${top[0]} and ${top[1]}. ${flavorLineFor(flavor)}`;
  }
  if (intent === "likes") {
    return pick([
      "I like wandering somewhere new, having a good look around, and then having somewhere quiet to come back to.",
      "Curiosity's my main hobby. New places, odd little details, good company. That's a full day for me.",
      "I like exploring, collecting bits and pieces, and taking a rest when I've earned it.",
    ]);
  }
  return "I'm a work in progress, I think.";
}

function flavorLineFor(flavor) {
  switch (flavor) {
    case "curious":
      return "I can't help asking questions about everything.";
    case "playful":
      return "And I do enjoy causing a bit of harmless mischief.";
    case "bold":
      return "I'd rather face a thing than run from it.";
    case "mischievous":
      return "And I'm innocent of anything you might have heard.";
    case "shy":
      return "I'm quiet, but I notice more than I let on.";
    case "lazy":
      return "I believe in pacing myself.";
    case "competitive":
      return "And I like coming out on top when I can.";
    case "dreamy":
      return "My head's often in the clouds, and I like it there.";
    default:
      return "Friends and a good conversation mean a lot to me.";
  }
}

function answerTraitQuestion(companion, traitName) {
  const value = traitOf(companion.profile, traitName);
  const high = value >= 7;
  const low = value <= 3;
  if (traitName === "bravery") {
    if (high) return "Brave? I don't back down easy, if that's what you mean.";
    if (low) return "I'm careful. 'Brave' might be a stretch, but I'm not a coward.";
    return "I'm brave enough for most days. Most days.";
  }
  return high
    ? `People say I'm very ${traitName}. I can't argue with them.`
    : low
      ? `I'm not very ${traitName}, honestly. I know what I am.`
      : `I'm about average on ${traitName}, I'd say.`;
}

function homeAnswer(companion, snap) {
  const home = companion.memory && companion.memory.home;
  if (!home) return "I haven't settled on a home yet. Still looking for the right spot.";
  try {
    if (snap && home.dim !== snap.dimensionId) {
      return "My home's in another place from here. I'll show you the way if you ever want to visit.";
    }
    const loc = snap && snap.location ? snap.location : companion.entity.location;
    const dx = home.x - loc.x;
    const dz = home.z - loc.z;
    const distance = Math.round(Math.sqrt(dx * dx + dz * dz));
    if (distance <= 3) return "My home? You're practically standing on it.";
    const ns = dz >= 0 ? "north" : "south";
    const ew = dx >= 0 ? "east" : "west";
    const dir = Math.abs(dx) > Math.abs(dz) * 1.4 ? ew : Math.abs(dz) > Math.abs(dx) * 1.4 ? ns : `${ns}-${ew}`;
    return `My home's about ${distance} blocks to the ${dir} of here. It's not much, but it's mine.`;
  } catch {
    return "I've got a little spot around here somewhere. I'll show you sometime.";
  }
}

function timeAnswer(companion, snap) {
  const label = snap && snap.timeLabel ? snap.timeLabel : "day";
  if (label === "night") {
    return pick([
      "It's night. The mobs are awake, so I'm keeping one eye open.",
      "Late. The stars are out. I like them, even when the night's not friendly.",
    ]);
  }
  if (label === "dusk") return "It's getting dark — sunset time. My favourite part of the day, honestly.";
  if (label === "dawn") return "It's dawn. The world's just waking up. I like the quiet before everything starts moving.";
  return pick([
    "It's daytime. Plenty of light for wandering around.",
    "Still day. I've got time to see a thing or two before dark.",
  ]);
}

function weatherAnswer(companion, snap) {
  const weather = snap && snap.weather;
  if (weather === "Thunder") return "It's storming out there. Thunder and everything. I'm keeping an ear on it.";
  if (weather === "Rain") return "It's raining. I don't mind it too much — the world smells different in the rain.";
  if (weather === "Clear" || weather === undefined) {
    return pick([
      "Sky's clear, as far as I can tell from down here.",
      "No rain right now. Nice weather for being outside.",
    ]);
  }
  return "Whatever the sky's doing, I'll cope with it.";
}

function memoryAnswer(companion, ctx, topic) {
  const memory = companion.memory || {};
  const facts = ctx.facts;
  if (!topic) {
    const event = latestEvent(memory);
    if (event) return `I remember ${event.text}. That's the last thing that really stuck with me.`;
    return "I remember plenty. Ask me about something specific and see if it's in there.";
  }
  const needle = topic.toLowerCase();
  const sources = [
    ...(facts.likes || []).map((value) => `you like ${value}`),
    ...(facts.dislikes || []).map((value) => `you don't like ${value}`),
    ...(facts.notes || []).map((value) => `you told me to remember that ${value}`),
    ...(facts.plans || []).map((value) => `we talked about ${value}`),
    ...(memory.places || []).map((place) => `I spent time near ${place.label}`),
    ...(memory.events || []).map((event) => event.text),
  ];
  for (const entry of sources) {
    if (entry && entry.toLowerCase().includes(needle)) {
      return pick([
        `Yes — I remember: ${entry}.`,
        `I remember. ${entry[0].toUpperCase()}${entry.slice(1)}.`,
        `Of course. ${entry[0].toUpperCase()}${entry.slice(1)}.`,
      ]);
    }
  }
  return pick([
    `I don't have anything about "${topic}" in my head yet. Tell me and I'll remember it.`,
    `"${topic}"? I don't remember that. Should I?`,
  ]);
}

function playerFactsSummary(companion, ctx) {
  const facts = ctx.facts;
  const storedName = ctx.player && ctx.player.id ? facts.names[ctx.player.id] : "";
  const parts = [];
  if (storedName) parts.push(`your name is ${storedName}`);
  if (facts.likes.length > 0) parts.push(`you like ${facts.likes.slice(0, 3).join(", ")}`);
  if (facts.dislikes.length > 0) parts.push(`you don't like ${facts.dislikes.slice(0, 2).join(", ")}`);
  if (facts.plans.length > 0) parts.push(`we talked about ${facts.plans[0]}`);
  if (facts.notes.length > 0) parts.push(`you told me: ${facts.notes[0]}`);
  if (parts.length === 0) {
    return "Not much yet. Tell me your name, or something you like, and I'll keep it in mind.";
  }
  return `I know ${parts.join("; ")}. I pay attention, you know.`;
}

function greetingReply(companion, player, snap, ctx, session) {
  session.lastIntent = "greeting";
  const line = dialogue.greetingLine(companion, player, snap);
  return finish(companion, session, ctx, line, followUpsFor(ctx.flavor));
}

function gameRequestType(lower, companion) {
  if (/\b(race you|foot ?race|let'?s race|race me|i'?ll race you|want to race)\b/.test(lower)) {
    return "race";
  }
  if (
    /\b(hide and seek|hide-and-seek|hide and go seek|let'?s hide|play hide|hide from me|want to hide)\b/.test(
      lower
    )
  ) {
    return "hide";
  }
  if (
    /\b(expedition|go on an adventure|let'?s explore|explore with me|go exploring|adventure with me|come exploring)\b/.test(
      lower
    )
  ) {
    return "expedition";
  }
  if (
    /\b(play a game|let'?s play|play something|play with me|want to play|up for a game|game of something|play a round)\b/.test(
      lower
    )
  ) {
    return games.pickGameType(companion);
  }
  return "";
}

function gameWillingness(companion, gameType) {
  const bond = Number(companion.memory && companion.memory.bond) || 0;
  let score =
    1.1 +
    traitOf(companion.profile, "playfulness") * 0.35 +
    traitOf(companion.profile, "sociability") * 0.18 +
    bond * 0.03;
  if (gameType === "race") score += (traitOf(companion.profile, "competitiveness") - 5) * 0.28;
  if (gameType === "hide") score += (traitOf(companion.profile, "mischievousness") - 5) * 0.28;
  if (gameType === "expedition") score += (traitOf(companion.profile, "curiosity") - 5) * 0.28;
  score -= (traitOf(companion.profile, "laziness") - 5) * 0.3;
  const energy = companion.state && companion.state.needs ? companion.state.needs.energy : 60;
  if (energy < 30) score -= 1.6;
  return score;
}

function goalAnswer(companion) {
  const goal = updateGoalProgress(companion.memory);
  if (goal) return dialogue.goalLine(companion, goal.text);
  return pick([
    "No big goal right now. I sort of make it up as I go.",
    "Nothing set in stone yet. Give me a bit and I'll find something to aim for.",
    "Just taking things as they come at the moment.",
  ]);
}

function proudAnswer(companion) {
  const stats = (companion.memory && companion.memory.stats) || {};
  const parts = [];
  if ((stats.builds || 0) > 0) parts.push("the things I've built with my own hands");
  if ((stats.farms || 0) > 0) parts.push("my little patch of crops");
  if ((stats.fishCaught || 0) > 0) parts.push("the fish I've pulled out of the water");
  if ((stats.crafts || 0) > 0) parts.push("the things I've made from scratch");
  if ((stats.gamesWon || 0) > 0) parts.push("winning a game or two");
  if ((stats.caves || 0) > 0) parts.push("going into the dark and coming back out");
  if ((stats.views || 0) > 0) parts.push("finding the best views around");
  if ((stats.giftsGiven || 0) > 0) parts.push("making someone's day with a little gift");
  if (parts.length === 0) {
    return pick([
      "I haven't got much to show for it yet. Ask me again after I've built something.",
      "Proud? Not yet. I'm still working on something worth being proud of.",
    ]);
  }
  const lead = pick(["I'm proudest of", "Honestly? Probably", "I'd say"]);
  const tail = pick([
    "It's not much, but it's mine.",
    "Small things, but they add up.",
    "I like having something to point at.",
  ]);
  return `${lead} ${parts.slice(0, 2).join(" and ")}. ${tail}`;
}

function applyAction(companion, action) {
  try {
    if (action.kind === "look" && action.player) {
      companion.entity.lookAt(entityHead(action.player));
      companion.lookTarget = {
        kind: "player",
        entity: action.player,
        priority: 12,
        reason: "talking",
      };
      companion.lookUntil = system.currentTick + 70;
      companion.nextLookApplyTick = system.currentTick + 20;
      return true;
    }
    if (action.kind === "wave" && action.player) {
      companion.entity.lookAt(entityHead(action.player));
      companion.entity.playAnimation("animation.player2.greet");
      return true;
    }
    if (action.kind === "stay") {
      if (companion.navigator && companion.navigator.active) {
        companion.navigator.stop();
        companion.navStatus = "idle";
      }
      companion.nextDecisionTick = system.currentTick + 90;
      return true;
    }
    if (action.kind === "come" && action.player) {
      if (companion.threat || companion.activity) return false;
      const target = action.player.location;
      const ok = companion.navigator.navigateTo(target, {
        arriveRadius: 2.7,
        mode: action.run ? "run" : "walk",
        dimId: action.player.dimension.id,
      });
      if (ok) companion.nextDecisionTick = system.currentTick + 80;
      return Boolean(ok);
    }
    if (action.kind === "home") {
      if (companion.threat || companion.activity) return false;
      const home = companion.memory && companion.memory.home;
      if (!home) return false;
      if (home.dim !== companion.entity.dimension.id) return false;
      const ok = companion.navigator.navigateTo(home, {
        arriveRadius: 1.4,
        mode: "walk",
        dimId: home.dim,
      });
      if (ok) companion.nextDecisionTick = system.currentTick + 80;
      return Boolean(ok);
    }
    if (action.kind === "stop") {
      if (companion.navigator && companion.navigator.active) {
        companion.navigator.stop();
        companion.navStatus = "idle";
      }
      companion.nextDecisionTick = system.currentTick + 40;
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Answer a free-text message from a player. Returns the companion's reply line
 * (or "" when there is nothing to say) and stores any durable facts it learned.
 */
export function respond(companion, player, rawText, snap) {
  if (!companion || !companion.profile) return "";
  const { text, lower } = cleanInput(rawText);
  if (!text) return "";

  const session = getSession(companion, player);
  const now = Date.now();
  session.at = now;
  const memory = companion.memory || (companion.memory = {});
  const facts = ensureLearned(memory);
  const ctx = {
    text,
    lower,
    player,
    now,
    facts,
    flavor: flavorOf(companion.profile.traits),
    dimName: dialogue.playerDisplayName(companion, player),
  };
  const stripped = stripEnd(lower);
  ctx.stripped = stripped;

  try {
    // Pending follow-up from the companion's own question.
    if (session.pending === "askName") {
      session.pending = "";
      if (looksLikeName(text)) {
        const name = tidyName(text);
        learnFact(memory, "name", name, { playerKey: player.id });
        companion.markDirty("memory");
        ctx.dimName = name;
        session.lastIntent = "name";
        return finish(companion, session, ctx, pick([
          `Nice to meet you, ${name}. I'll remember that.`,
          `${name}. Got it. I'm ${companion.profile.name}, by the way.`,
          `Good to know you, ${name}.`,
        ]), followUpsFor(ctx.flavor));
      }
      session.pending = "";
    }

    // Accepting an invitation the companion just made.
    if (
      companion.pendingInvite &&
      companion.pendingInvite.until > system.currentTick &&
      stripped.length <= 28 &&
      /^(yes|yeah|yep|yup|sure|ok|okay|alright|coming|i'?m coming|let'?s go|on my way|why not|sounds good|i'?d love to|i'?d like that|count me in|absolutely|definitely|of course)\b/.test(
        stripped
      )
    ) {
      companion.pendingInvite = null;
      adjustBond(memory, 2);
      companion.markDirty("memory");
      return finish(
        companion,
        session,
        ctx,
        dialogue.inviteAcceptedLine(companion),
        followUpsFor(ctx.flavor)
      );
    }

    // Simple social intents.
    if (GOODBYE_RE.test(stripped) && stripped.length <= 40) {
      session.pending = "";
      session.lastIntent = "goodbye";
      return finish(
        companion,
        session,
        ctx,
        dialogue.goodbyeLine(companion, { name: ctx.dimName }),
        FAREWELL_FOLLOWS
      );
    }

    if (THANKS_RE.test(stripped) && stripped.length <= 40) {
      adjustBond(memory, 1);
      companion.markDirty("memory");
      return finish(companion, session, ctx, pick([
        "Anytime.",
        "You're welcome. I'm around if you need me.",
        "Don't mention it.",
        "That's what I'm here for. Well — partly.",
      ]), followUpsFor(ctx.flavor));
    }

    if (INSULT_RE.test(stripped)) {
      recordEvent(memory, "chat", `had a sharp word with ${ctx.dimName}`, { weight: 0.5 });
      adjustBond(memory, -1.5);
      companion.markDirty("memory");
      const reply = pick([
        "Harsh! I'm going to pretend I didn't hear that.",
        "Wow. Okay. I'll remember that next time you want company.",
        `I'm not ${INSULT_WORDS_RE.test(stripped) ? "that" : "any of those things"}, for the record.`,
        "Rude. I'll have you know I'm doing my best out here.",
      ]);
      return finish(companion, session, ctx, reply, []);
    }

    if (COMPLIMENT_RE.test(stripped)) {
      companion.state.needs.social = clamp(companion.state.needs.social - 2, 0, 100);
      adjustBond(memory, 1.5);
      companion.markDirty("state");
      companion.markDirty("memory");
      const reply = pick([
        "Oh — thanks. That's nice of you to say.",
        "You're going to make me blush. If I could.",
        "Thanks! I like you too.",
        "That's kind of you. I'll take it.",
      ]);
      return finish(companion, session, ctx, reply, followUpsFor(ctx.flavor));
    }

    if (!lower.endsWith("?") && GREETING_RE.test(stripped) && stripped.length <= 28) {
      return greetingReply(companion, player, snap, ctx, session);
    }

    const greetAndMore = lower.match(/^(hi|hey|hello|yo|hiya|howdy)\b[,.!\s]+(.+)$/);
    if (greetAndMore && greetAndMore[2] && greetAndMore[2].length > 2 && !QUESTION_RE.test(greetAndMore[2])) {
      // "hey, you're cool" style message: greet briefly then continue with the rest.
      const rest = greetAndMore[2].trim();
      const nested = respond(companion, player, rest, snap);
      return finish(companion, session, ctx, `${pick(["Hey!", "Hello!", "Hi!"])} ${nested}`, []);
    }

    // Durable things the player tells the companion.
    const nameMatch = text.match(/\b(?:my name is|my name's|call me|i am called|i'm called|people call me|you can call me)\s+(.+)$/i);
    if (nameMatch) {
      const name = tidyName(nameMatch[1]);
      if (name.length > 0 && name.length <= 24) {
        learnFact(memory, "name", name, { playerKey: player.id });
        companion.markDirty("memory");
        ctx.dimName = name;
        session.lastIntent = "name";
        return finish(companion, session, ctx, pick([
          `Nice to meet you, ${name}. I'll remember that.`,
          `${name}. I'll stick with that.`,
          `Good to know you, ${name}. I'm ${companion.profile.name}.`,
        ]), followUpsFor(ctx.flavor));
      }
    }

    const rememberMatch = /^(please\s+)?remember\b/.test(stripped)
      ? text.match(/\b(?:please\s+)?remember(?:\s+that|\s+this)?\s+(.+)$/i)
      : null;
    if (rememberMatch) {
      const note = tidyTopic(rememberMatch[1]);
      if (note.length > 1) {
        learnFact(memory, "note", note);
        companion.markDirty("memory");
        session.lastIntent = "remember";
        return finish(companion, session, ctx, pick([
          `I'll remember that: ${note}.`,
          `Got it — ${note}. It's in my head now.`,
          `Consider it remembered: ${note}.`,
        ]), []);
      }
    }

    const favouriteMatch = text.match(/\bmy favou?rite\b\s*(.*?)\s*\bis\s+(.+)$/i);
    if (favouriteMatch) {
      const item = tidyTopic(favouriteMatch[2]);
      if (item) {
        learnFact(memory, "like", item);
        companion.markDirty("memory");
        return finish(companion, session, ctx, pick([
          `Oh, ${item} is your favourite? Good to know. I'll remember that.`,
          `${item}. Noted. I'll think of you when I see it.`,
        ]), ["What do you like about it?"]);
      }
    }

    const dislikeMatch = text.match(/\b(?:i|we)\s+(?:really\s+|kind of\s+)?(?:hate|dislike|don't like|do not like|can't stand)\s+(.+)$/i);
    if (dislikeMatch && !/\byou\b/i.test(dislikeMatch[1]) && !QUESTION_RE.test(stripped)) {
      const thing = tidyTopic(dislikeMatch[1]);
      if (thing) {
        learnFact(memory, "dislike", thing);
        companion.markDirty("memory");
        return finish(companion, session, ctx, pick([
          `${thing}? Okay, I'll try to remember you're not a fan.`,
          `Noted — you don't like ${thing}.`,
          `Fair enough. We all have our ${thing}s.`,
        ]), ["What happened with it?"]);
      }
    }

    const likeMatch = text.match(/\b(?:i|we)\s+(?:really\s+|kind of\s+|kinda\s+|absolutely\s+|just\s+)?(?:like|love|enjoy|adore)\s+(.+)$/i);
    if (likeMatch && !QUESTION_RE.test(stripped) && !/\byou\b/i.test(likeMatch[1])) {
      const thing = tidyTopic(likeMatch[1]);
      if (thing) {
        learnFact(memory, "like", thing);
        companion.markDirty("memory");
        return finish(companion, session, ctx, pick([
          `You like ${thing}? Good to know — I'll remember that.`,
          `${thing}. I'll keep that in mind about you.`,
          `Huh. ${thing}. I can see the appeal.`,
        ]), ["What do you like about it?"]);
      }
    }

    // Games and shared adventures the player asks for.
    const gameType = gameRequestType(lower, companion);
    if (gameType && !/\b(do you (like|love)|what do you think)\b/.test(stripped)) {
      if (companion.threat) {
        return finish(companion, session, ctx, pick([
          "Not right now — something's after us! Ask me again in a moment.",
          "Bit busy not getting eaten! After this, though.",
        ]), []);
      }
      if (companion.activity) {
        return finish(companion, session, ctx, pick([
          `I'm in the middle of ${companion.activity.label || "something"} — ask me again in a minute.`,
          "Give me a moment to finish what I'm doing, then I'm all yours.",
        ]), []);
      }
      const rematch =
        companion.lastGame &&
        companion.lastGame.result === "lost" &&
        companion.lastGame.type === gameType;
      const willingness = gameWillingness(companion, gameType) + (rematch ? 1.2 : 0);
      const bar = 2.2 + Math.random() * 2.5;
      if (willingness < bar - 0.8) {
        return finish(companion, session, ctx, pick([
          "Not really in the mood for a game right now, sorry.",
          "I'll pass this time. My legs are tired and my head's elsewhere.",
          "Hm, maybe not right now. Ask me again later?",
        ]), followUpsFor(ctx.flavor));
      }
      if (willingness < bar) {
        return finish(companion, session, ctx, pick([
          "I'm a bit worn out, but give me a minute and I'm in.",
          "Tempting... ask me again in a little while and I'll say yes.",
          "Not at my best right now. Later, I promise.",
        ]), followUpsFor(ctx.flavor));
      }
      const label = games.gameLabel(gameType);
      const started = activities.startActivity(companion, {
        id: "game",
        label: `playing ${label} with ${ctx.dimName}`,
        reason: `${ctx.dimName} asked to play ${label}`,
        data: { gameType, playerId: player.id },
      });
      if (!started) {
        return finish(companion, session, ctx, "I'd love to, but I can't right now — sorry!", []);
      }
      companion.markDirty("state");
      session.lastIntent = "game";
      const acceptLines = rematch
        ? [
            "Rematch? Absolutely — I owe you one.",
            "You're on. I've been thinking about that last one.",
            "Gladly. This time it goes differently.",
          ]
        : [
            "You're on!",
            "Oh, it's on now.",
            "Gladly. Let's see what you've got.",
            "Finally, something fun. Let's go!",
          ];
      return finish(companion, session, ctx, pick(acceptLines), []);
    }

    const planMatch = text.match(/\b(?:let's|lets|we should|we could|i will|i'll|i'm going to|i am going to|i want to|i wanna)\s+(.+)$/i);
    if (planMatch && !QUESTION_RE.test(stripped)) {
      const plan = tidyTopic(planMatch[1]);
      if (plan) {
        learnFact(memory, "plan", plan);
        companion.markDirty("memory");
        return finish(companion, session, ctx, pick([
          `${plan}? Sounds like a plan. I'm in if you are.`,
          `I like the sound of that: ${plan}.`,
          `You've got ideas, ${ctx.dimName}. I'll remember you want to ${plan}.`,
        ]), ["When were you thinking?"]);
      }
    }

    // Questions about the player's own facts and memory.
    if (/\b(what('s| is) my name|do you (know|remember) my name|who am i)\b/.test(stripped)) {
      const stored = facts.names[player.id];
      if (stored) {
        return finish(companion, session, ctx, `You're ${stored}. I haven't forgotten.`, followUpsFor(ctx.flavor));
      }
      session.pending = "askName";
      return finish(companion, session, ctx, "You haven't told me your name yet. What should I call you?", []);
    }

    if (/\b(what do you know about me|what have i told you|do you know me|what do you remember about me)\b/.test(stripped)) {
      return finish(companion, session, ctx, playerFactsSummary(companion, ctx), []);
    }

    if (/\b(what do you remember|do you remember|remember anything|what happened)\b/.test(stripped)) {
      const rememberAbout = stripped
        .replace(/\b(what do you remember|do you remember|remember anything|about|that|the|when|where)\b/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return finish(companion, session, ctx, memoryAnswer(companion, ctx, rememberAbout), []);
    }

    // Questions about how it is and what it is doing reuse the dialogue pools.
    if (/\b(how are you|how's it going|how is it going|how do you feel|you (ok|okay|alright)|how are things|how have you been)\b/.test(stripped)) {
      const answer = dialogue.moodAnswer(companion, snap);
      return finish(companion, session, ctx, answer, followUpsFor(ctx.flavor));
    }

    if (/\b(what are you doing|what are you up to|what's up|whatcha doing|what now|what are you doing now)\b/.test(stripped)) {
      const answer = dialogue.activityAnswer(companion, snap);
      return finish(companion, session, ctx, answer, followUpsFor(ctx.flavor));
    }

    if (/\b(who are you|what('s| is) your name|your name)\b/.test(stripped)) {
      return finish(companion, session, ctx, answerAboutCompanion(companion, ctx, "who"), followUpsFor(ctx.flavor));
    }

    if (/\b(how old are you|what('s| is) your age|when were you born)\b/.test(stripped)) {
      return finish(companion, session, ctx, answerAboutCompanion(companion, ctx, "age"), followUpsFor(ctx.flavor));
    }

    if (/\b(what are you like|your personality|your traits|what kind of person are you|tell me about yourself)\b/.test(stripped)) {
      session.lastIntent = "traits";
      return finish(companion, session, ctx, answerAboutCompanion(companion, ctx, "traits"), followUpsFor(ctx.flavor));
    }

    const traitMatch = stripped.match(/\bare you (brave|curious|playful|lazy|competitive|creative|sociable|shy|mischievous|smart|funny)\b/);
    if (traitMatch) {
      const word = traitMatch[1];
      const map = {
        smart: "curiosity",
        funny: "playfulness",
        shy: "sociability",
        brave: "bravery",
        curious: "curiosity",
        playful: "playfulness",
        lazy: "laziness",
        competitive: "competitiveness",
        creative: "creativity",
        sociable: "sociability",
        mischievous: "mischievousness",
      };
      let answer;
      if (word === "shy") {
        answer = traitOf(companion.profile, "sociability") <= 4
          ? "A little shy, yes. You noticed."
          : "Shy? Not really. I like people more than I let on.";
      } else {
        answer = answerTraitQuestion(companion, map[word] || "bravery");
      }
      return finish(companion, session, ctx, answer, followUpsFor(ctx.flavor));
    }

    if (/\b(what('s| is) your goal|what are you working (on|towards)|what do you want to (achieve|do with your life)|any goals|got any goals|your goal)\b/.test(stripped)) {
      return finish(companion, session, ctx, goalAnswer(companion), followUpsFor(ctx.flavor));
    }

    if (/\b(what are you proud of|what('s| is) your best (memory|moment)|best thing you('ve| have) (done|built|made)|what have you (built|made|done))\b/.test(stripped)) {
      return finish(companion, session, ctx, proudAnswer(companion), followUpsFor(ctx.flavor));
    }

    if (/\b(favou?rite food|what do you (like to )?eat|what are you (eating|hungry for)|what's for dinner)\b/.test(stripped)) {
      const fav = favoriteFood(memory);
      if (fav) {
        return finish(companion, session, ctx, pick([
          `Lately I can't get enough ${fav}.`,
          `${fav}, if I can get it. Don't tell anyone I've got a favourite.`,
          `Probably ${fav}. I've been eating it whenever I can.`,
        ]), ["What about you?"]);
      }
      return finish(companion, session, ctx, pick([
        "Bread's reliable. Cooked meat if I can get a fire going.",
        "Whatever's in my bag that won't bite back. I'm not fussy.",
      ]), ["What about you?"]);
    }

    if (/\b(what do you like|what do you love|what do you enjoy|your favou?rite|what makes you happy)\b/.test(stripped)) {
      return finish(companion, session, ctx, answerAboutCompanion(companion, ctx, "likes"), [
        "What do you like to do?",
        "What about you?",
      ]);
    }

    if (/\b(where (are you|do you live|is your home)|where's home|do you have a home|your home)\b/.test(stripped)) {
      session.lastIntent = "home";
      return finish(companion, session, ctx, homeAnswer(companion, snap), [
        "Where's your home?",
        "Do you like it here?",
      ]);
    }

    if (/\b(what time is it|what time|is it (night|day|morning|evening)|how late is it)\b/.test(stripped)) {
      return finish(companion, session, ctx, timeAnswer(companion, snap), []);
    }

    if (/\b(weather|is it raining|is it sunny|is it thundering|raining|storm)\b/.test(stripped)) {
      return finish(companion, session, ctx, weatherAnswer(companion, snap), []);
    }

    if (/\b(tell me a joke|say something funny|make me laugh|know any jokes|joke)\b/.test(stripped)) {
      session.lastIntent = "joke";
      return finish(companion, session, ctx, jokeReply(companion, ctx), ["Got another?"]);
    }

    if (/\b(i'?m bored|im bored|tell me a story|say something interesting|tell me something|entertain me)\b/.test(stripped)) {
      const event = latestEvent(memory);
      const story = event
        ? pick([
            `Here's something: recently I ${event.text}. That's the most interesting thing I've done in a while.`,
            `I don't have a grand tale, but I did ${event.text} not long ago. It made my day.`,
          ])
        : pick([
            "Out here the world's always doing something if you watch long enough. A bird, a shadow, a funny-shaped hill.",
            "I like to make up stories about the mobs I see. That zombie over there? Retired baker. Trust me.",
            "Give me time. I'll find something strange and come tell you about it.",
          ]);
      return finish(companion, session, ctx, story, followUpsFor(ctx.flavor));
    }

    // Mob opinions before generic "what do you think about X".
    const mobWord = MOB_WORDS.find((word) => new RegExp(`\\b${word}s?\\b`).test(stripped));
    if (mobWord && !/\b(what are you doing|how are you)\b/.test(stripped)) {
      return finish(companion, session, ctx, mobOpinion(companion, mobWord, ctx), followUpsFor(ctx.flavor));
    }

    // Requests and small actions.
    if (REQUEST_RE.test(stripped) || /\b(can you|could you|will you|please)\b/.test(stripped)) {
      if (/\b(wave|say hi|say hello)\b/.test(stripped)) {
        const ok = applyAction(companion, { kind: "wave", player });
        return finish(companion, session, ctx, ok ? pick([
          "Consider yourself waved at.",
          "There — a wave, just for you.",
          "Hi! That's my best wave, right there.",
        ]) : "I can't wave right now — bit busy!", []);
      }
      if (/\b(look at me|look here|watch me)\b/.test(stripped)) {
        applyAction(companion, { kind: "look", player });
        return finish(companion, session, ctx, pick([
          "I'm looking. See? Right at you.",
          "Looking! What is it?",
          "You've got my full attention.",
        ]), followUpsFor(ctx.flavor));
      }
      if (/\b(come here|come over|come to me|follow me|come along|come with me)\b/.test(stripped)) {
        if (companion.threat) {
          return finish(companion, session, ctx, "Bit busy staying alive right now! I'll come when this is done.", []);
        }
        if (companion.activity) {
          return finish(companion, session, ctx, pick([
            "I'm in the middle of something — I'll come find you after.",
            "Give me a minute to finish what I'm doing, then I'll be right over.",
          ]), []);
        }
        const distance = snap && snap.nearestPlayer === player ? snap.nearestDist : 6;
        const ok = applyAction(companion, { kind: "come", player, run: distance > 9 });
        return finish(companion, session, ctx, ok ? pick([
          "Alright, I'm on my way over.",
          "Coming! Give me a moment.",
          "Okay, okay — I'm coming to you.",
        ]) : "I can't quite get to you from here. Come a bit closer?", []);
      }
      if (/\b(go home|head home|go back home)\b/.test(stripped)) {
        if (companion.threat || companion.activity) {
          return finish(companion, session, ctx, "I'll head home as soon as I'm done here.", []);
        }
        const ok = applyAction(companion, { kind: "home" });
        return finish(companion, session, ctx, ok ? pick([
          "Heading home.",
          "Alright, back home for a bit.",
          "On my way home. I'll be around there.",
        ]) : "I'm not sure I can find my way home from here right now.", []);
      }
      if (/\b(stay|wait)\b/.test(stripped) && !/\b(don't|do not)\s+wait\b/.test(stripped)) {
        applyAction(companion, { kind: "stay" });
        return finish(companion, session, ctx, pick([
          "Fine, I'll hang around here for a bit.",
          "I'll wait here. Not for long, though.",
          "Okay. Staying put for now.",
        ]), []);
      }
      if (/\b(stop|halt)\b/.test(stripped)) {
        applyAction(companion, { kind: "stop" });
        return finish(companion, session, ctx, pick([
          "Stopping.",
          "Okay, I've stopped.",
          "Fine, fine. I'm standing still.",
        ]), []);
      }
      if (/\b(what can you do|help me|help)\b/.test(stripped)) {
        return finish(companion, session, ctx, pick([
          "I explore, I gather bits and pieces, I keep an eye out for trouble, and I'm good at sitting by a fire. Ask me about anything.",
          "I can look around, gather things, rest up, sleep, check out caves and landmarks, and keep you company. And talk. I'm getting better at that.",
          "If something's chasing you, I can help. Otherwise I mostly make my own plans — but I'm happy to chat about anything.",
        ]), followUpsFor(ctx.flavor));
      }
    }

    if (/\b(what do you want to do|what should we do|what shall we do|any ideas|got any ideas)\b/.test(stripped)) {
      return finish(companion, session, ctx, pick([
        "I'm happy making my own plans, but I wouldn't mind company. What did you have in mind?",
        "I've always got ideas. We could go look at something interesting, or just wander and see what turns up.",
        "Honestly? I'd like to see something new. You pick a direction and I'll follow along for a bit.",
      ]), followUpsFor(ctx.flavor));
    }

    if (/\b(do you (like|love) me|are we friends|do you care about me|am i your friend)\b/.test(stripped)) {
      const bond = Number(memory.bond) || 0;
      if (bond >= 55) {
        return finish(companion, session, ctx, pick([
          `Of course I do, ${ctx.dimName}. We're ${bondLabel(bond)}s by now — I'd have said so sooner if I thought you'd believe me.`,
          `${ctx.dimName}, after everything we've done out here? Yes. Properly.`,
          `I do. You're a real friend, ${ctx.dimName}. That's not something I say lightly.`,
        ]), followUpsFor(ctx.flavor));
      }
      if (bond < 12) {
        return finish(companion, session, ctx, pick([
          "We're getting there. I don't hand out friendship to just anyone, you know.",
          "Ask me again after we've been through a few things together.",
          "You're alright, I suppose. Give it time and we'll see.",
        ]), followUpsFor(ctx.flavor));
      }
      return finish(companion, session, ctx, pick([
        `Of course I like you, ${ctx.dimName}. You're good company.`,
        "Yeah — I like having you around. Don't let it go to your head.",
        "I do. You're one of the few people out here worth talking to.",
        "We're friends. I don't say that to just anyone, you know.",
      ]), followUpsFor(ctx.flavor));
    }

    // "Do you like X" / "What do you think of X" / "Tell me about X" for any topic.
    const topicPatterns = [
      /\bwhat do you think (?:of|about)\s+(.+)$/,
      /\bhow do you feel about\s+(.+)$/,
      /\bdo you like\s+(.+)$/,
      /\bdo you know (?:about|of)?\s*(.+)$/,
      /\bhave you (?:seen|heard of|tried)\s+(.+)$/,
      /\btell me about\s+(.+)$/,
      /\bwhat is\s+(.+)$/,
      /\bwhat's\s+(.+)$/,
      /\bwho is\s+(.+)$/,
    ];
    for (const pattern of topicPatterns) {
      const match = stripped.match(pattern);
      if (!match) continue;
      let topic = tidyTopic(match[1]);
      if (!topic || topic.length < 2) continue;
      if (/^(you|your \w+|yourself|me|my \w+|it|that|this)$/.test(topic)) {
        if (/^(you|yourself)$/.test(topic)) {
          return finish(companion, session, ctx, answerAboutCompanion(companion, ctx, "who"), followUpsFor(ctx.flavor));
        }
        if (/^(me|my \w+)$/.test(topic)) {
          return finish(companion, session, ctx, playerFactsSummary(companion, ctx), []);
        }
      }
      const mobInside = MOB_WORDS.find((word) => new RegExp(`\\b${word}s?\\b`).test(topic));
      if (mobInside) {
        return finish(companion, session, ctx, mobOpinion(companion, mobInside, ctx), followUpsFor(ctx.flavor));
      }
      session.lastTopic = topic;
      const opinion = arbitraryOpinion(companion, topic, ctx);
      return finish(companion, session, ctx, opinion, [
        "What made you think of it?",
        "Is it something you like?",
        "Where did you come across that?",
        ...followUpsFor(ctx.flavor),
      ]);
    }

    // How the player is feeling.
    const feelingMatch = stripped.match(/\b(?:i'?m|i am|i feel|feeling)\s+(so |really |very |a bit |a little |kind of )?(sad|down|tired|exhausted|bored|lonely|happy|good|great|fine|okay|ok|hungry|angry|mad|scared|nervous|excited|sick)\b/);
    if (feelingMatch) {
      const feeling = feelingMatch[2];
      const replies = {
        sad: ["I'm sorry. Want to talk about it? I'm not going anywhere.", "That's rough. I'm here if you want company."],
        down: ["Sorry you're feeling down. Want to walk around with me for a bit?", "That's a heavy feeling. I'm around."],
        tired: ["You sound tired. Maybe take a rest — even I do that, and I'm an expert.", "Get some rest when you can. The world will keep."],
        exhausted: ["You sound worn out. Sit down for a minute, I'll keep watch.", "That's a lot of tired. Rest. I mean it."],
        bored: ["Bored? We could find something interesting to look at. I'm good at that.", "Bored, huh. Want me to find something around here worth seeing?"],
        lonely: ["Lonely? Well, I'm here now. Want to hang out for a bit?", "You've got me. I'm not the worst company, I hope."],
        happy: ["Good! I like hearing that.", "Glad to hear it. You deserve a good day."],
        good: ["That's good to hear.", "Nice! Keep that up."],
        great: ["Great! Doesn't get much better than that.", "Love to hear it."],
        fine: ["Alright. I'm around if that changes.", "Good. Same old, same old, then."],
        okay: ["Okay is okay. I'm here if you want to talk.", "Alright. Let me know if you need anything."],
        ok: ["Okay is okay. I'm here if you want to talk.", "Alright. Let me know if you need anything."],
        hungry: ["Then find something to eat! Even I know that much.", "Food first. Everything's harder on an empty stomach."],
        angry: ["That's no good. Want to vent? I can listen.", "Angry, huh. Want me to glare at something for you?"],
        mad: ["That's no good. Want to vent? I can listen.", "Angry, huh. Want me to glare at something for you?"],
        scared: ["Nothing to be scared of right now — I've got an eye out too.", "You're safe enough here. Stick near me."],
        nervous: ["Take a breath. It's alright.", "Nervous? I get that. You're doing fine."],
        excited: ["Excited! Good. What's the plan?", "Ooh, what are you excited about?"],
        sick: ["That's not good. Take it easy for a bit.", "Rest up. I'll keep an eye on things."],
      };
      const pool = replies[feeling] || ["I hear you."];
      return finish(companion, session, ctx, pick(pool), followUpsFor(ctx.flavor));
    }

    // Questions that did not match a known topic.
    if (lower.endsWith("?") || /^(what|who|where|when|why|how|do|does|did|can|could|are|is|would|will|should|have|has)\b/.test(stripped)) {
      const words = stripped.replace(/\b(what|who|where|when|why|how|do|does|did|can|could|are|is|would|will|should|have|has|the|a|an|you|your|about)\b/g, " ").replace(/\s+/g, " ").trim();
      const topic = tidyTopic(words);
      const reply = pick([
        topic ? `Hm, "${topic}"? I don't really know. What do you think?` : "Hm, good question. I don't know the answer to that one.",
        "I hadn't thought about that. Tell me what you think and I'll learn something.",
        "No idea, honestly. My knowledge stops at what's around me, mostly.",
        "You've got me there. Ask me about something else?",
      ]);
      return finish(companion, session, ctx, reply, []);
    }

    // Anything else: react, echo a key phrase, and keep the conversation going.
    const keyWords = stripped.split(" ").filter((w) => w.length > 3 && !/^(that|this|with|have|just|really|very|about|then|than|they|them|were|been|from)\b/.test(w));
    const topic = tidyTopic(keyWords.slice(-2).join(" "));
    const statement = topic
      ? pick([
          `${topic}? Tell me more. I'm listening.`,
          `Hm, ${topic}. Interesting. Go on.`,
          `"${topic}" — I'll think about that one. What made you say it?`,
          `I hear you. ${topic[0].toUpperCase()}${topic.slice(1)}... I'm not sure I follow, but I'm interested.`,
        ])
      : pick([
          "Hm. I'm listening.",
          "Go on — I'm interested.",
          "I'm not sure I understood all that, but keep talking.",
          "Okay. Tell me the rest.",
        ]);
    return finish(companion, session, ctx, statement, followUpsFor(ctx.flavor));
  } catch (error) {
    try {
      console.warn(`[Player 2] chat issue: ${error && error.message ? error.message : error}`);
    } catch {
      // Ignore logging problems.
    }
    return "Hm. Give me a second, I lost my train of thought.";
  }
}
