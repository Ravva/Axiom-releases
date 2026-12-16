from pathlib import Path, PurePosixPath
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, unquote
import gzip, hashlib, io, json, os, re, sys, tarfile

MARK = ".well-known/axiom-site-release.json"
HOME = "https://axiom.ravva.su/"
MAX = 5 * 1024 * 1024
DENY = (b"APPWRITE_API_KEY=", b"GITHUB_TOKEN=", b"-----BEGIN PRIVATE KEY", b"C:\\Users\\", b"file:///C:/Users/")
HASH_KEYS={"sourceSha":"AXIOM_SITE_SHA","desktopSha":"AXIOM_DESKTOP_SHA","publicSha":"AXIOM_PUBLIC_SHA",
           "updaterSha":"AXIOM_UPDATER_SHA","assetSha":"AXIOM_ASSET_SHA"}
if not __debug__: raise RuntimeError("Archive verification must not run with assertions disabled.")

def digest(x):
    return hashlib.sha256(x).hexdigest()

def serial(x):
    return (json.dumps(x, sort_keys=True, separators=(",", ":"), ensure_ascii=True) + "\n").encode()

def name(p):
    assert re.fullmatch(r"[a-zA-Z0-9._/-]{1,240}", p) and PurePosixPath(p).as_posix() == p
    assert not p.startswith("/") and not {"..", ".git", "node_modules", ".open-runtimes"} & set(p.split("/"))
    assert not any(part.lower().startswith(".env") for part in p.split("/"))
    return p

def safe_file(body, path):
    assert 0 < len(body) < MAX and not any(x in body for x in DENY), path
    return body

def disk(d):
    out = {}
    d = d.resolve()
    for f in d.rglob("*"):
        assert not f.is_symlink() and f.resolve().is_relative_to(d), f
        if not f.is_file(): continue
        p = name(f.relative_to(d).as_posix())
        out[p] = safe_file(f.read_bytes(), p)
    assert 0 < len(out) <= 1000 and sum(map(len,out.values())) <= 64 * 1024 * 1024
    return out

class Doc(HTMLParser):
    def __init__(self,body):
        super().__init__()
        self.anchors=set()
        self.refs=[]
        self.feed(body.decode("utf-8"))
    def handle_starttag(self,k,attrs):
        q=dict(attrs)
        if q.get("id"): self.anchors.add(q["id"])
        if k in {"a","link","script","img","video","source"}:
            ref=q.get("href") or q.get("src")
            if ref: self.refs.append(ref)

def audit(out,tag):
    must=["index.html","changelog/index.html","download/index.html","docs/index.html",
          "docs/schedule/manual/index.html","docs/schedule/automatic/index.html","docs/reports/index.html",
          "docs/start/index.html","sitemap.xml","api/search.json","theme.js"]
    assert all(f in out for f in must)
    html = {f: Doc(body) for f,body in out.items() if f.endswith(".html")}
    entries=re.findall(rb"<article\b.*?</article>",out["changelog/index.html"],re.S)
    assert entries and (("https://github.com/Ravva/Axiom-releases/releases/tag/"+tag).encode()+b'"') in entries[0]
    assert len(entries)>=2 and b"data-hero-demo" in out["index.html"] and len(out["api/search.json"])>100
    refs=0
    for f,d in html.items():
        for ref in d.refs:
            u=urlsplit(urljoin(HOME+f.removesuffix("index.html"),ref))
            if u.hostname!="axiom.ravva.su": continue
            assert u.scheme=="https" and not u.port
            p=unquote(u.path).lstrip("/")
            k=p+"index.html" if not p or p.endswith("/") else (p if p in out else p+"/index.html")
            if f=="404.html" and k=="404/index.html" and not u.fragment: continue
            assert k in out,(f,ref,k)
            if u.fragment and k in html: assert unquote(u.fragment) in html[k].anchors,(f,ref,k,u.fragment)
            refs+=1
    return refs

def pack(d, dest):
    claim={"tag":os.environ["AXIOM_TAG"],"releaseId":os.environ["AXIOM_RELEASE_ID"],
           **{k:os.environ[e] for k,e in HASH_KEYS.items()}}
    assert re.fullmatch(r"v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}",claim["tag"])
    assert re.fullmatch(r"[1-9]\d{0,15}",claim["releaseId"])
    for k in HASH_KEYS: assert re.fullmatch(r"[a-f0-9]{40}" if k in ("sourceSha","desktopSha","publicSha") else r"[a-f0-9]{64}",claim[k])
    assert not dest.exists()
    assert d.is_dir() and MARK not in disk(d)
    f=d/MARK
    f.parent.mkdir(exist_ok=True)
    data=disk(d)
    refs=audit(data,claim["tag"])
    manifest={k:digest(v) for k,v in sorted(data.items())}
    marker={"format":2,**claim,"contentSha":digest(serial(manifest))}
    f.write_bytes(serial(marker))
    data=disk(d)
    manifest[MARK]=digest(data[MARK])
    dest.mkdir()
    with (dest/"site.tar.gz").open("xb") as z, gzip.GzipFile(filename="",mode="wb",mtime=0,fileobj=z) as gz, tarfile.open(fileobj=gz,mode="w", format=tarfile.USTAR_FORMAT) as pack:
        for k,b in sorted(data.items()):
            item=tarfile.TarInfo("./"+k)
            item.size=len(b);item.mtime=0;item.mode=0o644
            pack.addfile(item,io.BytesIO(b))
    z=dest/"site.tar.gz"
    assert 0<z.stat().st_size<MAX-4096
    proof={"marker":marker,"files":manifest,"archiveSha":digest(z.read_bytes()),"archiveSize":z.stat().st_size,"validatedLinks":refs}
    (dest/"proof.json").write_bytes(serial(proof))
    check(z,dest/"proof.json","source")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"],"a",encoding="ascii") as f:
            f.write("archive_sha="+proof["archiveSha"]+"\nproof_sha="+digest((dest/"proof.json").read_bytes())+"\n")
    print("Packed and checked",len(data),"files;",refs,"links/anchors; archive",proof["archiveSha"])

def check(z,proof,role,output=None):
    info=json.loads(proof.read_text("utf-8"))
    manifest=info["files"]
    assert MARK in manifest and all(name(k)==k and re.fullmatch("[a-f0-9]{64}",v) for k,v in manifest.items())
    assert len(manifest)<=1000 and len(manifest)>0 and 0<z.stat().st_size<MAX
    if role=="source": assert digest(z.read_bytes())==info["archiveSha"] and z.stat().st_size==info["archiveSize"]
    assert role in {"source","output"}
    files={}
    metadata=0
    with tarfile.open(z) as tf:
        expanded=0
        for i in tf:
            if i.isdir(): continue
            assert i.isfile() and 0<i.size<MAX
            expanded+=i.size
            assert expanded<=64*1024*1024 and len(files)<=len(manifest)
            p=i.name.removeprefix("./")
            if role=="output" and p==".open-runtimes":
                metadata+=1
                assert metadata<=1 and i.size<=64*1024
                continue
            name(p)
            assert p in manifest and p not in files
            b=safe_file(tf.extractfile(i).read(),p)
            assert digest(b)==manifest[p],p
            files[p]=b
    assert files.keys()==manifest.keys()
    assert json.loads(files[MARK])==info["marker"]
    assert digest(serial({k:v for k,v in manifest.items() if k!=MARK}))==info["marker"]["contentSha"]
    if output:
        output.mkdir(exist_ok=False)
        for k,b in files.items():
            f=output/k
            assert f.resolve().is_relative_to(output.resolve())
            f.parent.mkdir(exist_ok=True,parents=True)
            with f.open("xb") as h: h.write(b)
    print("Verified",role,len(files),"exact static files (Appwrite wrapper files",metadata,")")

if __name__=="__main__":
    cmd,*args=sys.argv[1:]
    if cmd=="pack": pack(*map(Path,args))
    elif cmd=="check":
        z,p,role,*rest=args
        assert len(rest)<=1
        check(Path(z),Path(p),role,Path(rest[0]) if rest else None)
    else: raise SystemExit("usage: pack DIST ARTIFACT | check ARCHIVE PROOF source|output [EXTRACT]")
