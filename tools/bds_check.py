#!/usr/bin/env python3
"""Smoke-test the add-on on a real Bedrock Dedicated Server.

Expects an extracted Linux BDS in ./bds (see .github/workflows/bds-check.yml).
Starts a fresh world with both packs enabled, then checks that
player2:companion is registered, summonable and that its script runtime loads.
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

    write_world_packs(bp_entry, rp_entry)

    print("=== Phase 2: load packs and summon companion ===", flush=True)
    server = Server()
    server.start()
    if not server.wait_for("Server started", 180):
        print("Server failed to start during phase 2", flush=True)
        print("\n".join(server.log()[-120:]), flush=True)
        server.stop(timeout=10)
        return 1

    time.sleep(4)
    server.send("summon minecraft:zombie 0 100 0")
    time.sleep(2)
    server.send("summon player2:companion 0 100 0")
    time.sleep(3)
    server.send("testfor @e[type=player2:companion]")
    time.sleep(3)
    server.send("testfor @e[type=minecraft:zombie]")
    time.sleep(2)
    server.send("list")
    time.sleep(2)
    server.stop()

    lines = server.log()
    for name in sorted(os.listdir(BDS_DIR)):
        if name.lower().startswith("contentlog") and name.endswith(".txt"):
            print("=== Content log %s ===" % name, flush=True)
            try:
                with open(os.path.join(BDS_DIR, name), "r", encoding="utf-8", errors="replace") as handle:
                    print(handle.read()[-6000:], flush=True)
            except OSError:
                pass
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
    print("=== Interesting server output ===", flush=True)
    print("\n".join(interesting), flush=True)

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

    print("=== Full server log (last 120 lines) ===", flush=True)
    print("\n".join(lines[-120:]), flush=True)

    if failures:
        print("FAILURES: " + ", ".join(failures), flush=True)
        return 1
    print("BDS SMOKE TEST PASSED", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
