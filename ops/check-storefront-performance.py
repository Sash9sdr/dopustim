"""Check storefront response budgets and asset delivery in an isolated demo."""

from hashlib import sha256
from pathlib import Path
import re
import runpy
import sys
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[1]
ASSET = re.compile(rb"/assets/storefront/([0-9a-f]{64})\.([a-z0-9]+)")
# Uncompressed document limits. Packaged images and fonts are not document bytes.
BUDGETS = {
    "/": 125_000,
    "/newspaper": 600_000,
    "/books": 110_000,
    "/book?volume=philosophers-stone": 600_000,
}


def check(origin):
    references = {}
    for path, budget in BUDGETS.items():
        with urlopen(origin + path, timeout=12) as result:
            document = result.read()
            assert result.headers.get_content_type() == "text/html", path
            assert "no-store" in result.headers["Cache-Control"], path
        assert len(document) <= budget, (path, len(document), budget)
        resources = list(ASSET.finditer(document))
        assert resources, (path, "missing external storefront assets")
        references.update((m[0], (m[1], m[2])) for m in resources)
        print(f"{path}: {len(document):,} HTML bytes")
    for raw, (fingerprint, extension) in sorted(references.items()):
        asset = raw.decode("ascii")
        with urlopen(origin + asset, timeout=8) as result:
            body = result.read()
            cache = result.headers["Cache-Control"]
            assert "private" in cache and "immutable" in cache and "max-age=" in cache, asset
            assert result.headers.get_content_type() != "text/html", asset
            if extension == b"js":
                assert result.headers.get_content_type() in ("text/javascript", "application/javascript"), asset
            assert sha256(body).hexdigest().encode("ascii") == fingerprint, asset
    for target in ("/assets/storefront/unknown.js", "/assets/storefront/" + "0" * 64 + ".js"):
        try:
            urlopen(origin + target, timeout=5).close()
        except HTTPError as error:
            assert error.code == 404, (target, error.code)
        else:
            raise AssertionError((target, "missing asset was not rejected"))
    for target in ("/account", "/api/session"):
        with urlopen(origin + target, timeout=5) as result:
            assert "no-store" in result.headers["Cache-Control"], target
    print(f"{len(references)} versioned assets verified; account and API remain uncached.")


if __name__ == "__main__":
    if len(sys.argv) == 2:
        assert re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}", sys.argv[1]), "expected local demo origin"
        check(sys.argv[1])
    else:
        running_demo = runpy.run_path(str(ROOT / "ops" / "check-release.py"))["running_demo"]
        with TemporaryDirectory(prefix="dopustim-performance-") as data:
            with running_demo(data) as origin:
                check(origin)
