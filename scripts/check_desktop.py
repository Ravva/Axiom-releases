"""Read-only final gate for a full, desktop-only draft. No publish API here."""
import base64
import hashlib
import json
import os
import re
import subprocess
import tempfile
from datetime import datetime
from pathlib import Path

REPO = "Ravva/Axiom-releases"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def version(tag):
    require(re.fullmatch(r"v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}", tag, re.ASCII), "Invalid tag")
    return tuple(map(int, tag[1:].split(".")))


def routes(v):
    exe = f"Axiom_{v}_x64-setup.exe"
    image = f"Axiom_{v}_amd64.AppImage"
    return {
        "windows-x86_64": exe,
        "windows-x86_64-nsis": exe,
        "windows-x86_64-msi": f"Axiom_{v}_x64_en-US.msi",
        "darwin-x86_64": "Axiom_x64.app.tar.gz",
        "darwin-x86_64-app": "Axiom_x64.app.tar.gz",
        "darwin-aarch64": "Axiom_aarch64.app.tar.gz",
        "darwin-aarch64-app": "Axiom_aarch64.app.tar.gz",
        "linux-x86_64": image,
        "linux-x86_64-appimage": image,
        "linux-x86_64-deb": f"Axiom_{v}_amd64.deb",
        "linux-x86_64-rpm": f"Axiom-{v}-1.x86_64.rpm",
    }


def unique(items):
    result = dict(items)
    require(len(items) == len(result), "Duplicate manifest key")
    return result


def normalized(body):
    return body.replace("\r\n", "\n").rstrip("\n")


def check_release(drafts, draft_id, sha, tag, notes):
    require(len(drafts) == 1, "Expected exactly one matching draft")
    release = drafts[0]
    require(release["id"] == draft_id and release["draft"] is True
            and release["prerelease"] is False and release["tag_name"] == tag
            and release["target_commitish"] == sha, "Draft identity mismatch")
    require(normalized(release["body"]) == notes and notes.count("<!-- install -->") == 1
            and all(part.strip() for part in notes.split("<!-- install -->")),
            "Release notes differ from reviewed source")
    v = tag[1:]
    files = set(routes(v).values())
    names = files | {f"{f}.sig" for f in files} | {
        f"Axiom_{v}_aarch64.dmg", f"Axiom_{v}_x64.dmg", "latest.json",
    }
    assets = release["assets"]
    require(len(assets) == len(names) and {a["name"] for a in assets} == names,
            "Missing, duplicate or unexpected asset")
    require(all(a["state"] == "uploaded" and a["size"] > 0 and
                re.fullmatch("sha256:[0-9a-f]{64}", a["digest"] or "") for a in assets),
            "Incomplete asset or missing digest")
    return {a["name"]: (a["id"], a["size"], a["digest"]) for a in assets}


def verify_signature(package, pubkey, signature, v):
    with tempfile.TemporaryDirectory() as work:
        key = Path(work) / "tauri.pub"
        sig = Path(work) / "package.minisig"
        key.write_bytes(base64.b64decode(pubkey, validate=True))
        sig.write_bytes(base64.b64decode(signature, validate=True))
        subprocess.run(["minisign", "-Vm", str(package), "-p", str(key), "-x", str(sig), "-q"],
                       check=True, stdout=subprocess.DEVNULL)
        # Only trust the version after minisign authenticated the comment and file.
        comment = sig.read_text(encoding="utf-8").splitlines()[2]
        # macOS signs before tauri-action adds the architecture to the name.
        original = {package.name}
        if package.name.endswith(".app.tar.gz"):
            original.add("Axiom.app.tar.gz")
        match = re.fullmatch(r"trusted comment: timestamp:[0-9]+\tfile:([^\t]+)\tversion:([^\t]+)", comment)
        require(match and match[1] in original and match[2] == v, "Signed name or version mismatch")


def check_files(directory, assets, tag, notes, pubkey):
    for name, (_, size, digest) in assets.items():
        path = directory / name
        require(path.stat().st_size == size, f"Size mismatch: {name}")
        with path.open("rb") as f:
            require("sha256:" + hashlib.file_digest(f, "sha256").hexdigest() == digest,
                    f"Digest mismatch: {name}")
    manifest = json.loads((directory / "latest.json").read_text(encoding="utf-8"), object_pairs_hook=unique)
    v = tag[1:]
    require(set(manifest) == {"version", "notes", "pub_date", "platforms"}, "Unexpected manifest keys")
    require(manifest["version"] == v and normalized(manifest["notes"]) == notes, "Manifest mismatch")
    datetime.strptime(manifest["pub_date"], "%Y-%m-%dT%H:%M:%S.%fZ")
    targets = routes(v)
    require(set(manifest["platforms"]) == set(targets), "Expected all eleven updater routes")
    for route, name in targets.items():
        item = manifest["platforms"][route]
        url = f"https://github.com/{REPO}/releases/download/{tag}/{name}"
        sig = (directory / (name + ".sig")).read_text(encoding="ascii").strip()
        require(sig and item == {"url": url, "signature": sig}, f"Invalid updater route: {route}")
    for name in sorted(set(targets.values())):
        sig = (directory / (name + ".sig")).read_text(encoding="ascii").strip()
        verify_signature(directory / name, pubkey, sig, v)


def api(path, *args):
    return json.loads(subprocess.check_output(["gh", "api", f"repos/{REPO}/{path}", *args]))


def stamp(release, assets, source_sha, notes, sealing, receipt):
    # Covers both commits, the draft, its notes, every asset ID and digest.
    # Changing a byte or replacing an asset with an identical one invalidates it.
    tag = release["tag_name"]
    payload = [tag, source_sha, release["target_commitish"], release["id"], notes, assets]
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    name = f"Axiom {tag}"
    sealed = f"{name} [desktop:{digest}]"
    if sealing:
        require(not receipt and release["name"] in (name, sealed), "Refuse to reseal a changed draft")
    else:
        require(receipt == digest and release["name"] == sealed, "Missing or stale Build approval")
    return digest


def site_receipt(tag, source_sha, public_sha, release_id, notes, assets):
    # Portable canonical binding for public readback. The existing seal digest
    # and its approval checks remain unchanged. All non-ASCII prose is hashed.
    bound = ["axiom-site-verified-desktop-v2", tag, source_sha, public_sha, str(release_id),
             hashlib.sha256(notes.encode("utf-8")).hexdigest(),
             [[name, str(aid), str(length), digest] for name, (aid, length, digest) in sorted(assets.items())]]
    return hashlib.sha256(json.dumps(bound, separators=(",", ":"), ensure_ascii=True).encode("ascii")).hexdigest()


def main():
    tag = os.environ["TAG"]
    source = json.loads(Path("src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
    require(source["version"] == tag[1:], "Client/tag mismatch")
    notes = normalized(Path("notes.md").read_text(encoding="utf-8"))

    def snapshot():
        require(version(tag) > version(api("releases/latest")["tag_name"]), "Not a new version")
        require(not api(f"git/matching-refs/tags/{tag}"), "Public tag already exists")
        releases = api("releases", "--paginate", "--slurp")
        rows = [r for page in releases for r in page if r["tag_name"] == tag]
        assets = check_release(rows, int(os.environ["DRAFT_ID"]), os.environ["GITHUB_SHA"], tag, notes)
        digest = stamp(rows[0], assets, os.environ["SOURCE_SHA"], notes,
                       os.environ.get("SEAL_DRAFT") == "true", os.environ.get("RECEIPT", ""))
        return assets, digest

    with tempfile.TemporaryDirectory() as work:
        before, digest = snapshot()
        subprocess.run(["gh", "release", "download", tag, "-R", REPO, "--dir", work],
                       check=True, stdout=subprocess.DEVNULL)
        check_files(Path(work), before, tag, notes, source["plugins"]["updater"]["pubkey"])
        require(snapshot() == (before, digest), "Draft changed while checking signatures")
        # Only a final approved desktop Publish should emit the website receipt.
        out = os.environ.get("AXIOM_SITE_RECEIPT_OUT")
        if out and os.environ.get("SEAL_DRAFT") != "true":
            result = {
                "asset_sha": site_receipt(tag, os.environ["SOURCE_SHA"], os.environ["GITHUB_SHA"],
                                          int(os.environ["DRAFT_ID"]), notes, before),
                "updater_sha": before["latest.json"][2].removeprefix("sha256:"),
            }
            with Path(out).open("x", encoding="ascii") as output:
                json.dump(result, output, separators=(",", ":"))
    print(digest)


if __name__ == "__main__":
    main()
