#!/usr/bin/env python3
"""Smoke-test the add-on on a real Bedrock Dedicated Server.

Expects an extracted Linux BDS in ./bds (see .github/workflows/bds-check.yml).
Starts a fresh world with both packs enabled plus a tiny test harness pack that
tries to spawn a zombie and a Player 2 companion through the Script API, then
checks the server content log and the entity queries.

The test harness pack is generated here and is not part of the add-on.
"""

import json
import os
import pty
import select
import shutil
import subprocess
import sys
import threading
import time

BDS_DIR = "bds"
BP_SRC = "behavior_packs/player2_bp"
RP_SRC = "resource_packs/player2_rp"
WORLD_NAME = "world"
HARNESS_DIR = os.path.join(BDS_DIR, "behavior_packs", "p2test_bp")

HARNESS_MANIFEST = {
    "format_version": 2,
    "header": {
        "name": "P2 Test Harness",
        "description": "Spawning probe for the smoke test",
        "uuid": "0f9b6a1c-2d3e-4f50-9a6b-7c8d9e0f1a2b",
        "version": [1, 0, 0],
        "min_engine_version": [1, 21, 90],
    },
    "modules": [
        {
            "type": "data",
            "uuid": "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
            "version": [1, 0, 0],
        },
        {
            "type": "script",
            "language": "javascript",
            "uuid": "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
            "entry": "scripts/main.js",
            "version": [1, 0, 0],
        },
    ],
    "dependencies": [{"module_name": "@minecraft/server", "version": "2.0.0"}],
}

HARNESS_SCRIPT = """import { system, world } from "@minecraft/server";

function findGround(dim) {
  for (let y = 100; y >= 20; y--) {
    const block = dim.getBlock({ x: 0, y: y, z: 0 });
    if (!block) continue;
    const id = String(block.typeId);
    if (id !== "minecraft:air" && !id.includes("water") && !id.includes("leaves")) return y + 1;
  }
  return 70;
}

function checkCompanion() {
  const dim = world.getDimension("overworld");
  const companions = dim.getEntities({ type: "player2:companion" });
  console.warn("[P2TEST] companions in world: " + companions.length);
  for (const entity of companions) {
    let profile = "none";
    try {
      const raw = entity.getDynamicProperty("player2:profile");
      profile = typeof raw === "string" ? raw : String(raw);
    } catch (error) {
      profile = "error " + error;
    }
    console.warn("[P2TEST] companion nametag=" + entity.nameTag + " profile=" + profile);
  }
}

let attempts = 0;
const timer = system.runInterval(() => {
  attempts++;
  const dim = world.getDimension("overworld");
  const y = findGround(dim);
  const jobs = [
    ["minecraft:pig", 0.5],
    ["player2:companion", 2.5],
  ];
  let pending = 0;
  for (const [id, x] of jobs) {
    try {
      const entity = dim.spawnEntity(id, { x: x, y: y, z: 0.5 });
      console.warn("[P2TEST] spawned " + id + " -> " + (entity ? entity.typeId : "null") + " at y=" + y);
      if (entity) entity.addTag("p2test");
    } catch (error) {
      const text = String(error);
      if (text.includes("UnloadedChunk")) {
        pending++;
      } else {
        console.warn("[P2TEST] failed to spawn " + id + ": " + error);
      }
    }
  }
  if (!pending || attempts >= 15) {
    if (pending) console.warn("[P2TEST] gave up: chunk never loaded");
    system.clearRun(timer);
    if (!pending) system.runTimeout(checkCompanion, 140);
  }
}, 20);
"""


def read_manifest(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def set_server_properties(path, overrides):
    lines = []
    seen = set()
    if os.path.isfile(path):
        with open(path, "r", encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    out = []
    for line in lines:
        key = line.split("=", 1)[0] if "=" in line else None
        if key in overrides:
            out.append("%s=%s" % (key, overrides[key]))
            seen.add(key)
        else:
            out.append(line)
    for key, value in overrides.items():
        if key not in seen:
            out.append("%s=%s" % (key, value))
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("\n".join(out) + "\n")


class Server:
    """Runs BDS behind a pseudo-terminal so its output is never buffered."""

    def __init__(self):
        self.output = []
        self.lock = threading.Lock()
        self.process = None
        self.fd = None
        self.reader = None
        self.pending = b""

    def start(self):
        exe = os.path.abspath(os.path.join(BDS_DIR, "bedrock_server"))
        env = dict(os.environ)
        env["LD_LIBRARY_PATH"] = "." + (":" + env["LD_LIBRARY_PATH"] if env.get("LD_LIBRARY_PATH") else "")
        master, slave = pty.openpty()
        self.process = subprocess.Popen(
            [exe],
            cwd=BDS_DIR,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            close_fds=True,
            env=env,
        )
        os.close(slave)
        self.fd = master
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _emit(self, raw):
        text = raw.decode("utf-8", errors="replace").rstrip("\r")
        if text:
            with self.lock:
                self.output.append(text)

    def _read(self):
        while True:
            try:
                ready, _, _ = select.select([self.fd], [], [], 0.5)
            except (OSError, ValueError):
                break
            if ready:
                try:
                    data = os.read(self.fd, 4096)
                except OSError:
                    data = b""
                if not data:
                    break
                self.pending += data
                while b"\n" in self.pending:
                    line, self.pending = self.pending.split(b"\n", 1)
                    self._emit(line)
            elif self.process.poll() is not None:
                break
        if self.pending:
            self._emit(self.pending)
            self.pending = b""

    def wait_for(self, text, timeout):
        deadline = time.time() + timeout
        while time.time() < deadline:
            with self.lock:
                joined = "\n".join(self.output)
            if text in joined:
                return True
            if self.process.poll() is not None:
                return False
            time.sleep(0.25)
        return False

    def send(self, command):
        with self.lock:
            self.output.append(">>> " + command)
        try:
            os.write(self.fd, (command + "\n").encode("utf-8"))
        except OSError:
            pass

    def stop(self, timeout=45):
        if self.process.poll() is None:
            self.send("stop")
            try:
                self.process.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=10)
        if self.reader:
            self.reader.join(timeout=5)
        if self.fd is not None:
            try:
                os.close(self.fd)
            except OSError:
                pass

    def log(self):
        with self.lock:
            return list(self.output)


def install_packs():
    bp_manifest = read_manifest(os.path.join(BP_SRC, "manifest.json"))
    rp_manifest = read_manifest(os.path.join(RP_SRC, "manifest.json"))

    for src, root, folder in (
        (BP_SRC, "behavior_packs", "player2_bp"),
        (RP_SRC, "resource_packs", "player2_rp"),
    ):
        target = os.path.join(BDS_DIR, root, folder)
        if os.path.isdir(target):
            shutil.rmtree(target)
        shutil.copytree(src, target)

    if os.path.isdir(HARNESS_DIR):
        shutil.rmtree(HARNESS_DIR)
    os.makedirs(os.path.join(HARNESS_DIR, "scripts"), exist_ok=True)
    with open(os.path.join(HARNESS_DIR, "manifest.json"), "w", encoding="utf-8") as handle:
        json.dump(HARNESS_MANIFEST, handle, indent=2)
    with open(os.path.join(HARNESS_DIR, "scripts", "main.js"), "w", encoding="utf-8") as handle:
        handle.write(HARNESS_SCRIPT)

    return (
        {"pack_id": bp_manifest["header"]["uuid"], "version": bp_manifest["header"]["version"]},
        {"pack_id": rp_manifest["header"]["uuid"], "version": rp_manifest["header"]["version"]},
        {"pack_id": HARNESS_MANIFEST["header"]["uuid"], "version": HARNESS_MANIFEST["header"]["version"]},
    )


def write_world_packs(bp_entry, rp_entry, harness_entry):
    world_dir = os.path.join(BDS_DIR, "worlds", WORLD_NAME)
    os.makedirs(world_dir, exist_ok=True)
    with open(os.path.join(world_dir, "world_behavior_packs.json"), "w", encoding="utf-8") as handle:
        json.dump([bp_entry, harness_entry], handle, indent=2)
    with open(os.path.join(world_dir, "world_resource_packs.json"), "w", encoding="utf-8") as handle:
        json.dump([rp_entry], handle, indent=2)


def main():
    if not os.path.isfile(os.path.join(BDS_DIR, "bedrock_server")):
        print("bedrock_server not found in ./%s" % BDS_DIR, flush=True)
        return 1

    bp_entry, rp_entry, harness_entry = install_packs()
    set_server_properties(
        os.path.join(BDS_DIR, "server.properties"),
        {
            "server-name": "Player2Check",
            "level-name": WORLD_NAME,
            "gamemode": "creative",
            "difficulty": "peaceful",
            "allow-cheats": "true",
            "online-mode": "false",
            "white-list": "false",
            "compression-threshold": "1",
            "content-log-console-output-enabled": "true",
            "content-log-file-enabled": "true",
            "content-log-level": "verbose",
        },
    )

    print("=== Phase 1: generate world ===", flush=True)
    server = Server()
    server.start()
    if not server.wait_for("Server started", 180):
        print("Server failed to start during phase 1", flush=True)
        print("\n".join(server.log()[-80:]), flush=True)
        server.stop(timeout=10)
        return 1
    time.sleep(2)
    server.stop()
    print("phase 1 finished", flush=True)

    write_world_packs(bp_entry, rp_entry, harness_entry)

    print("=== Phase 2: load packs and probe spawning ===", flush=True)
    server = Server()
    server.start()
    if not server.wait_for("Server started", 180):
        print("Server failed to start during phase 2", flush=True)
        print("\n".join(server.log()[-120:]), flush=True)
        server.stop(timeout=10)
        return 1

    time.sleep(1)
    server.send("execute in overworld run tickingarea add 0 70 0 15 70 15 p2test")
    time.sleep(14)
    for command in (
        "testfor @e[type=player2:companion]",
        "testfor @e[type=minecraft:pig]",
        "testfor @e[tag=p2test]",
        "list",
    ):
        server.send(command)
        time.sleep(2)
    server.stop()

    lines = server.log()
    content_logs = []
    for name in sorted(os.listdir(BDS_DIR)):
        if name.lower().startswith("contentlog") and name.endswith(".txt"):
            try:
                with open(os.path.join(BDS_DIR, name), "r", encoding="utf-8", errors="replace") as handle:
                    content_logs.append((name, handle.read()))
            except OSError:
                pass

    joined = "\n".join(lines) + "\n" + "\n".join(text for _, text in content_logs)
    lowered = joined.lower()
    failures = []
    for marker in (
        "failed to load",
        "unknown entity",
        "couldn't summon",
        "could not summon",
        "invalid entity",
        "not registered",
    ):
        if marker in lowered:
            failures.append(marker)
    if "player2:companion" not in lowered:
        failures.append("no mention of player2:companion in server output or content log")
    if "[p2test] failed to spawn player2:companion" in lowered:
        failures.append("script could not spawn player2:companion")
    if "[p2test] spawned player2:companion" not in lowered:
        failures.append("script did not confirm spawning player2:companion")
    if "[p2test] spawned minecraft:pig" not in lowered:
        failures.append("script harness did not run or could not spawn the control pig")
    if "companions in world: 1" not in lowered:
        failures.append("expected exactly one Player 2 companion in the world")
    if "companion nametag=\u00a7b" not in lowered:
        failures.append("Player 2 runtime did not adopt the spawned companion (no name tag set)")

    print("=== Server commands ===", flush=True)
    for line in lines:
        if line.startswith(">>>") or "P2TEST" in line or "ERROR" in line or "Test" in line or "player2" in line.lower():
            print(line, flush=True)

    print("=== FAILURES ===", flush=True)
    print("\n".join(failures) if failures else "none", flush=True)

    print("=== Content log tail ===", flush=True)
    if content_logs:
        for name, text in content_logs:
            print("--- %s ---" % name, flush=True)
            print(text[-5000:], flush=True)
    else:
        print("(no content log files found)", flush=True)

    if failures:
        return 1
    print("BDS SMOKE TEST PASSED", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
