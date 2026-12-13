"""One-off recovery of the sealed desktop-only Build. Never edit the draft to retag it first."""
import hashlib
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

import check_desktop as gate
from check_desktop import REPO, api, require

TAG = "v0.8.8"
DRAFT = 480493639
BUILD = 49121394759
TARGET = "5f65fdb3bebfaa832f044eb9c3f43b2fc1afc503"
BRANCH = "fix/recover-v0.8.8"
# Pin the exact private source SHA + seal and the one observed server-assigned
# placeholder without copying any of those values into this public branch.
BOUND = "900c69ae3c9823ea13b7ed56161178ee63cdce64e4b5f4ee241d703912e4e372"
PLACEHOLDER = "8c2643d0d6a92ef1738b23e8a4205af50d0a0eb7bfc5ba62cbeb5ce92d429bb2"


def sha(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def intent(env):
    expected = dict(GITHUB_REPOSITORY=REPO, GITHUB_ACTOR="Ravva",
                    GITHUB_REF=f"refs/heads/{BRANCH}", GITHUB_EVENT_NAME="workflow_dispatch",
                    GITHUB_RUN_ATTEMPT="1", GITHUB_JOB="recover", TAG=TAG,
                    DRAFT_ID=str(DRAFT), DESKTOP_ONLY="true")
    require(all(env.get(k) == v for k, v in expected.items()), "Wrong recovery context")
    promote = env["RECEIPT"].startswith("PUBLISH-LATEST:")
    source, revision = env["SOURCE_SHA"], env["GITHUB_SHA"]
    prefix = ("PUBLISH-LATEST:" if promote else "") + revision + ":"
    receipt = env["RECEIPT"].removeprefix(prefix)
    require(env["RECEIPT"] == prefix + receipt and
            re.fullmatch("[0-9a-f]{40}", revision) and re.fullmatch("[0-9a-f]{40}", source)
            and re.fullmatch("[0-9a-f]{64}", receipt) and sha(source + ":" + receipt) == BOUND,
            "Missing approval, incorrect recovery SHA or wrong Build")
    return promote, source, revision, receipt


def snapshot(source, revision, receipt, notes):
    run = api(f"actions/runs/{BUILD}")
    expected = dict(id=BUILD, head_sha=TARGET, head_branch="main", event="workflow_dispatch",
                    run_attempt=1, path=".github/workflows/build.yml", conclusion="success")
    require(all(run.get(k) == v for k, v in expected.items()), "Sealed Build changed")
    require(api(f"git/ref/heads/{BRANCH}")["object"]["sha"] == revision, "Recovery ref changed")
    latest = api("releases/latest")
    require(api("branches/main")["commit"]["sha"] == TARGET and latest["id"] == 475239104
            and latest["tag_name"] == "v0.8.6", "Default branch or Latest changed")
    repo = json.loads(subprocess.check_output(["gh", "api", f"repos/{REPO}"]))
    require(repo["default_branch"] == "main", "Default branch changed")

    rows = [r for page in api("releases", "--paginate", "--slurp") for r in page
            if r["id"] == DRAFT or r["tag_name"] == TAG or sha(r["tag_name"]) == PLACEHOLDER]
    require(len(rows) == 1 and rows[0]["id"] == DRAFT and
            sha(rows[0]["tag_name"]) == PLACEHOLDER and rows[0]["published_at"] is None,
            "Cannot identify one exact unpublished placeholder; no fallback")
    # Recover only the original tag in memory. All signed inputs, including the
    # original workflow's target, are checked by the unmodified Build validator.
    projected = dict(rows[0], tag_name=TAG)
    assets = gate.check_release([projected], DRAFT, TARGET, TAG, notes)
    gate.stamp(projected, assets, source, notes, False, receipt)
    require(not api("git/matching-refs/tags/" + TAG), "Release tag already exists")
    return assets


def download(directory, assets):
    # The untagged draft cannot be addressed as a release by the intended tag.
    for name, (asset_id, _, _) in assets.items():
        with (directory / name).open("xb") as file:
            subprocess.run(["gh", "api", "-H", "Accept: application/octet-stream",
                            f"repos/{REPO}/releases/assets/{asset_id}"], check=True, stdout=file)


def publish(assets, notes):
    result = api(f"releases/{DRAFT}", "-X", "PATCH", "-f", f"tag_name={TAG}",
                 "-f", f"target_commitish={TARGET}", "-f", f"name=Axiom {TAG}",
                 "-F", "draft=false", "-F", "prerelease=false", "-f", "make_latest=true")
    require(result["id"] == DRAFT and result["draft"] is False and result["published_at"]
            and result["prerelease"] is False and result["target_commitish"] == TARGET
            and result["tag_name"] == TAG and result["name"] == f"Axiom {TAG}"
            and gate.normalized(result["body"]) == notes and len(result["assets"]) == len(assets)
            and all(a["state"] == "uploaded" for a in result["assets"])
            and {a["name"]: (a["id"], a["size"], a["digest"]) for a in result["assets"]} == assets,
            "Unexpected response after publish; inspect manually, do not retry")
    require(api("commits/" + TAG)["sha"] == TARGET
            and api("releases/latest")["id"] == DRAFT, "Verify tag and Latest, do not retry")


def main():
    promote, source, revision, receipt = intent(os.environ)
    config = json.loads(Path("src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
    require(config["version"] == TAG[1:], "Client/tag mismatch")
    notes = gate.normalized(Path("notes.md").read_text(encoding="utf-8"))
    before = snapshot(source, revision, receipt, notes)
    with tempfile.TemporaryDirectory() as work:
        download(Path(work), before)
        gate.check_files(Path(work), before, TAG, notes, config["plugins"]["updater"]["pubkey"])
    require(before == snapshot(source, revision, receipt, notes), "Draft changed")
    if promote:
        publish(before, notes)
        print("Published the exact sealed desktop release, no Web call.")
    else:
        print("17 assets, 11 routes, 7 updater signatures and Build seal verified. No changes.")


if __name__ == "__main__":
    main()
