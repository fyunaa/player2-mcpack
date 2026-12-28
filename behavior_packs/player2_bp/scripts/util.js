// Small, dependency-free helpers shared by the runtime modules.

export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

// Inclusive on both ends.
export function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

export function randomFloat(min, max) {
  return Math.random() * (max - min) + min;
}

export function chance(probability) {
  return Math.random() < probability;
}

export function pickRandom(list) {
  if (!Array.isArray(list) || list.length === 0) return undefined;
  return list[Math.floor(Math.random() * list.length)];
}

export function shortId(typeId) {
  if (typeof typeId !== "string") return "";
  return typeId.startsWith("minecraft:") ? typeId.slice("minecraft:".length) : typeId;
}

export function friendlyName(id) {
  return String(id || "something").replace(/_/g, " ");
}

export function withIndefiniteArticle(label) {
  const text = String(label || "").trim();
  if (!text) return "something";
  return `${/^[aeiou]/i.test(text) ? "an" : "a"} ${text}`;
}

export function dist3(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

export function horizDist(a, b) {
  const dx = a.x - b.x;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dz * dz);
}

export function normalize2D(x, z) {
  const length = Math.sqrt(x * x + z * z);
  if (length < 0.0001) return { x: 0, z: 0 };
  return { x: x / length, z: z / length };
}

export function rotate2D(x, z, radians) {
  const c = Math.cos(radians);
  const s = Math.sin(radians);
  return { x: x * c - z * s, z: x * s + z * c };
}

export function yawFromDirection(x, z) {
  return (Math.atan2(-x, z) * 180) / Math.PI;
}

export function blockCenter(x, y, z) {
  return { x: Math.floor(x) + 0.5, y: Math.floor(y), z: Math.floor(z) + 0.5 };
}

export function safeJsonParse(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function getBlockSafe(dimension, x, y, z) {
  try {
    return dimension.getBlock({
      x: Math.floor(x),
      y: Math.floor(y),
      z: Math.floor(z),
    });
  } catch {
    return undefined;
  }
}

export function getBlockIdSafe(dimension, x, y, z) {
  const block = getBlockSafe(dimension, x, y, z);
  return block ? shortId(block.typeId) : undefined;
}

export function entityHead(entity) {
  try {
    if (typeof entity.getHeadLocation === "function") return entity.getHeadLocation();
  } catch {
    // Fall through to the approximate head position.
  }
  const location = entity.location;
  return { x: location.x, y: location.y + 1.62, z: location.z };
}

export function getHealthInfo(entity) {
  try {
    const health = entity.getComponent("minecraft:health");
    if (health) {
      const current = Number(health.currentValue);
      const max = Math.max(1, Number(health.effectiveMax) || 20);
      return {
        current: Number.isFinite(current) ? current : max,
        max,
        fraction: clamp((Number.isFinite(current) ? current : max) / max, 0, 1),
      };
    }
  } catch {
    // Ignore and report a healthy default.
  }
  return { current: 20, max: 20, fraction: 1 };
}

export function isEntityAlive(entity) {
  if (!entity) return false;
  try {
    if (!entity.isValid) return false;
    const health = entity.getComponent("minecraft:health");
    if (health && Number(health.currentValue) <= 0) return false;
    return true;
  } catch {
    return false;
  }
}

export function getInventoryCount(entity) {
  try {
    const inventory = entity.getComponent("minecraft:inventory");
    if (!inventory || !inventory.container) return 0;
    const container = inventory.container;
    let total = 0;
    for (let slot = 0; slot < container.size; slot++) {
      const item = container.getItem(slot);
      if (item) total += item.amount || 0;
    }
    return total;
  } catch {
    return 0;
  }
}

export function weightedPick(items, weightOf) {
  let total = 0;
  const weights = [];
  for (const item of items) {
    const weight = Math.max(0, Number(weightOf(item)) || 0);
    weights.push(weight);
    total += weight;
  }
  if (total <= 0) return undefined;
  let roll = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return items[i];
  }
  return items[items.length - 1];
}

export function hoursSince(timestamp, now = Date.now()) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 999;
  return Math.max(0, (now - timestamp) / 3600000);
}
