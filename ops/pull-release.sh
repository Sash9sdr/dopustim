#!/usr/bin/env bash
set -euo pipefail
umask 022

app=/opt/dopustim
state=/var/lib/dopustim-release
repo=$state/source.git
keydir=/etc/dopustim/github
service=dopustim.service
files=(start-site.py newspaper_text.py newspaper_video.py newspaper-archive.html)

exec 9>"$state/lock"
flock -n 9 || exit 0
export GIT_SSH_COMMAND="ssh -F /dev/null -i $keydir/release_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$keydir/known_hosts -o ConnectTimeout=10"

git --git-dir="$repo" fetch --no-tags origin refs/heads/deploy
revision=$(git --git-dir="$repo" rev-parse --verify 'FETCH_HEAD^{commit}')
[[ $revision =~ ^[0-9a-f]{40}$ ]]
for module in admin_passkey.py newspaper_horoscope.py payments.py paid-render.cjs; do
    if git --git-dir="$repo" cat-file -e "$revision:app/$module"; then
        files+=("$module")
    fi
done
next="$app/releases/$revision"
current=$(readlink -f "$app/current")

if [[ $current == "$next" ]]; then
    exit 0
fi
if [[ -f "$state/rejected" ]] && [[ $(cat "$state/rejected") == "$revision" ]]; then
    echo "Skipping previously rejected release $revision"
    exit 0
fi

if [[ ! -d "$next" ]]; then
    staging=$(mktemp -d "$app/releases/.incoming.XXXXXXXX")
    # The private mktemp tree contains only files extracted below (never links).
    trap 'find "$staging" -depth -delete' EXIT
    for file in "${files[@]}"; do
        git --git-dir="$repo" cat-file blob "$revision:app/$file" > "$staging/$file"
    done
    python3 - "$staging" "$repo" "$revision" <<'PY'
from hashlib import sha256
from pathlib import Path
import re
import subprocess
import sys
staging, repo, revision = sys.argv[1:]
dest = Path(staging)
for path in dest.glob("*.py"):
    compile(path.read_bytes(), str(path), "exec")

# Content-addressed storefront files only: reject unexpected names, Git links and bad digests.
prefix = b"app/assets/storefront/"
name_pattern = rb"[0-9a-f]{64}\.(?:avif|gif|jpe?g|js|otf|png|svg|ttf|webp|woff2?)"
git = ["git", "--git-dir", repo]
listing = subprocess.check_output(git + ["ls-tree", "-r", "-z", revision, "--", prefix.decode()])
assets = dest / "assets" / "storefront"
assets.mkdir(parents=True)
copied = set()
for row in listing.split(b"\0"):
    if not row:
        continue
    metadata, path = row.split(b"\t", 1)
    mode, kind, oid = metadata.split()
    name = path.removeprefix(prefix)
    if mode != b"100644" or kind != b"blob" or not path.startswith(prefix) or not re.fullmatch(name_pattern, name):
        raise SystemExit("Unexpected storefront asset entry")
    payload = subprocess.check_output(git + ["cat-file", "blob", oid.decode()])
    if sha256(payload).hexdigest().encode() != name.split(b".", 1)[0]:
        raise SystemExit("Storefront asset digest mismatch: " + name.decode())
    (assets / name.decode()).write_bytes(payload)
    copied.add(name)
markup = (dest / "newspaper-archive.html").read_bytes()
referenced = set(re.findall(rb"/assets/storefront/(" + name_pattern + rb")(?![A-Za-z0-9_.-])", markup))
if not referenced <= copied:
    raise SystemExit("Storefront asset missing from the release")
PY
    test -s "$staging/newspaper-archive.html"
    chmod 0755 "$staging"
    mv -T -- "$staging" "$next"
    trap - EXIT
fi

host=$(python3 - <<'PY'
from pathlib import Path
from urllib.parse import urlsplit
for raw in Path("/etc/dopustim/app.env").read_text().splitlines():
    key, sep, value = raw.partition("=")
    if sep and key.strip() == "NEWSPAPER_ORIGIN":
        origin = urlsplit(value.strip().strip("\"'"))
        if origin.scheme == "https" and origin.hostname:
            print(origin.netloc)
            break
else:
    raise SystemExit("Cannot read the app origin for the readiness check")
PY
)

point_to() {
    local target=$1
    local link="$app/.current.$$"
    ln -s -- "$target" "$link"
    mv -Tf -- "$link" "$app/current"
}

ready() {
    local response
    for ((attempt=0; attempt<20; attempt++)); do
        if response=$(curl -fsS --max-time 2 -H "Host: $host" \
                http://127.0.0.1:8765/api/session 2>/dev/null) &&
                python3 -c 'import json,sys; assert json.load(sys.stdin)["demo"] is False' <<<"$response"; then
            return 0
        fi
        sleep 0.5
    done
    return 1
}

[[ -d $current && $current == "$app/releases/"* ]]
point_to "$next"
if systemctl restart "$service" && ready; then
    printf 'Activated release %s\n' "$revision"
    exit 0
fi

printf '%s\n' "$revision" > "$state/rejected"
point_to "$current"
if systemctl restart "$service" && ready; then
    printf 'Release %s failed checks. Restored %s\n' "$revision" "$current" >&2
else
    printf 'Release %s failed checks. Restored %s files but service readiness failed\n' \
        "$revision" "$current" >&2
fi
exit 1
