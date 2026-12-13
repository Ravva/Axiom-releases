"""No credentials, network or real release actions. Reuse the production seal algorithm."""
import copy
import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

import recover_desktop as recovery
from recover_desktop import TAG, TARGET, DRAFT, BUILD, BRANCH, REPO, sha, gate


class Recovery(unittest.TestCase):
    def setUp(self):
        self.rev, source = "e" * 40, "a" * 40
        self.alias = "untagged-fixture"
        self.notes = "Notes\n<!-- install -->\nInstallation"
        files = set(gate.routes(TAG[1:]).values())
        names = files | {f"{f}.sig" for f in files} | {
            f"Axiom_{TAG[1:]}_aarch64.dmg", f"Axiom_{TAG[1:]}_x64.dmg", "latest.json"}
        row = dict(id=DRAFT, name=f"Axiom {TAG}", draft=True, tag_name=TAG,
                   published_at=None, prerelease=False, body=self.notes, target_commitish=TARGET)
        row["assets"] = [dict(id=i, name=n, state="uploaded", size=1, digest="sha256:" + sha(n))
                         for i, n in enumerate(sorted(names), 1)]
        fileset = gate.check_release([row], DRAFT, TARGET, TAG, self.notes)
        seal = gate.stamp(row, fileset, source, self.notes, True, "")
        row.update(name=f"Axiom {TAG} [desktop:{seal}]", tag_name=self.alias)
        self.row, self.seal = row, seal
        self.run = dict(id=BUILD, head_sha=TARGET, head_branch="main", event="workflow_dispatch",
                        path=".github/workflows/build.yml", run_attempt=1, conclusion="success")
        self.responses = {f"actions/runs/{BUILD}": self.run, "branches/main": {"commit": {"sha": TARGET}},
                          f"git/ref/heads/{BRANCH}": {"object": {"sha": self.rev}},
                          "releases/latest": {"tag_name": "v0.8.6", "id": 475239104},
                          "git/matching-refs/tags/" + TAG: [], "releases": [[row]]}
        self.writes = []
        self.env = dict(GITHUB_REPOSITORY=REPO, GITHUB_ACTOR="Ravva", SOURCE_SHA=source,
                        GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_RUN_ATTEMPT="1",
                        GITHUB_REF=f"refs/heads/{BRANCH}", GITHUB_JOB="recover", GITHUB_SHA=self.rev,
                        TAG=TAG, DRAFT_ID=str(DRAFT), DESKTOP_ONLY="true",
                        RECEIPT="PUBLISH-LATEST:" + self.rev + ":" + seal)
        self.enterContext(patch.object(recovery, "BOUND", sha(source + ":" + seal)))
        self.enterContext(patch.object(recovery, "PLACEHOLDER", sha(self.alias)))
        self.enterContext(patch.object(recovery, "api", self.api))
        self.enterContext(patch("subprocess.run", side_effect=AssertionError("unexpected external call")))
        self.repository = self.enterContext(patch("subprocess.check_output", return_value=b'{"default_branch":"main"}'))
        self.enterContext(patch.object(Path, "read_text", lambda p, **kw: self.notes if p.name == "notes.md"
                                else json.dumps(dict(version=TAG[1:], plugins={"updater": {"pubkey": "fixture"}}))))
        self.download = self.enterContext(patch.object(recovery, "download"))
        self.crypto = self.enterContext(patch.object(gate, "check_files"))

    def api(self, path, *args):
        if path == f"releases/{DRAFT}":
            self.writes.append(args)
            self.assertEqual(self.crypto.call_count, 1)
            self.assertEqual(self.repository.call_count, 2)
            self.responses["releases/latest"] = {"id": DRAFT}
            self.responses[f"commits/{TAG}"] = {"sha": TARGET}
            return dict(self.row, name=f"Axiom {TAG}", tag_name=TAG, draft=False, published_at="now")
        return self.responses[path]

    def execute(self, **overrides):
        with patch.dict(os.environ, self.env | overrides, clear=True):
            recovery.main()

    def rejects(self, **options):
        with self.assertRaises((ValueError, PermissionError)):
            self.execute(**options)
        self.assertFalse(self.writes)

    def test_validate_only(self):
        self.execute(RECEIPT=self.rev + ":" + self.seal)
        self.assertEqual(self.crypto.call_count, 1)
        self.assertEqual(self.repository.call_count, 2)
        self.assertFalse(self.writes)

    def test_one_explicit_patch_after_two_snapshots(self):
        self.execute()
        self.assertEqual(self.writes, [("-X", "PATCH", "-f", f"tag_name={TAG}", "-f",
                           f"target_commitish={TARGET}", "-f", f"name=Axiom {TAG}",
                           "-F", "draft=false", "-F", "prerelease=false", "-f", "make_latest=true")])

    def test_input_cannot_escalate_or_float(self):
        for key, value in dict(GITHUB_JOB="validate", GITHUB_ACTOR="other", GITHUB_REPOSITORY="fork",
                               GITHUB_EVENT_NAME="push", GITHUB_REF="refs/heads/main", GITHUB_SHA="0"*40,
                               GITHUB_RUN_ATTEMPT="2", DRAFT_ID="2", SOURCE_SHA="f"*40,
                               DESKTOP_ONLY="false", TAG="v0.8.7", RECEIPT=self.seal).items():
            with self.subTest(key=key):
                self.rejects(**{key: value})
        self.rejects(RECEIPT="PUBLISH-LATEST:" + self.rev + ":" + "0"*64)
        self.download.assert_not_called()

    def test_no_fallback_for_limited_token_or_duplicate(self):
        for rows in ([], [[self.row, self.row]], [[self.row, dict(self.row, id=1, tag_name=TAG)]]):
            self.responses["releases"] = rows
            self.rejects()
        self.download.assert_not_called()

    def test_identity_and_seal(self):
        for key, value in dict(draft=False, prerelease=True, published_at="yesterday", id=2,
                               name="relabelled", target_commitish=self.rev, body="different",
                               tag_name=TAG, assets=self.row["assets"][:-1]).items():
            with self.subTest(key=key), patch.dict(self.row, {key: value}):
                self.rejects()
        with patch.dict(self.row, tag_name="untagged-other"):
            self.rejects()
        for key, value in dict(id=63, size=9, digest="sha256:" + sha("different")).items():
            with patch.dict(self.row["assets"][0], {key: value}):
                self.rejects()
        self.download.assert_not_called()

    def test_no_retagging_or_wrong_baseline(self):
        for path, state in [("branches/main", {"commit": {"sha": self.rev}}),
                            (f"git/ref/heads/{BRANCH}", {"object": {"sha": TARGET}}),
                            ("git/matching-refs/tags/" + TAG, [{}]),
                            ("releases/latest", {"id": 6, "tag_name": "v0.8.6"}),
                            (f"actions/runs/{BUILD}", dict(self.run, conclusion="failure"))]:
            with patch.dict(self.responses, {path: state}):
                self.rejects()
        self.repository.return_value = b'{"default_branch":"changed"}'
        self.rejects()
        self.download.assert_not_called()

    def test_failures_and_second_snapshot(self):
        self.download.side_effect = PermissionError("missing access")
        self.rejects()
        self.download.side_effect = None
        self.crypto.side_effect = ValueError("bad signature")
        self.rejects()
        for change in (lambda: self.row.update(draft=False), lambda: self.row["assets"][0].update(id=42),
                       lambda: self.responses["git/matching-refs/tags/" + TAG].append({})):
            self.responses["releases"] = [[self.row]]
            saved = copy.deepcopy(self.row)
            self.crypto.side_effect = lambda *args: change()
            self.rejects()
            self.row.update(saved)


if __name__ == "__main__":
    unittest.main()
