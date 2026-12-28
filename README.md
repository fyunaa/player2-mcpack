# Player 2

A Minecraft Bedrock Edition add-on that adds **Player 2**: a humanoid companion who
lives in the world as an autonomous person rather than an obedient follower or a
quest-giving villager.

This repository currently contains the first milestone: a complete, playable
single-player prototype with identity, personality, perception, utility-based
decisions, basic autonomous activities, self-defence, contextual interaction
dialogue and persistent memories.

## Quick start

1. Download [`Player2.mcaddon`](https://github.com/fyunaa/player2-mcpack/releases/latest/download/Player2.mcaddon)
   from the [latest release](https://github.com/fyunaa/player2-mcpack/releases/latest)
   and open it with Minecraft. Both packs install together.
2. Create a world (or edit an existing one) and switch on **Player 2** under
   Behavior Packs. Minecraft turns on the matching resource pack with it. No
   experiments are needed.
3. Enter the world. The first time you join, a Player 2 companion is placed next
   to you, introduces itself in chat and starts living on its own. No spawn egg or
   command is required.
4. To talk, look at it and tap **Interact** (right-click on PC), then tap
   **Say something…** to type anything you want to say. The quick buttons for
   status, mood, hi and goodbye are still there.

## What is in this build

- **One-step arrival**: the first player to enter a world with the packs active
  gets a Player 2 placed nearby automatically (once per world), with a chat hint on
  how to talk to them. The creative spawn egg and `/summon player2:companion`
  still work whenever you want another.
- **Real two-way chat**: a free-text chat box (type anything) backed by a local
  conversation engine. It recognises questions, greetings, jokes, compliments,
  insults, requests and topics about itself, you, the world, mobs, memories,
  time and weather; answers in character from its traits, mood, activity and
  surroundings; asks follow-ups; and remembers things you tell it (your name,
  likes, dislikes, notes and plans). Behavior pack scripts have no internet
  access, so everything runs locally in the pack — it is a rich conversation
  engine, not a hosted AI model.
- **Richer pastimes**: cave excursions with torch placement, landmark and
  structure visits, scenic viewpoints, watching sunrises and sunsets, sitting by
  campfires, wandering around the player's base once it has learned where you
  spend time, heading home, and sleeping in a bed at night.
- **A companion that reacts**: brave or competitive companions jump in when a
  mob attacks you, call out when overwhelmed, and react visibly to explosions,
  weather changes, nearby player deaths, falls and lava.
- **Quieter group chat**: activity announcements are rate-limited, only spoken
  to nearby players, and de-duplicated across companions so a group of
  companions no longer floods chat with the same sentences.
- **Custom entity**: `player2:companion`, a humanoid with a custom model and
  textures, a generated spawn egg, an always-visible name tag, and custom
  **idle**, **walk**, **run** and **greet** animations.
- **Identity and traits**: on first spawn it rolls a persistent name and eight
  traits (curiosity, playfulness, bravery, laziness, competitiveness, creativity,
  sociability, mischievousness). Each trait feeds into decisions, movement,
  combat, target selection and dialogue.
- **Independent living**: a utility-scoring brain chooses what to do next from
  wandering, exploring a nearby point of interest, gathering an exposed resource,
  resting (at home when it can), hanging around the player, or greeting the
  player. It does not wait for commands and has no "follow me" mode.
- **Natural movement**: script-driven steering over the entity's physical body
  with obstacle probing, automatic one-block jumps, ledge/drop handling, shallow
  water avoidance and swimming, ladder climbing, stuck detection, side-step
  recovery and a rare safe-tile rescue teleport. It uses the vanilla
  `navigation.walk`, `movement.basic`, `jump.static` and `can_climb` components.
- **Perception**: nearby players, hostile mobs, passive animals, exposed
  resources, interesting natural blocks, line-of-sight awareness (it notices when
  a player is looking at it), time of day, health and local hazards.
- **Threat response**: hostile mobs can interrupt any activity. Bravery, health,
  laziness, competitiveness and the size of the threat determine whether Player 2
  fights or runs. Creepers are treated with extra caution. A player who hits it
  gets a reaction; if badly hurt, it backs away for a while. Hazards from chases
  are remembered.
- **Memory and persistence**: name, traits, home, memories, stats, needs, recent
  lines and timestamps are stored in entity dynamic properties. Player 2 survives
  chunk unloads and world reloads, and safely restarts its decision loop after
  loading.
- **Contextual dialogue**: interact with Player 2 (right-click / Interact button)
  to open a compact conversation form. Answers depend on what it is doing, its
  mood, health, needs, traits, time of day and recent memories. It avoids
  repeating any of its last six lines.
- **Modular Script API runtime**: separate modules for perception, memory,
  personality, movement, decision making, activities, combat, dialogue,
  interaction and orchestration.

Still on the roadmap: crafting tools and blueprints, farming and fishing,
progression mining, gifts and relationship levels, shared games, a deeper
memory graph with evolving goals, and the companion journal UI.

## Requirements

- Minecraft Bedrock Edition **1.21.90 or newer** (the stable Script API 2.0.0
  modules were released in 1.21.90; the add-on is built and smoke-tested against
  the current 1.26 releases).
- No experimental toggles are required.
- The behavior pack uses the stable Script API modules `@minecraft/server` 2.0.0
  and `@minecraft/server-ui` 2.0.0.

## Installation

### Download the add-on

Every push builds ready-to-install packages and attaches them to the
[latest release](https://github.com/fyunaa/player2-mcpack/releases/latest):

- [`Player2.mcaddon`](https://github.com/fyunaa/player2-mcpack/releases/latest/download/Player2.mcaddon)
  — installs both packs at once. Download it on your phone or computer and open
  it with Minecraft (on iOS/iPadOS, open the downloaded file from the Files app
  or tap it in Safari; on Android, open it from Downloads; on Windows,
  double-click it).
- [`Player2-BP.mcpack`](https://github.com/fyunaa/player2-mcpack/releases/latest/download/Player2-BP.mcpack)
  and
  [`Player2-RP.mcpack`](https://github.com/fyunaa/player2-mcpack/releases/latest/download/Player2-RP.mcpack)
  — the behavior and resource packs separately, if you prefer to install each
  one on its own.

After importing, edit or create a world and switch on the **Player 2** behavior
pack (its resource pack is switched on with it). No experiments are needed. On
first join, Player 2 is placed next to you automatically, so nothing else has to
be done to start playing.

The behavior pack depends on the resource pack UUID and the resource pack depends
on the behavior pack UUID, so Minecraft keeps the pair together.

### From the repository files

The repository contains the two add-on packs:

- `behavior_packs/player2_bp/` — entity definition and Script API runtime.
- `resource_packs/player2_rp/` — model, texture, animations, spawn egg colours
  and language strings.

On Windows, Android or another platform where you can edit the `com.mojang`
folder, copy `player2_bp` into `development_behavior_packs` and `player2_rp` into
`development_resource_packs`, then enable both packs on a world.

### Build the packages yourself

`tools/build_mcpack.py` validates the packs and writes all three archives into
`build/` using only the Python standard library:

```sh
python3 tools/build_mcpack.py           # validate and build
python3 tools/build_mcpack.py --check   # validate only
```

Validation checks that every JSON file parses, the two manifests reference each
other correctly, every script import resolves to a real file and exported name,
every texture, model, animation and render controller referenced by the client
entity exists, and every lang key used by the entity is defined. The same checks
run in `.github/workflows/build.yml` on every push, together with `node --check`
on every Script API module, before the release is updated.

## Using Player 2

1. Create or load a world with the Player 2 packs switched on.
2. The first time you join that world, Player 2 appears on solid ground a couple
   of blocks away, with a join message and a hint in chat. If you want another
   companion, find the **Player 2 Spawn Egg** in the Creative inventory or run
   `/summon player2:companion` (cheats on) where you want it to appear.
3. To talk, look at a companion and tap the **Interact** prompt on touch controls
   (right-click on PC). Choose a question from the form.
4. Leave it alone and watch: it will wander, inspect nearby things, gather
   exposed logs or ores, head home to rest, trail near you when it feels social,
   wave and say hello, and defend itself or flee from hostile mobs.

It is deliberately **not** a command follower. You can influence its mood
through interaction, but it chooses its own activities.

## Runtime architecture

| Module | Responsibility |
| --- | --- |
| `scripts/main.js` | Entry point. Adopts loaded companions, places the first companion beside the first player to join, subscribes to lifecycle/damage/interaction/explosion events, reconciles missed loads, and ticks every companion from one interval. |
| `scripts/companion.js` | One instance per NPC: profile/memory/state loading, cadence scheduling, needs drift, look behaviour, threat/activity orchestration, world-event reactions and persistence. |
| `scripts/config.js` | Tuning, trait names, names, block tables, mob danger table, cooldowns, limits. |
| `scripts/util.js` | Math, vector, block, entity, inventory and safe-call helpers. |
| `scripts/personality.js` | Trait rolling/sanitising, name rolling and dialogue flavour classification. |
| `scripts/memory.js` | Dynamic-property persistence, memory schema, learned facts, home, places, hazards, events, stats, state and needs. |
| `scripts/perception.js` | Builds a snapshot of players, threats, look targets, local resources, points of interest, weather, time, health and hazards. |
| `scripts/exploration.js` | Cached exploration map: landmarks, viewpoints, campfires, cave mouths, the player's base and beds, with straight-line reachability checks and torch helpers. |
| `scripts/movement.js` | Physical steering: column probes, walkable direction choice, jumps, swimming, ladder climbing, door opening, stuck recovery, retreat/approach/wander spot search. |
| `scripts/brain.js` | Scores available activities from traits, needs, environment, exploration map and memory; selects the winner with a small commitment/repetition penalty. |
| `scripts/activities.js` | The thirteen activity state machines and their target selection. Results are handed back to `Companion.finishActivity()`. |
| `scripts/combat.js` | Threat evaluation, defend/flee state machine, helping the player, melee attacks, retreat planning and threat memory. |
| `scripts/dialogue.js` | Trait/context-aware line pools, no-repeat selection, rate-limited and de-duplicated broadcasts, activity/mood/memory answers, reaction lines and one-off lines. |
| `scripts/conversation.js` | Free-text conversation engine: text normalisation, intents, topics, opinions, follow-ups, small actions and learning durable facts from what the player says. |
| `scripts/interaction.js` | Interaction event handling, the quick-question menu, the free-text chat box and the `ActionFormData` / `ModalFormData` conversation UI. |

### Decision loop

1. **Perceive** every 20 game ticks (players, mobs, terrain resources, points of
   interest, time, health).
2. **Evaluate** needs, traits, environment and memory in `brain.js`.
3. **Choose** the highest-scoring activity if idle. Each activity has a deadline,
   a success/failure/abort outcome and a cooldown.
4. **Execute** through `movement.js` and `activities.js` every 4 game ticks.
5. **React** to threats immediately as a higher-priority layer.
6. **Evaluate the result** in `Companion.finishActivity()`: apply need changes,
   record a memory, bump a stat, set cooldowns, and persist straight away.
7. **Idle briefly** (about 0.6–1.7 seconds) before choosing again, so it never
   looks like a mechanical activity loop.

Legacy-looking modulo checks were avoided in the tick loop: the manager calls
each companion every 2 ticks and each companion counts steps, so timing cannot
break because of absolute tick parity.

### Traits drive behaviour

| Trait | How it changes play |
| --- | --- |
| Curiosity | Raises explore, gather and wander scores; extends explore range; feeds curiosity need and dialogue. |
| Playfulness | Raises wander, greet and hang-around scores; widens casual wandering; changes greeting/small-talk pools. |
| Bravery | Shifts fight-versus-flee thresholds and threat capacity; affects night exploration and restlessness; ignores remembered hazards more readily. |
| Laziness | Raises rest weight, lowers physical speed, shortens patience for work, lengthens rest, reduces social initiative. |
| Competitiveness | Raises gathering and threat capacity, adds melee damage at high values, colours dialogue. |
| Creativity | Raises gather, explore and wander appeal; influences flavour of dialogue. |
| Sociability | Drives need for company, greet/hang-around frequency and duration, and warm versus reserved line pools. |
| Mischievousness | Pushes toward wandering and greeting, slightly lowers rest appeal, selects teasing/playful dialogue. |

### Basic activities

- **Wander**: picks a safe dry spot 3–7 blocks away and strolls there.
- **Explore**: heads to a nearby natural point of interest (flowers, mushrooms,
  bamboo, pumpkins, azalea, dripleaf, lily pads and similar small sights) or a
  safe random spot 5–11 blocks away when none is reachable. It stops, faces the
  sight for a moment, may comment, records a place memory and reduces its
  curiosity need.
- **Gather**: targets a natural, exposed log near a canopy or an exposed
  coal/copper/iron ore within 5 blocks, walks to an adjacent tile, works for a
  short moment, removes the block, puts the drop in its inventory (or leaves the
  drop on the ground if the inventory is full), plays a digging sound and records
  the trip. This is deliberately a small MVP version of gathering; crafting,
  tools, veins, farming, fishing and building come in later milestones.
- **Rest**: walks home when home is within 24 blocks and reachable, otherwise
  rests where it is (or at the nearest fallback if the route fails). It recovers
  energy over time and stays longer in lazy or nighttime conditions.
- **Hang around the player**: when a player is close, it trails near them at a
  polite distance, faces them, and heads back if they move off. It leaves if the
  player leaves, changes dimension or moves more than 24 blocks away.
- **Greet**: if it has not greeted recently and the player is nearby, it walks
  over, plays the custom wave animation and says a greeting. If the last few
  steps are blocked it can wave from a short distance.
- **Cave excursion**: notices a covered cave mouth or overhang nearby, walks
  there, looks around, and sets down a torch from its pack when it carries one
  (new companions start with a few torches). Wary companions skip caves near
  remembered hazards.
- **Landmark visit**: scans nearby terrain for built structures, villages,
  ruins, desert structures, ocean ruins and camps; walks to the nearest
  reachable one, admires it and records the place.
- **Scenic viewpoint**: finds a high, open-sky spot with natural beauty nearby.
  In the sunset and sunrise windows the brain strongly prefers this activity, so
  companions climb up to watch the sky; otherwise they take in the view.
- **Campfire**: spots a campfire within seven blocks, walks over, sits beside it
  for a while (longer at night) and warms up.
- **Wander around the base**: once a player has stayed in the same spot for
  about 20 seconds, that place is remembered as "your base"; companions nearby
  sometimes wander around it and comment.
- **Head home**: at dusk, at night, or when a thunderstorm rolls in, a companion
  away from home walks back and settles in.
- **Sleep at night**: when it is night, the companion is near home, tired enough
  and a bed exists within five blocks of home, it walks to the bed and sleeps
  until morning or until it wakes up rested (the game does not let custom
  entities lie in beds, so it stands beside the bed and simulates sleeping).
- **Helping and reacting**: a brave or competitive companion that sees a hostile
  mob hit a nearby player runs in to defend them and calls out; a companion that
  gets overwhelmed shouts and falls back. It flinches away from explosions,
  remembers them as hazards, remarks on rain and thunderstorms (heading home
  during thunder if timid), stops to mourn a nearby player's death, and reacts
  to falls and lava.

### Memory model

Stored on the entity under three namespaced dynamic properties:

- `player2:profile` — `{ schema, name, traits, createdAt }`
- `player2:memory` — `{ home, places[], hazards[], events[], stats, learned }`
- `player2:state` — `{ needs, lastGreetAt, lastHangAt, lastActivity, recentLines, timestamps }`

`learned` holds the durable facts a companion picks up from free-text chat:
`names` (per player), `likes`, `dislikes`, `notes` and `plans`. They are capped
and trimmed with the rest of memory, and are used when greeting you, answering
"what do you know about me", and recalling what you told them.

Memory has a direct effect on behaviour now:

- Home is the destination for resting, heading home and sleeping, and a bias
  when fleeing.
- Hazard memories from chases, lava, falls and explosions make wary companions
  skip nearby places and change their reactions.
- Places remember landmarks, caves, viewpoints, campfires and your base, and
  feed the exploration map.
- The most recent memory event is used for callbacks in dialogue and openings.
- Activity stats, social timestamps, learned facts and stored needs feed the
  utility scores and conversation answers.
- Hazard, place, event and learned lists are capped and trimmed; writes are
  guarded against oversized payloads, so existing worlds stay safe across pack
  updates.

### Interaction dialogue

Interacting opens a compact menu with an opening line based on context and five
buttons: **Say something…**, **What are you up to?**, **How are you doing?**,
**Just saying hi.** and **See you around.**

- **Say something…** opens a free-text box where you can type anything. The
  local conversation engine (`scripts/conversation.js`) normalises the text,
  recognises greetings, goodbyes, thanks, compliments, insults, feelings,
  jokes, requests (wave, look at me, come here, go home, stay, stop, help) and
  questions about itself, you, its home, time, weather, mobs, memories and any
  other topic you name. Unknown topics get an in-character opinion based on its
  personality and a follow-up question, and answers are assembled to avoid
  repeating the previous line. After answering, the menu reopens so the
  conversation can continue.
- It stores durable things you say — your name ("call me Alex", "my name is
  …"), likes, dislikes, notes ("remember that …") and plans ("let's …") — in
  its persistent memory and brings them up later.
- The quick buttons give a status answer, a mood answer, a small-talk or memory
  callback, and a goodbye. Answers use the dominant trait flavour, current
  activity, health, needs, time of day and memory, and the last six lines are
  remembered to avoid immediate repeats. Every line is sent to chat as
  `<Name> message`, like another player talking.
- Background announcements are rate-limited per companion and globally, only go
  to players within earshot, and avoid recently spoken lines across all
  companions, so a group of companions stays quiet and varied in chat.

## Technical feasibility and Script API limitations

These are the real constraints this implementation works within:

- **No `navigateTo` for custom entities in the stable Script API.** The stable
  `@minecraft/server` 2.0.0 module exposes navigation *configuration* components
  but no method to order a custom mob to a coordinate. Player 2 therefore uses
  script-driven physical steering: it probes block columns directly ahead and at
  a fan of offsets, sets horizontal velocity with `applyImpulse`, jumps with an
  upward impulse, and uses `minecraft:navigation.walk` / `movement.basic` /
  `jump.static` as the underlying navigation and movement components. The local
  steering is a practical custom pathfinder for short-range activities, not a
  globally optimal grid A*; if it cannot make progress it side-steps, then makes
  at most two safe rescue teleports, then abandons the activity cleanly.
- **Touch-screen interaction needs a data-driven prompt.** A custom entity only
  reliably shows the Interact button (and triggers
  `playerInteractWithEntity`) when it has a `minecraft:interact` component with
  `interact_text`. The interaction simply opens the Script API form; it does not
  use the old NPC dialogue screen.
- **The UI is form-based.** `ActionFormData` from `@minecraft/server-ui` is what
  the stable API provides. A custom HUD or free-text chat input would need
  experimental UI features, so the dialogue is a compact contextual form rather
  than a branching visual novel.
- **A custom entity has no vanilla inventory/crafting screens.** Gathering puts
  items directly into its 9-slot inventory via the container component and leaves
  overflow on the ground. A future milestone can add script-side crafting
  conversions, but it cannot open a player's crafting table UI for the NPC.
- **No reliable generic item pickup or fishing hook for custom entities.**
  Fishing, crops, containers and item pickup policies are left to their roadmap
  milestones rather than faked here. Dropped items are currently only produced,
  not vacuumed up by Player 2.
- **Sleeping in beds and sitting poses are not exposed as simple Script API
  calls for custom entities.** Sleeping is simulated: the companion walks to a
  bed at home, stands beside it while the night passes and wakes rested; the
  campfire activity stands (sits in spirit) beside the fire.
- **No internet access in behavior pack scripts.** Free-text chat is answered by
  a local engine in the pack, not an online AI model. Questions outside the
  engine's topics are answered in character with opinions and follow-ups.
- **Torches for caves come from the companion's pack.** New companions start
  with eight torches and place one when they explore a cave mouth.
- **Chunks unload.** Every block read is guarded; missing/unloaded blocks are
  treated as blocked. Controllers are retired on removal/unload and rebuilt from
  the entity's dynamic properties when the entity loads again. The manager also
  performs a low-frequency reconcile sweep in case an event was missed.
- **Dynamic properties are small and serialised.** Memory is intentionally
  compact and capped; profile, memory and state use separate properties. Saves
  are throttled (about every two seconds) and also flushed immediately after
  every activity outcome.
- **No experimental features.** The manifests pin stable module versions and use
  no beta Script API calls. `setProperty` for the rushing/run animation is guarded
  so a failure falls back to the walk animation rather than breaking the runtime.
- **Performance.** Perception terrain scanning and decision making run at 1 Hz,
  not every tick. Movement probes run at 5 Hz. Entity queries are limited to a
  12-block radius for threats/look targets. The single global interval only wakes
  companions; all heavy lifting is cadence-gated per instance.

## Tuning

The main knobs are in `behavior_packs/player2_bp/scripts/config.js`:

- `TIMING` — radii, scan cadence and interaction cooldown.
- `ACTIVITY_COOLDOWNS` and `ACTIVITY_DEADLINES` — how often and how long each
  activity can run.
- `HOSTILE_DANGER` — per-mob danger ratings used in fight/flee decisions.
- `TRAIT_MIN` / `TRAIT_MAX` — trait roll range.
- `NAMES` — the name pool.
- `MEMORY_LIMITS` — list caps and payload safety limit.

Activity utility weights live in `scripts/brain.js`; line pools live in
`scripts/dialogue.js`.

## In-game verification checklist

`.github/workflows/bds-check.yml` runs the packs on the current Bedrock Dedicated
Server, spawns a Player 2 through the Script API and checks that the entity
registers, that the runtime adopts it and sets its name tag, and that the content
log stays clean. Use this checklist on a phone or PC client for the things only
a client can show:

1. World loads with no script errors in the Content Log; both packs are active
   and no experiments are enabled.
2. Join the world for the first time: Player 2 should appear a couple of blocks
   away, announce its rolled name in chat, and wear the blue name tag; its custom
   model is visible. The spawn egg is present in Creative and
   `/summon player2:companion` works too.
3. Spawn another or join a new world: names and traits vary, and each companion
   has its own profile.
4. Stand nearby and wait: it greets you with the wave animation, or wanders and
   looks at nearby animals/sights. Interact, tap **Say something…**, and type
   things like `hi`, `how are you`, `what do you think of pineapples?`,
   `remember that I like torches`, `my name is Alex` and `tell me a joke`;
   confirm it answers in character, remembers your name and likes later, and
   does not repeat itself. The quick buttons should still answer status, mood,
   hello and goodbye.
5. Watch it explore a flower patch, gather an exposed log/ore, return home to
   rest or sleep at night, sit by a campfire, climb to a viewpoint at sunset or
   sunrise, check out a cave mouth with a torch, visit a nearby structure, or
   hang around near you when its social need rises.
6. Spawn a zombie/skeleton near it: it fights or flees based on its traits; a
   creeper usually makes it run unless it is very brave. Let a zombie hit you
   while a brave or competitive companion is nearby: it should call out and help.
   Set off a creeper explosion near companions, wait for rain or a thunderstorm,
   and check that they react in chat and with their movement.
7. Walk far enough that its chunk unloads, then return. Its name, memories and
   home remain; it goes back to making decisions. Save and reload the world and
   check the same, including the things you told it in chat.
8. Check the Content Log for runtime warnings; the add-on logs at most a few
   capped diagnostics per companion if something goes wrong.

## Asset credits

- Humanoid skin texture: `steve.png` from Mojang's public `bedrock-samples`
  repository, used with the standard 64×64 player UV layout.
- Pack icon: the sample pack icon from Microsoft's `minecraft-samples`
  repository (MIT).
- All code, entity definitions, model layout, animations and dialogue in this
  repository were written for Player 2.
