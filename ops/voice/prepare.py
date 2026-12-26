"""Package an offline Ubuntu 24.04 x86-64 CPU worker. Never include a test recording or site credentials."""
import argparse
from hashlib import sha256
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
from urllib.request import urlopen


HERE = Path(__file__).resolve().parent
REPO = "https://huggingface.co/alphacep/vosk-model-small-ru/resolve/4d68c4017bcfa44e2a79581f7933339e916a35da/"
MODEL = {
    "am/decoder.int8.onnx": "435752764fb93c3e3e8d2537b9d008700114c7e126461e7808de30ef4aed4696",
    "am/encoder.int8.onnx": "75653125bf3621d86a2b140ffd84a1c3b7610fc8cd49f2b6d70cf5786be0d085",
    "am/joiner.int8.onnx": "a93e0afc2c82e94d366157b4a8b5f4cba6973ddea8f36ac94010b430be7823f1",
    "lang/tokens.txt": "93bbbc0bae6b78c0bbb743d4aa9fded3bb5ff3aac5f0200e3a769a5a05e0fdf6",
}


def stage(root, cache, wheels):
    directory = root / "model"
    directory.mkdir()
    for path, digest in MODEL.items():
        name = Path(path).name
        if cache:
            blob = (cache / name).read_bytes()
        else:
            with urlopen(REPO + path, timeout=90) as response:
                blob = response.read(32 * 1024 * 1024)
        if sha256(blob).hexdigest() != digest:
            raise ValueError(f"Incorrect model file {name}")
        (directory / name).write_bytes(blob)
    subprocess.run([
        sys.executable, "-m", "pip", "--disable-pip-version-check", "install", "--no-compile",
        "--only-binary=:all:", "--no-deps", "--no-cache-dir", "--require-hashes",
        "--platform", "manylinux_2_28_x86_64", "--platform", "manylinux_2_27_x86_64",
        "--platform", "manylinux_2_17_x86_64", "--platform", "manylinux2014_x86_64",
        "--implementation", "cp", "--python-version", "312", "--abi", "cp312",
        *(["--no-index", "--find-links", str(wheels)] if wheels else []),
        "--target", str(root / "lib"), "-r", str(HERE / "requirements-linux.txt"),
    ], check=True)
    for name in ("recognize.py", "dopustim-dictation.service", "service-connection.conf"):
        shutil.copyfile(HERE / name, root / name)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument("--wheel-dir", type=Path)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as work:
        root = Path(work)
        stage(root, args.model_dir, args.wheel_dir)
        with tarfile.open(args.archive, "w:gz", compresslevel=3) as bundle:
            for path in sorted(root.rglob("*")):
                if path.is_symlink() or not (path.is_dir() or path.is_file()):
                    raise ValueError("Unexpected worker component")
                rel = str(path.relative_to(root))
                if rel == "lib/bin" or rel.startswith("lib/bin/"):
                    continue
                meta = bundle.gettarinfo(str(path), arcname=rel)
                meta.uid = meta.gid = 0
                meta.uname = meta.gname = "root"
                meta.mode = 0o755 if meta.isdir() else 0o644
                if meta.isdir():
                    bundle.addfile(meta)
                else:
                    with path.open("rb") as source:
                        bundle.addfile(meta, source)
        print(sha256(args.archive.read_bytes()).hexdigest(), args.archive.name)


if __name__ == "__main__":
    main()
