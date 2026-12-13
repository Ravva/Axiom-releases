"""Offline release checks. Run with python3 -m unittest discover -s scripts."""
import base64
import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import check_desktop as gate


class DesktopRelease(unittest.TestCase):
    tag = "v1.2.3"
    notes = "Changes\n<!-- install -->\nInstallation"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        routes = gate.routes("1.2.3")
        platforms = {}
        for target, name in routes.items():
            (self.root / name).write_bytes(b"fixture")
            comment = f"trusted comment: timestamp:123\tfile:{name}\tversion:1.2.3"
            sig = base64.b64encode(f"comment\nsig\n{comment}\nglobal".encode()).decode()
            (self.root / (name + ".sig")).write_text(sig)
            url = f"https://github.com/{gate.REPO}/releases/download/{self.tag}/{name}"
            platforms[target] = {"url": url, "signature": sig}
        for arch in ("aarch64", "x64"):
            (self.root / f"Axiom_1.2.3_{arch}.dmg").write_bytes(b"fixture")
        self.manifest = dict(version="1.2.3", notes=self.notes, platforms=platforms,
                             pub_date="2026-01-01T00:00:00.000Z")
        self.release = dict(id=1, tag_name=self.tag, target_commitish="a"*40, draft=True,
                            prerelease=False, body=self.notes)
        # No CLI, network, real keys or publishing. Authentication failures propagate.
        self.verify = self.enterContext(patch("check_desktop.subprocess.run"))

    def check(self):
        (self.root / "latest.json").write_text(json.dumps(self.manifest))
        self.release["assets"] = [
            dict(id=i, name=p.name, state="uploaded", size=p.stat().st_size,
                 digest="sha256:" + hashlib.sha256(p.read_bytes()).hexdigest())
            for i, p in enumerate(self.root.iterdir(), 1)
        ]
        files = gate.check_release([self.release], 1, "a"*40, self.tag, self.notes)
        gate.check_files(self.root, files, self.tag, self.notes, "cHVi")

    def test_complete(self):
        self.check()
        self.assertEqual(self.verify.call_count, 7)
        for args, kwargs in self.verify.call_args_list:
            self.assertEqual(args[0][:2], ["minisign", "-Vm"])
            self.assertTrue(kwargs["check"])

    def test_missing_signature_and_route(self):
        platforms = self.manifest["platforms"]
        for target in list(platforms):
            item = platforms.pop(target)
            with self.subTest(target=target), self.assertRaises(ValueError):
                self.check()
            for bad in [{"signature": ""}, {"signature": "bad"}, {"url": "https://invalid.invalid/"}]:
                platforms[target] = item | bad
                with self.subTest(target=target, bad=bad), self.assertRaises(ValueError):
                    self.check()
            platforms[target] = item
        next(self.root.glob("*.sig")).unlink()
        with self.assertRaises(ValueError):
            self.check()

    def test_wrong_version_notes_or_top_level_url(self):
        for key in ("version", "notes", "url"):
            with patch.dict(self.manifest, {key: "wrong"}), self.assertRaises(ValueError):
                self.check()

    def test_wrong_draft(self):
        for key, value in (("id", 2), ("tag_name", "v2"), ("draft", False), ("body", ""),
                           ("prerelease", True), ("target_commitish", "main")):
            with patch.dict(self.release, {key: value}), self.assertRaises(ValueError):
                self.check()
        with self.assertRaises(ValueError):
            gate.check_release([self.release]*2, 1, "a"*40, self.tag, self.notes)

    def test_signature_failure_stops_gate(self):
        self.verify.side_effect = subprocess.CalledProcessError(1, "minisign")
        with self.assertRaises(subprocess.CalledProcessError):
            self.check()

    def test_only_the_same_sealed_draft_can_be_promoted(self):
        release = self.release | {"name": "Axiom " + self.tag}
        assets = {"app": [1, 23, "original"]}
        digest = gate.stamp(release, assets, "b"*40, self.notes, True, "")
        with self.assertRaises(ValueError):
            gate.stamp(release, assets, "b"*40, self.notes, False, digest)
        release["name"] += f" [desktop:{digest}]"
        self.assertEqual(gate.stamp(release, assets, "b"*40, self.notes, False, digest), digest)
        for changed in ({"app": [2, 23, "original"]}, {"app": [1, 23, "tampered"]}):
            with self.assertRaises(ValueError):
                gate.stamp(release, changed, "b"*40, self.notes, False, digest)
            with self.assertRaises(ValueError):
                gate.stamp(release, changed, "b"*40, self.notes, True, "")
        for source, notes, proof in (("x"*40, self.notes, digest), ("b"*40, "edited", digest),
                                     ("b"*40, self.notes, ""), ("b"*40, self.notes, "0"*64)):
            with self.assertRaises(ValueError):
                gate.stamp(release, assets, source, notes, False, proof)
