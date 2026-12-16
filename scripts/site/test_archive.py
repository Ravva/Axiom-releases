from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
from tempfile import TemporaryDirectory
import os,json,io,tarfile,gzip
from archive import MARK, digest, name, pack, check

CTX={"AXIOM_TAG":"v0.9.0","AXIOM_RELEASE_ID":"284","AXIOM_SITE_SHA":"b"*40,"AXIOM_DESKTOP_SHA":"b"*40,"AXIOM_PUBLIC_SHA":"a"*40,"AXIOM_UPDATER_SHA":"5"*64,"AXIOM_ASSET_SHA":"e"*64}
FILES={
 "index.html":b'<figure data-hero-demo></figure><a href="/docs/">guide</a>',
 "changelog/index.html":b'<article><a href="https://github.com/Ravva/Axiom-releases/releases/tag/v0.9.0">Current</a></article><article>Historical</article>',
 "download/index.html":b"<h1>Download</h1>","docs/index.html":b"<h1>Docs</h1>",
 "docs/schedule/manual/index.html":b"<h1>Manual</h1>","docs/schedule/automatic/index.html":b"<h1>Automatic</h1>",
 "docs/reports/index.html":b"<h1>Reports</h1>","docs/start/index.html":b"<h1>Start</h1>",
 "sitemap.xml":b"<sitemap/>","api/search.json":b'["'+b"aaa"*40+b'"]',"theme.js":b"// fixture\n"
}
class SiteArchiveTests(TestCase):
 def setUp(self):
  self.tmp=TemporaryDirectory()
  self.addCleanup(self.tmp.cleanup)
  self.root=Path(self.tmp.name)
 def source(self,folder,change=None):
  dest=self.root/folder
  for f,b in FILES.items():
   p=dest/f;p.parent.mkdir(parents=True,exist_ok=True)
   p.write_bytes(b if not change else change(f,b))
  return dest
 def test_reproducible_archive_and_exact_output_proof(self):
  for i in [1,2]:
   with patch.dict(os.environ,{**CTX},clear=True):
    pack(self.source("src"+str(i)),self.root/str(i))
  p=self.root/"1/proof.json";z=self.root/"1/site.tar.gz"
  self.assertEqual(p.read_bytes(),(self.root/"2/proof.json").read_bytes())
  self.assertEqual(z.read_bytes(),(self.root/"2/site.tar.gz").read_bytes())
  receipt=json.loads(p.read_bytes())
  self.assertIn(MARK,receipt["files"])
  self.assertEqual(receipt["archiveSha"],digest(z.read_bytes()))
  check(z,p,"source")
  out=self.root/"actual-output.tar.gz"
  with tarfile.open(z) as tf, tarfile.open(out,"w:gz") as built:
   for row in tf:
    built.addfile(row,tf.extractfile(row))
   b=b"fixture Appwrite wrapper";m=tarfile.TarInfo("./.open-runtimes");m.size=len(b)
   built.addfile(m,io.BytesIO(b))
  check(out,p,"output",self.root/"exact")
  self.assertFalse((self.root/"exact/.open-runtimes").exists())
  self.assertEqual((self.root/"exact/index.html").read_bytes(),FILES["index.html"])
 def test_disagreeing_approved_release_prevents_pack(self):
  dest=self.source("src")
  with patch.dict(os.environ,{**CTX,"AXIOM_TAG":"v0.9.1"},clear=True),self.assertRaises(AssertionError):
   pack(dest,self.root/"out")
  self.assertFalse((self.root/"out").exists())
 def test_broken_local_link_prevents_pack(self):
  dest=self.source("src",lambda p,b:b.replace(b'href="/docs/"',b'href="/no-such-doc/"'))
  with patch.dict(os.environ,CTX,clear=True),self.assertRaises(AssertionError):
   pack(dest,self.root/"out")
 def test_changed_archive_has_no_proof(self):
  dest=self.source("src")
  with patch.dict(os.environ,CTX,clear=True):
   pack(dest,self.root/"pack")
  z=self.root/"pack/site.tar.gz"
  z.write_bytes(z.read_bytes()+b"changed")
  with self.assertRaises(AssertionError):
   check(z,self.root/"pack/proof.json","source")
 def test_only_public_paths_pass_scope(self):
  for p in (".env.local","data/nominal/.git/config","node_modules/site.mjs"):
   with self.subTest(p=p),self.assertRaises(AssertionError):
    name(p)
  self.assertEqual(name("docs/schedule/automatic/index.html"),"docs/schedule/automatic/index.html")
