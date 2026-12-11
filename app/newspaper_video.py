"""Persistent, private queue for the newspaper's Polza image-to-video requests."""

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
import hmac
import json
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


MODEL = "grok-imagine-video-1-5"
MEDIA_API = "https://polza.ai/api/v1/media"
VOICE_MODEL = "openai/gpt-transcribe"
VOICE_API = "https://polza.ai/api/v1/audio/transcriptions"
PROMPT = (
    "Use the input photograph as the opening and closing composition of a subtle five-second loop. "
    "Keep the original camera angle and crop. Animate only details already visible in the input. "
    "Keep empty areas empty, and preserve any visible faces, clothes, objects and background. "
    "Do not add anyone or anything. No cuts, camera movement, captions or dialogue."
)
IDENTIFIER = re.compile(r"[a-f0-9]{32}")
SECRET = re.compile(r"[a-f0-9]{64}")
TASK_ID = re.compile(r"[A-Za-z0-9_-]{1,150}")
CLIP_LIMIT = 8 * 1024 * 1024
IMAGE_LIMIT = 3 * 1024 * 1024
BATCH_LIMIT = 6 * (4 * ((IMAGE_LIMIT + 2) // 3) + 1024)
QUESTIONS = ("name", "occasion", "traits", "memory", "wish", "sender", "people",
             "achievement", "tradition", "team", "day", "ritual", "future", "funny", "sayings", "habits",
             "place", "lesson", "gratitude")
PHOTO_LIMIT = 6
DAILY_PHOTOS_PER_ACCOUNT = 12
QUEUE_SCHEMA = """
CREATE TABLE IF NOT EXISTS video_batches (
    id TEXT PRIMARY KEY, capability TEXT NOT NULL, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS video_jobs (
    batch TEXT NOT NULL REFERENCES video_batches(id) ON DELETE CASCADE,
    id TEXT NOT NULL, question TEXT NOT NULL, image_hash TEXT NOT NULL,
    image TEXT, provider_id TEXT, status TEXT NOT NULL, error TEXT, video BLOB,
    PRIMARY KEY (batch,id)
);
CREATE TABLE IF NOT EXISTS video_daily_usage (day INTEGER PRIMARY KEY, requests INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS video_batch_accounts (
    batch TEXT PRIMARY KEY NOT NULL REFERENCES video_batches(id) ON DELETE CASCADE,
    account TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS video_request_usage (
    day INTEGER NOT NULL, account TEXT NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY (day, account)
);
"""


class VideoError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


class DirectHTTPS(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def valid_jpeg(value):
    if not isinstance(value, str) or len(value) > 4 * ((IMAGE_LIMIT + 2) // 3):
        raise VideoError(400, "image")
    try:
        binary = base64.b64decode(value, validate=True)
    except ValueError:
        raise VideoError(400, "image") from None
    if len(binary) > IMAGE_LIMIT or not binary.startswith(b"\xff\xd8\xff"):
        raise VideoError(400, "image")
    return sha256(binary).hexdigest()


class Polza:
    def __init__(self, key):
        self.key = key
        self.http = build_opener(DirectHTTPS())
        self.windows_curl = shutil.which("curl.exe") if os.name == "nt" else None

    def request(self, url, payload=None, *, content_type="application/json", timeout=50):
        headers = {"Authorization": "Bearer " + self.key, "Accept": "application/json"}
        data = None
        if payload is not None:
            headers["Content-Type"] = content_type
            data = json.dumps(payload).encode() if content_type == "application/json" else payload
        with self.http.open(Request(url, data=data, headers=headers), timeout=timeout) as response:
            return json.loads(response.read(1024 * 1024))

    def transcribe(self, recording):
        boundary = secrets.token_hex(24)
        parts = [
            f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
            for key, value in (("model", VOICE_MODEL), ("language", "ru"))
        ]
        parts.extend((
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="answer.wav"\r\n'
            'Content-Type: audio/wav\r\n\r\n'.encode(),
            recording, f'\r\n--{boundary}--\r\n'.encode(),
        ))
        return self.request(VOICE_API, b"".join(parts), content_type=f"multipart/form-data; boundary={boundary}")

    def submit(self, jpeg):
        result = self.request(MEDIA_API, {
            "model": MODEL, "async": True,
            "input": {
                "prompt": PROMPT, "duration": "5", "resolution": "480p",
                "images": [{"type": "base64", "data": "data:image/jpeg;base64," + jpeg}],
            },
        })
        key = result.get("id")
        if not isinstance(key, str) or not TASK_ID.fullmatch(key):
            raise VideoError(502, "receipt_unknown")
        return key

    def status(self, task):
        return self.request(f"{MEDIA_API}/{task}")

    def download(self, url):
        if not isinstance(url, str):
            raise VideoError(502, "download")
        parsed = urlsplit(url)
        if (parsed.scheme != "https" or not parsed.hostname or not parsed.hostname.endswith(".polza.ai")
                or parsed.username or parsed.password or parsed.port not in (None, 443)
                or any(ord(ch)<33 or ch in '\\"' for ch in url)):
            raise VideoError(502, "download")
        if self.windows_curl:
            # The CDN's TLS negotiates reliably with the system Windows TLS client.
            config = f'url = "{url}"\n'.encode("utf-8")
            result = subprocess.run(
                [self.windows_curl, "-q", "--config", "-", "--fail", "--silent", "--proto", "=https",
                 "--max-time", "40", "--max-filesize", str(CLIP_LIMIT)],
                input=config, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW, timeout=45, check=False,
            )
            if result.returncode:
                raise OSError("Polza CDN download failed")
            binary = result.stdout
        else:
            with self.http.open(Request(url, headers={"Accept": "video/mp4"}), timeout=50) as response:
                binary = response.read(CLIP_LIMIT + 1)
        if len(binary) > CLIP_LIMIT or binary[4:8] != b"ftyp":
            raise VideoError(502, "download")
        return binary


class VideoQueue:
    def __init__(self, connect, provider, daily_limit):
        self.connect = connect
        self.provider = provider
        self.daily_limit = daily_limit
        self.workers = ThreadPoolExecutor(max_workers=6, thread_name_prefix="polza")
        self.lock = threading.Lock()
        self.running = set()
        with closing(connect()) as db, db:
            db.executescript(QUEUE_SCHEMA)
            # A crash during an unacknowledged POST must not dispatch a second paid task.
            db.execute("UPDATE video_jobs SET status='uncertain',error='receipt_unknown' WHERE status='submitting'")
            db.execute("DELETE FROM video_batches WHERE created<?", (int(time.time()) - 172800,))
            db.execute("DELETE FROM video_daily_usage WHERE day<?", (int(time.time()) // 86400 - 2,))
            outstanding = db.execute(
                "SELECT batch,id FROM video_jobs WHERE status IN ('queued','running')"
            ).fetchall()
        if provider:
            for row in outstanding:
                self.schedule(row["batch"], row["id"])

    def authorize(self, db, batch, access, account):
        if not SECRET.fullmatch(access or ""):
            raise VideoError(404, "generation_missing")
        row = db.execute(
            """SELECT b.capability,a.account FROM video_batches b
               LEFT JOIN video_batch_accounts a ON a.batch=b.id WHERE b.id=?""", (batch,),
        ).fetchone()
        fingerprint = sha256(access.encode()).hexdigest()
        if (row is None or row["account"] not in (None, account)
                or not hmac.compare_digest(row["capability"], fingerprint)):
            raise VideoError(404, "generation_missing")

    def start(self, batch, access, account, body):
        if not self.provider:
            raise VideoError(503, "generation_offline")
        if not SECRET.fullmatch(access or ""):
            raise VideoError(400, "generation_missing")
        items = body.get("photos")
        if not isinstance(items, list) or not 1 <= len(items) <= PHOTO_LIMIT:
            raise VideoError(400, "image")
        photos = {}
        used = set()
        for item in items:
            if not isinstance(item, dict):
                raise VideoError(400, "image")
            key, question, jpeg = (item.get(field) for field in ("id", "question", "jpeg"))
            if (not isinstance(key, str) or not IDENTIFIER.fullmatch(key)
                    or question not in QUESTIONS or question in used or key in photos):
                raise VideoError(400, "image")
            used.add(question)
            photos[key] = (question, valid_jpeg(jpeg), jpeg)

        now = int(time.time())
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("INSERT OR IGNORE INTO video_batches VALUES (?,?,?)",
                       (batch, sha256(access.encode()).hexdigest(), now))
            self.authorize(db, batch, access, account)
            # A pre-existing batch can be resumed with its original capability.
            db.execute("INSERT OR IGNORE INTO video_batch_accounts VALUES (?,?)", (batch, account))
            retry = body.get("retry") is True
            new_requests = 0
            for key, (question, fingerprint, jpeg) in photos.items():
                row = db.execute(
                    "SELECT question,image_hash,status,provider_id FROM video_jobs WHERE batch=? AND id=?", (batch,key)
                ).fetchone()
                if row:
                    if row["question"] != question or row["image_hash"] != fingerprint:
                        raise VideoError(409, "generation_changed")
                    if retry and row["status"] == "failed":
                        db.execute("UPDATE video_jobs SET status='queued',error=NULL WHERE batch=? AND id=?", (batch,key))
                        if row["provider_id"] is None:
                            new_requests += 1
                    continue
                db.execute(
                    "INSERT INTO video_jobs (batch,id,question,image_hash,image,status) VALUES (?,?,?,?,?,'queued')",
                    (batch,key,question,fingerprint,jpeg),
                )
                new_requests += 1
            if new_requests:
                day = now // 86400
                db.execute("DELETE FROM video_request_usage WHERE day<?", (day,))
                total, own = db.execute(
                    """SELECT COALESCE(SUM(requests),0),
                              COALESCE(SUM(CASE WHEN account=? THEN requests END),0)
                       FROM video_request_usage WHERE day=?""", (account, day),
                ).fetchone()
                if total + new_requests > self.daily_limit or own + new_requests > DAILY_PHOTOS_PER_ACCOUNT:
                    raise VideoError(429, "generation_limit")
                db.execute("INSERT INTO video_request_usage VALUES (?,?,?) "
                           "ON CONFLICT(day, account) DO UPDATE SET requests=requests+excluded.requests",
                           (day, account, new_requests))
        for key in photos:
            self.schedule(batch,key)
        return self.status(batch, access, account)

    def status(self, batch, access, account):
        with closing(self.connect()) as db:
            self.authorize(db, batch, access, account)
            rows = db.execute("SELECT id,question,status,error FROM video_jobs WHERE batch=?", (batch,))
            return {"jobs": [dict(row) for row in rows]}

    def video(self, batch, access, account, key):
        with closing(self.connect()) as db:
            self.authorize(db, batch, access, account)
            row = db.execute("SELECT video FROM video_jobs WHERE batch=? AND id=? AND status='ready'", (batch,key)).fetchone()
        if not row or not row["video"]:
            raise VideoError(404, "generation_missing")
        return row["video"]

    def schedule(self, batch, key):
        with self.lock:
            if (batch,key) not in self.running:
                self.running.add((batch,key))
                self.workers.submit(self.run,batch,key)

    def update(self, batch, key, status, error=None, *, task=None, video=None, reset_task=False):
        with closing(self.connect()) as db, db:
            db.execute(
                """UPDATE video_jobs SET status=?,error=?,provider_id=CASE WHEN ? THEN NULL ELSE COALESCE(?,provider_id) END,
                   image=CASE WHEN ? IS NOT NULL THEN NULL ELSE image END,video=COALESCE(?,video)
                   WHERE batch=? AND id=?""",
                (status,error,reset_task,task,video,video,batch,key),
            )

    def reserve(self, batch, key):
        day = int(time.time()) // 86400
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("INSERT OR IGNORE INTO video_daily_usage VALUES (?,0)", (day,))
            count = db.execute("SELECT requests FROM video_daily_usage WHERE day=?", (day,)).fetchone()[0]
            if count >= self.daily_limit:
                raise VideoError(429, "generation_limit")
            db.execute("UPDATE video_daily_usage SET requests=requests+1 WHERE day=?", (day,))
            db.execute("UPDATE video_jobs SET status='submitting' WHERE batch=? AND id=?", (batch,key))

    def run(self, batch, key):
        posting = False
        try:
            with closing(self.connect()) as db:
                row = db.execute("SELECT * FROM video_jobs WHERE batch=? AND id=?", (batch,key)).fetchone()
            if not row or row["status"] not in ("queued","running"):
                return
            task = row["provider_id"]
            if not task:
                self.reserve(batch,key)
                posting = True
                task = self.provider.submit(row["image"])
                self.update(batch,key,"running",task=task)
                posting = False
            deadline = time.monotonic()+1200
            while time.monotonic()<deadline:
                try:
                    result = self.provider.status(task)
                    status = result.get("status")
                    if status == "completed":
                        video = self.provider.download((result.get("data") or {}).get("url"))
                        self.update(batch,key,"ready",video=video)
                        return
                    if status in ("failed","cancelled","canceled"):
                        self.update(batch,key,"failed","provider_failed",reset_task=True)
                        return
                except HTTPError as error:
                    if error.code not in (404,408,429,500,502,503,504):
                        raise
                except (TimeoutError, OSError):
                    pass
                time.sleep(5)
            self.update(batch,key,"failed","wait_timeout")
        except HTTPError as error:
            code = {401:"provider_key",402:"provider_balance",403:"provider_key",
                    400:"provider_input",422:"provider_input",429:"generation_limit"}.get(error.code)
            self.update(batch,key,"uncertain" if posting and not code else "failed",
                        code or ("receipt_unknown" if posting else "provider_failed"))
        except Exception as error:
            code = error.code if isinstance(error, VideoError) else (
                "receipt_unknown" if posting else "provider_failed"
            )
            self.update(batch,key,"uncertain" if posting else "failed",code)
        finally:
            with self.lock:
                self.running.discard((batch,key))
                # A retry may arrive after a failure was recorded but before this worker exited.
                with closing(self.connect()) as db:
                    row = db.execute("SELECT status FROM video_jobs WHERE batch=? AND id=?", (batch,key)).fetchone()
                if row and row["status"] == "queued" and self.provider:
                    self.running.add((batch,key))
                    self.workers.submit(self.run,batch,key)
