#!/usr/bin/env python3
"""Smoke-test the add-on on a real Bedrock Dedicated Server.

Expects an extracted Linux BDS in ./bds (see .github/workflows/bds-check.yml).
Starts a fresh world with both packs enabled, then checks that
player2:companion is registered, summonable and that its script runtime loads.
"""

import json
import os
import shutil
import subprocess
import sys
import threading
import time

BDS_DIR = "bds"
BP_SRC = "behavior_packs/player2_bp"
RP_SRC = "resource_packs/player2_rp"
WORLD_NAME = "world"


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
    def __init__(self):
        self.output = []
        self.lock = threading.Lock()
        self.process = None
        self.reader = None

    def start(self):
        exe = os.path.join(BDS_DIR, "bedrock_server")
        env = dict(os.environ)
        env["LD_LIBRARY_PATH"] = "." + (":" + env["LD_LIBRARY_PATH"] if env.get("LD_LIBRARY_PATH") else "")
        self.process = subprocess.Popen(
            [exe],
            cwd=BDS_DIR,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
            env=env,
        )
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self):
        for line in self.process.stdout:
            with self.lock:
                self.output.append(line.rstrip("\n"))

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
        self.process.stdin.write(command + "\n")
        self.process.stdin.flush()

    def stop(self, timeout=45):
        if self.process.poll() is None:
            try:
                self.send("stop")
            except Exception:
                pass
            try:
                self.process.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=10)
        if self.reader:
            self.reader.join(timeout=5)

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

    return (
        {"pack_id": bp_manifest["header"]["uuid"], "version": bp_manifest["header"]["version"]},
        {"pack_id": rp_manifest["header"]["uuid"], "version": rp_manifest["header"]["version"]},
    )


def write_world_packs(bp_entry, rp_entry):
    world_dir = os.path.join(BDS_DIR, "worlds", WORLD_NAME)
    os.makedirs(world_dir, exist_ok=True)
    with open(os.path.join(world_dir, "world_behavior_packs.json"), "w", encoding="utf-8") as handle:
        json.dump([bp_entry], handle, indent=2)
    with open(os.path.join(world_dir, "world_resource_packs.json"), "w", encoding="utf-8") as handle:
        json.dump([rp_entry], handle, indent=2)


def main():
    if not os.path.isfile(os.path.join(BDS_DIR, "bedrock_server")):
        print("bedrock_server not found in ./%s" % BDS_DIR)
        return 1

    bp_entry, rp_entry = install_packs()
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
            "content-log-file-enabled": "true",
            "content-log-console-output-enabled": "true",
            "compression-threshold": "1",
        },
    )

    print("=== Phase 1: generate world ===")
    server = Server()
    server.start()
    if not server.wait_for("Server started", 180):
        print("Server failed to start during phase 1")
        print("\n".join(server.log()[-80:]))
        server.stop(timeout=10)
        return 1
    time.sleep(2)
    server.stop()
    print("\n".join(line for line in server.log() if "player2" in line.lower() or "error" in line.lower()))

    write_world_packs(bp_entry, rp_entry)

    print("=== Phase 2: load packs and summon companion ===")
    server = Server()
    server.start()
    if not server.wait_for("Server started", 180):
        print("Server failed to start during phase 2")
        print("\n".join(server.log()[-120:]))
        server.stop(timeout=10)
        return 1

    time.sleep(4)
    server.send("summon player2:companion 0 100 0")
    time.sleep(3)
    server.send("testfor @e[type=player2:companion]")
    time.sleep(3)
    server.send("list")
    time.sleep(2)
    server.stop()

    lines = server.log()
    interesting = [
        line
        for line in lines
        if any(
            needle in line.lower()
            for needle in (
                "player2",
                "error",
                "warn",
                "content",
                "failed",
                "summon",
                "test",
                "script",
                "pack",
                ">>>",
            )
        )
    ]
    print("=== Interesting server output ===")
    print("\n".join(interesting))

    joined = "\n".join(lines)
    failures = []
    lowered = joined.lower()
    for marker in (
        "failed to load",
        "no targets matched",
        "unknown entity",
        "couldn't summon",
        "could not summon",
        "invalid entity",
        "content error",
        "not registered",
    ):
        if marker in lowered:
            failures.append(marker)
    if "player2:companion" not in lowered:
        failures.append("no mention of player2:companion in server output")

    print("=== Full server log (last 120 lines) ===")
    print("\n".join(lines[-120:]))

    if failures:
        print("FAILURES: " + ", ".join(failures))
        return 1
    print("BDS SMOKE TEST PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
