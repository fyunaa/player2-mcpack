#!/usr/bin/env python3
"""Validate the Player 2 packs and package them for Minecraft Bedrock.

Outputs:
  build/Player2.mcaddon         - behavior pack + resource pack (both install at once)
  build/Player2-BP.mcpack       - behavior pack only
  build/Player2-RP.mcpack       - resource pack only
  build/Player2-v<version>.mcaddon, build/Player2-BP-v<version>.mcpack and
  build/Player2-RP-v<version>.mcpack - the same archives with the pack version
  in their names, so the newest download is easy to recognise.

Usage:
  python3 tools/build_mcpack.py          # validate, then build the archives
  python3 tools/build_mcpack.py --check  # validate only
"""

import json
import os
import re
import shutil
import sys
import zipfile

BP_DIR = "behavior_packs/player2_bp"
RP_DIR = "resource_packs/player2_rp"
BUILD_DIR = "build"
ADDON_PATH = os.path.join(BUILD_DIR, "Player2.mcaddon")
BP_PACK_PATH = os.path.join(BUILD_DIR, "Player2-BP.mcpack")
RP_PACK_PATH = os.path.join(BUILD_DIR, "Player2-RP.mcpack")

SKIP_NAMES = {".DS_Store", "Thumbs.db", "__pycache__"}

IMPORT_FROM_RE = re.compile(r"""\bfrom\s*["']([^"']+)["']""")
IMPORT_SIDE_EFFECT_RE = re.compile(r"""\bimport\s*["']([^"']+)["']""")
IMPORT_NAMED_RE = re.compile(
    r"""\bimport\s+(?:\*\s+as\s+\w+|\{([^}]*)\}|\w+)\s+from\s*["']([^"']+)["']""",
    re.DOTALL,
)


def pack_files(pack_dir):
    """Every file in a pack as (full_path, relative_posix_path), sorted."""
    result = []
    for root, dirs, files in os.walk(pack_dir):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_NAMES)
        for name in sorted(files):
            if name in SKIP_NAMES or name.endswith(".pyc"):
                continue
            full = os.path.join(root, name)
            rel = os.path.relpath(full, pack_dir).replace(os.sep, "/")
            result.append((full, rel))
    return result


def load_json(path, errors):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except FileNotFoundError:
        errors.append("missing file: %s" % path)
    except json.JSONDecodeError as err:
        errors.append("invalid JSON in %s: %s" % (path, err))
    return None


def read_text(path):
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read()


def check_manifest(manifest, label, errors):
    if manifest.get("format_version") != 2:
        errors.append("%s: manifest format_version must be 2" % label)
    header = manifest.get("header", {})
    if not header.get("uuid"):
        errors.append("%s: manifest header has no uuid" % label)
    version = header.get("version")
    if not (isinstance(version, list) and len(version) == 3):
        errors.append("%s: manifest header version must be [major, minor, patch]" % label)
    modules = manifest.get("modules", [])
    if not modules:
        errors.append("%s: manifest has no modules" % label)
    for index, module in enumerate(modules):
        if not module.get("uuid"):
            errors.append("%s: module %d has no uuid" % (label, index))
        if module.get("type") not in ("data", "resources", "script"):
            errors.append("%s: module %d has unknown type %r" % (label, index, module.get("type")))


def dependency_uuids(manifest):
    result = set()
    for dep in manifest.get("dependencies", []):
        if dep.get("uuid"):
            result.add(dep["uuid"])
    return result


def dependency_modules(manifest):
    result = set()
    for dep in manifest.get("dependencies", []):
        if dep.get("module_name"):
            result.add(dep["module_name"])
    return result


def collect_named_blocks(data, key):
    """Identifiers defined under a dict key such as animations or render_controllers."""
    found = set()
    if not isinstance(data, dict):
        return found
    block = data.get(key)
    if isinstance(block, dict):
        found.update(block.keys())
    return found


def collect_geometry_identifiers(data):
    found = set()
    if not isinstance(data, dict):
        return found
    block = data.get("minecraft:geometry")
    if isinstance(block, list):
        for item in block:
            if isinstance(item, dict):
                identifier = item.get("description", {}).get("identifier")
                if identifier:
                    found.add(identifier)
    elif isinstance(block, dict):
        for identifier, item in block.items():
            if isinstance(item, dict) and "description" not in item:
                found.add(identifier)
    return found


def render_controller_names(entries):
    names = set()
    for entry in entries or []:
        if isinstance(entry, str):
            names.add(entry)
        elif isinstance(entry, dict):
            controller = entry.get("controller")
            if controller:
                names.add(controller)
    return names


def collect_interact_text_keys(node, found):
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "interact_text" and isinstance(value, str):
                found.add(value)
            else:
                collect_interact_text_keys(value, found)
    elif isinstance(node, list):
        for item in node:
            collect_interact_text_keys(item, found)
    return found


def validate():
    errors = []

    for pack_dir in (BP_DIR, RP_DIR):
        if not os.path.isdir(pack_dir):
            errors.append("missing pack directory: %s" % pack_dir)
        elif not os.path.isfile(os.path.join(pack_dir, "pack_icon.png")):
            errors.append("missing pack_icon.png in %s" % pack_dir)
    if errors:
        return errors

    # Every JSON file in both packs must parse.
    parsed = {}
    for pack_dir in (BP_DIR, RP_DIR):
        for full, rel in pack_files(pack_dir):
            if rel.endswith(".json"):
                parsed[(pack_dir, rel)] = load_json(full, errors)

    bp_manifest = load_json(os.path.join(BP_DIR, "manifest.json"), errors)
    rp_manifest = load_json(os.path.join(RP_DIR, "manifest.json"), errors)
    if bp_manifest is None or rp_manifest is None:
        return errors

    check_manifest(bp_manifest, "behavior pack", errors)
    check_manifest(rp_manifest, "resource pack", errors)

    bp_uuid = bp_manifest.get("header", {}).get("uuid")
    rp_uuid = rp_manifest.get("header", {}).get("uuid")

    # UUIDs must be unique across both manifests, and the packs must depend on each other.
    uuids = []
    for manifest in (bp_manifest, rp_manifest):
        if manifest.get("header", {}).get("uuid"):
            uuids.append(manifest["header"]["uuid"])
        for module in manifest.get("modules", []):
            if module.get("uuid"):
                uuids.append(module["uuid"])
    seen = set()
    for uuid in uuids:
        if uuid in seen:
            errors.append("duplicate manifest uuid: %s" % uuid)
        seen.add(uuid)

    if rp_uuid and rp_uuid not in dependency_uuids(bp_manifest):
        errors.append("behavior pack manifest does not depend on resource pack uuid %s" % rp_uuid)
    if bp_uuid and bp_uuid not in dependency_uuids(rp_manifest):
        errors.append("resource pack manifest does not depend on behavior pack uuid %s" % bp_uuid)

    # Script module entry and imports.
    script_modules = [m for m in bp_manifest.get("modules", []) if m.get("type") == "script"]
    if not script_modules:
        errors.append("behavior pack manifest has no script module")
    else:
        entry = script_modules[0].get("entry")
        entry_path = os.path.join(BP_DIR, entry) if entry else None
        if not entry or not os.path.isfile(entry_path):
            errors.append("script entry %r does not exist in %s" % (entry, BP_DIR))
        else:
            allowed_modules = dependency_modules(bp_manifest)
            reachable = set()

            def resolve_relative(importer, target):
                base = os.path.dirname(importer)
                return os.path.normpath(os.path.join(base, target))

            def scan_script(path):
                if path in reachable:
                    return
                if not os.path.isfile(path):
                    return
                reachable.add(path)
                text = read_text(path)
                rel_path = os.path.relpath(path, BP_DIR).replace(os.sep, "/")
                targets = set(IMPORT_FROM_RE.findall(text)) | set(IMPORT_SIDE_EFFECT_RE.findall(text))
                for target in sorted(targets):
                    if target.startswith("@minecraft/"):
                        if target not in allowed_modules:
                            errors.append(
                                "%s imports %s, which is not in the manifest dependencies"
                                % (rel_path, target)
                            )
                        continue
                    if not target.startswith("."):
                        continue
                    resolved = resolve_relative(path, target)
                    if not os.path.isfile(resolved):
                        errors.append("%s imports missing file %s" % (rel_path, target))
                        continue
                    scan_script(resolved)

                # Named bindings must be exported by the imported file.
                for names, target in IMPORT_NAMED_RE.findall(text):
                    if not target.startswith(".") or not names or not names.strip():
                        continue
                    resolved = resolve_relative(path, target)
                    if not os.path.isfile(resolved):
                        continue
                    target_text = read_text(resolved)
                    for raw in names.split(","):
                        binding = raw.strip().split(" as ")[0].strip()
                        if not binding or binding == "default" or binding.startswith("//"):
                            continue
                        pattern = r"export\s+(?:async\s+)?(?:function|class|const|let|var)\s+" + re.escape(binding) + r"\b"
                        export_list = re.search(r"export\s*\{([^}]*)\}", target_text, re.DOTALL)
                        listed = export_list and re.search(r"\b" + re.escape(binding) + r"\b", export_list.group(1))
                        if not re.search(pattern, target_text) and not listed:
                            errors.append(
                                "%s imports %s from %s, but it is not exported there"
                                % (rel_path, binding, target)
                            )

            scan_script(entry_path)
            for full, rel in pack_files(BP_DIR):
                if rel.startswith("scripts/") and rel.endswith(".js"):
                    if os.path.normpath(full) not in reachable:
                        errors.append("script %s is never imported from %s" % (rel, entry))

    # Entities and their identifiers.
    bp_entity_ids = set()
    bp_entity_docs = []
    entities_dir = os.path.join(BP_DIR, "entities")
    if os.path.isdir(entities_dir):
        for full, rel in pack_files(entities_dir):
            if rel.endswith(".json"):
                doc = load_json(full, errors)
                if isinstance(doc, dict):
                    bp_entity_docs.append(doc)
                    identifier = doc.get("minecraft:entity", {}).get("description", {}).get("identifier")
                    if identifier:
                        bp_entity_ids.add(identifier)
                    else:
                        errors.append("%s has no minecraft:entity.description.identifier" % full)
    if not bp_entity_ids:
        errors.append("no behavior pack entities found in %s" % entities_dir)

    rp_entity_docs = []
    rp_entity_dir = os.path.join(RP_DIR, "entity")
    if os.path.isdir(rp_entity_dir):
        for full, rel in pack_files(rp_entity_dir):
            if rel.endswith(".json"):
                doc = load_json(full, errors)
                if isinstance(doc, dict):
                    description = doc.get("minecraft:client_entity", {}).get("description", {})
                    rp_entity_docs.append((full, description))
    rp_entity_ids = {desc.get("identifier") for _, desc in rp_entity_docs if desc.get("identifier")}

    for identifier in sorted(bp_entity_ids - rp_entity_ids):
        errors.append("entity %s has no client entity in the resource pack" % identifier)
    for identifier in sorted(rp_entity_ids - bp_entity_ids):
        errors.append("client entity %s has no entity definition in the behavior pack" % identifier)

    # Resource identifiers defined across the resource pack.
    geometries = set()
    animations = set()
    animation_controllers = set()
    render_controllers = set()
    for (pack_dir, rel), doc in parsed.items():
        if pack_dir != RP_DIR or not isinstance(doc, dict):
            continue
        if rel.startswith("models/"):
            geometries |= collect_geometry_identifiers(doc)
        if rel.startswith("animations/"):
            animations |= collect_named_blocks(doc, "animations")
        if rel.startswith("animation_controllers/"):
            animation_controllers |= collect_named_blocks(doc, "animation_controllers")
        if rel.startswith("render_controllers/"):
            render_controllers |= collect_named_blocks(doc, "render_controllers")

    if not geometries:
        errors.append("no geometry identifiers found under %s/models" % RP_DIR)

    # Client entity references must resolve inside the resource pack.
    for full, desc in rp_entity_docs:
        identifier = desc.get("identifier", full)
        for name, texture_path in (desc.get("textures") or {}).items():
            texture_file = os.path.join(RP_DIR, texture_path + ".png")
            if not os.path.isfile(texture_file):
                errors.append("client entity %s: texture %s -> missing %s" % (identifier, name, texture_file))
        for name, geometry in (desc.get("geometry") or {}).items():
            if geometry not in geometries:
                errors.append("client entity %s: geometry %s (%s) is not defined" % (identifier, name, geometry))
        for name, animation in (desc.get("animations") or {}).items():
            if animation not in animations and animation not in animation_controllers:
                errors.append(
                    "client entity %s: animation %s (%s) is not defined" % (identifier, name, animation)
                )
        for controller in render_controller_names(desc.get("render_controllers")):
            if controller not in render_controllers:
                errors.append("client entity %s: render controller %s is not defined" % (identifier, controller))
        spawn_egg = desc.get("spawn_egg")
        if isinstance(spawn_egg, dict) and not (spawn_egg.get("base_color") and spawn_egg.get("overlay_color")):
            errors.append("client entity %s: spawn_egg needs base_color and overlay_color" % identifier)

    # EN_US strings used by the behavior pack must be defined.
    lang_path = os.path.join(RP_DIR, "texts", "en_US.lang")
    lang_keys = set()
    if not os.path.isfile(lang_path):
        errors.append("missing %s" % lang_path)
    else:
        for line in read_text(lang_path).splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                lang_keys.add(line.split("=", 1)[0].strip())

    used_text_keys = set()
    for doc in bp_entity_docs:
        collect_interact_text_keys(doc, used_text_keys)
    for key in sorted(used_text_keys):
        if key not in lang_keys:
            errors.append("en_US.lang is missing key %s used by an entity" % key)
    for identifier in sorted(bp_entity_ids):
        if ("entity.%s.name" % identifier) not in lang_keys:
            errors.append("en_US.lang is missing entity.%s.name" % identifier)
        if ("item.spawn_egg.entity.%s.name" % identifier) not in lang_keys:
            errors.append("en_US.lang is missing item.spawn_egg.entity.%s.name" % identifier)

    return errors


def write_zip(zip_path, entries):
    os.makedirs(os.path.dirname(zip_path), exist_ok=True)
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for full, arcname in entries:
            archive.write(full, arcname)


def build():
    bp_entries = pack_files(BP_DIR)
    rp_entries = pack_files(RP_DIR)

    addon_entries = [(full, "player2_bp/" + rel) for full, rel in bp_entries]
    addon_entries += [(full, "player2_rp/" + rel) for full, rel in rp_entries]
    write_zip(ADDON_PATH, addon_entries)
    write_zip(BP_PACK_PATH, [(full, rel) for full, rel in bp_entries])
    write_zip(RP_PACK_PATH, [(full, rel) for full, rel in rp_entries])

    for path, count in (
        (ADDON_PATH, len(addon_entries)),
        (BP_PACK_PATH, len(bp_entries)),
        (RP_PACK_PATH, len(rp_entries)),
    ):
        print("built %s (%d files, %d bytes)" % (path, count, os.path.getsize(path)))

    # Versioned copies make it obvious in a phone's Downloads folder which file
    # is the newest one, since the stable names never change between releases.
    bp_manifest = load_json(os.path.join(BP_DIR, "manifest.json"), [])
    version = ".".join(str(part) for part in (bp_manifest or {}).get("header", {}).get("version", []))
    if version:
        for source, template in (
            (ADDON_PATH, os.path.join(BUILD_DIR, "Player2-v%s.mcaddon")),
            (BP_PACK_PATH, os.path.join(BUILD_DIR, "Player2-BP-v%s.mcpack")),
            (RP_PACK_PATH, os.path.join(BUILD_DIR, "Player2-RP-v%s.mcpack")),
        ):
            target = template % version
            shutil.copyfile(source, target)
            print("built %s (%d bytes)" % (target, os.path.getsize(target)))


def main(argv):
    errors = validate()
    if errors:
        print("validation failed:")
        for error in errors:
            print("  - %s" % error)
        return 1
    print("validation passed")
    if "--check" in argv:
        return 0
    build()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
