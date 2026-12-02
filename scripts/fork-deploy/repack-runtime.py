"""Assemble the zh-0.7.5 runtime from the official unpacked release + the fork build.

Additive only: the official unpacked tree and every existing runtime stay untouched.
  1. copytree official LearnHarness -> destination (symlinks preserved)
  2. rewrite dest app.asar: swap in the fork's electron/{main,chatgpt,subscriptions}.cjs
     (with the updater gate disabled per the r4 ruling), stamp package.json 0.7.5
  3. replace dest resources/server/standalone with the fresh .next/standalone
Usage: python3 repack_r5.py DEST_DIR
"""
import json, struct, hashlib, shutil, sys
from pathlib import Path

fork = Path.home() / "Documents/Codex/2026-11-30/learnharness-local-check/work/source-review"
asar_path = next(
	(p for p in (Path.home() / "Documents/Codex/2026-11-30/learnharness-local-check/work/release-unpacked/opt/LearnHarness").rglob("app.asar") if p.is_file()),
	None,
)
dest = Path(sys.argv[1])
assert asar_path is not None and fork.is_dir() and not dest.exists(), "preconditions"
official_root = asar_path.parents[1]  # .../opt/LearnHarness

main_src = (fork / "electron/main.cjs").read_text()
assert main_src.count("if (!app.isPackaged) {") == 1, "updater gate anchor must occur exactly once"
main_body = main_src.replace(
	"if (!app.isPackaged) {",
	"if (true) { // Local fork distribution (0.7.5): updater intentionally disabled.",
).encode()
SWAPS = {
	"electron/main.cjs": main_body,
	"electron/chatgpt.cjs": (fork / "electron/chatgpt.cjs").read_bytes(),
	"electron/subscriptions.cjs": (fork / "electron/subscriptions.cjs").read_bytes(),
}

shutil.copytree(official_root, dest, symlinks=True)
archive = dest / "resources/app.asar"
raw = archive.read_bytes()
header_size = struct.unpack_from("<I", raw, 4)[0]
text_size = struct.unpack_from("<I", raw, 12)[0]
header = json.loads(raw[16:16 + text_size])
data = raw[8 + header_size:]

chunks = []
offset = 0
changed = []

def transform(name, body):
	if name in SWAPS:
		return SWAPS[name]
	if name == "package.json":  # the ASAR's pruned package.json: version stamp only
		s = body.decode()
		assert s.count('"version": "0.7.0"') == 1, "asar package.json version anchor"
		return s.replace('"version": "0.7.0"', '"version": "0.7.5"').encode()
	return body

def visit(node, prefix=""):
	global offset
	for name, item in node.get("files", {}).items():
		full = prefix + name
		if "files" in item:
			visit(item, full + "/")
		elif "offset" in item and not item.get("unpacked"):
			original = data[int(item["offset"]):int(item["offset"]) + item["size"]]
			body = transform(full, original)
			if body != original:
				changed.append(full)
				if "integrity" in item:
					block = item["integrity"].get("blockSize", 4194304)
					item["integrity"] = {
						"algorithm": "SHA256",
						"hash": hashlib.sha256(body).hexdigest(),
						"blockSize": block,
						"blocks": [hashlib.sha256(body[i:i + block]).hexdigest() for i in range(0, len(body), block)],
					}
			item["offset"] = str(offset)
			item["size"] = len(body)
			chunks.append(body)
			offset += len(body)

visit(header)
assert set(changed) == {"electron/main.cjs", "electron/chatgpt.cjs", "electron/subscriptions.cjs", "package.json"}, changed

h = json.dumps(header, separators=(",", ":"), ensure_ascii=False).encode()
pad = (-len(h)) % 4
block = struct.pack("<II", len(h) + pad + 4, len(h)) + h + b"\0" * pad
archive.write_bytes(struct.pack("<II", 4, len(block)) + block + b"".join(chunks))

# 3) fresh server payload
server_dest = dest / "resources/server/standalone"
shutil.rmtree(server_dest)
shutil.copytree(fork / ".next/standalone", server_dest, symlinks=True)

(dest / "zh-build.json").write_text(json.dumps({
	"baseVersion": "0.7.5",
	"source": "fork ebddde2 (source-level zh + teaching cadence), built from source-review",
	"changed": changed,
	"autoUpdate": False,
	"asarSHA256": hashlib.sha256(archive.read_bytes()).hexdigest(),
}, ensure_ascii=False, indent=2) + "\n")
print("Created", dest, "| asar files:", len(chunks), "| changed:", changed)
