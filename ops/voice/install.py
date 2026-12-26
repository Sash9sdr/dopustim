"""Install the offline bundle on the approved host. Never starts an order or changes sales settings."""
import argparse
from hashlib import sha256
import os
from pathlib import Path
import platform
import pwd
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

BASE = Path("/opt/dopustim-dictation")
SERVICE = "dopustim-dictation"
UNIT = SERVICE + ".service"
SCRIPT = Path(__file__).resolve().parent
SYSTEM = Path("/etc/systemd/system")
SOCKET = Path("/run/dopustim-dictation/speech.sock")

def run(*args):
    subprocess.run(args, check=True, stdin=subprocess.DEVNULL)

def verify(archive, expected, target):
    with archive.open('rb') as raw:
        h = sha256()
        for block in iter(lambda:raw.read(1024*1024),b''):
            h.update(block)
        if h.hexdigest() != expected or not expected:
            raise ValueError("Bundle digest mismatch")
        raw.seek(0)
        with tarfile.open(fileobj=raw,mode="r:gz") as pkg:
            paths, total = set(), 0
            for member in pkg:
                p=Path(member.name)
                total+=member.size
                if (p.is_absolute() or ".." in p.parts or p in paths or not p.parts
                    or p.parts[0] not in {"lib","model","recognize.py",UNIT,"service-connection.conf"}
                    or not (member.isfile() or member.isdir()) or total > 350*1024**2):
                    raise ValueError("Unexpected archive member")
                paths.add(p)
                out = target/p
                if member.isdir():
                    out.mkdir(exist_ok=True,parents=True)
                    out.chmod(0o755)
                else:
                    out.parent.mkdir(exist_ok=True,parents=True)
                    with pkg.extractfile(member) as rf,out.open("xb") as wf:
                        shutil.copyfileobj(rf,wf)
                    out.chmod(0o644)
    for name in ("recognize.py",UNIT,"service-connection.conf"):
        if (target/name).read_bytes() != (SCRIPT/name).read_bytes():
            raise ValueError("Deploy bundle from the same revision")
    for name in ("tokens.txt","encoder.int8.onnx","decoder.int8.onnx","joiner.int8.onnx"):
        if not (target/"model"/name).is_file():
            raise ValueError("Missing voice model")
    if not (target/"lib"/"sherpa_onnx").is_dir():
        raise ValueError("Missing offline decoder")
    return total

def put(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() or path.is_symlink():
        if path.is_file() and not path.is_symlink() and path.read_bytes()==content:
            return
        raise RuntimeError(f"Existing configuration differs: {path.name}")
    with path.open("xb") as stream:
        stream.write(content)
    path.chmod(0o644)

def install(archive, digest):
    if (os.geteuid() or sys.version_info[:2] != (3,12) or platform.machine() != "x86_64"
            or platform.system()!="Linux"):
        raise SystemExit("Install on the approved Linux x86_64 CPython 3.12 host only")
    os.umask(0o022)
    release = BASE/"releases"/digest
    if not (len(digest)==64 and set(digest)<=set("0123456789abcdef")):
        raise ValueError("Invalid bundle digest")
    if shutil.disk_usage("/opt").free<1024**3:
        raise RuntimeError("Insufficient free space")
    for service in ("dopustim","dopustim-yk-preview"):
        run("systemctl","is-active","--quiet",service+".service")
    BASE.mkdir(mode=0o755,exist_ok=True)
    release.parent.mkdir(mode=0o755, exist_ok=True)
    current=BASE/"current"
    if (current.exists() or current.is_symlink()) and (
            not current.is_symlink() or current.resolve()!=release):
        raise SystemExit("Current speech worker is different. Review the installed version first.")
    with tempfile.TemporaryDirectory(dir=release.parent,prefix=".incoming-") as directory:
        staging=Path(directory)
        verify(archive,digest,staging)
        if not release.exists():
            staging.chmod(0o755)
            staging.rename(release)
        elif not (release/"recognize.py").is_file() or release.is_symlink():
            raise SystemExit("Unexpected release directory")
    try:
        user=pwd.getpwnam(SERVICE)
    except KeyError:
        run("useradd","--system","--user-group","--no-create-home","--home-dir","/nonexistent",
            "--shell","/usr/sbin/nologin",SERVICE)
        user=pwd.getpwnam(SERVICE)
    if user.pw_shell!="/usr/sbin/nologin" or user.pw_uid==0 or user.pw_dir!="/nonexistent":
        raise RuntimeError("Unexpected service user")
    if not current.is_symlink():
        current.symlink_to(release)
    put(SYSTEM/UNIT,(SCRIPT/UNIT).read_bytes())
    run("systemctl","daemon-reload")
    run("systemctl","start",UNIT)
    for _ in range(100):
        if SOCKET.is_socket() and stat.S_IMODE(SOCKET.stat().st_mode)==0o660:
            break
        time.sleep(.2)
    else:
        raise RuntimeError("Speech socket not ready. Application settings untouched.")
    run("systemctl","is-active","--quiet",UNIT)
    run("systemctl","enable",UNIT)
    dropin = (SCRIPT/"service-connection.conf").read_bytes()
    for service in ("dopustim","dopustim-yk-preview"):
        put(SYSTEM/(service+".service.d")/"90-private-dictation.conf",dropin)
    put(SYSTEM/"dopustim-yk-preview.service.d/zz-owner-forms.conf",
        b"[Service]\nEnvironment=DOPUSTIM_FORMS_PREVIEW=1\n")
    run("systemctl","daemon-reload")
    print("Speech worker installed. Application restarts are separate and must follow preflight.")

if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("archive",type=Path)
    cli.add_argument("digest")
    cli.add_argument("--install",action="store_true")
    args=cli.parse_args()
    if args.install:
        install(args.archive,args.digest)
    else:
        with tempfile.TemporaryDirectory() as folder:
            print("Checked bundle bytes",verify(args.archive,args.digest,Path(folder)))
