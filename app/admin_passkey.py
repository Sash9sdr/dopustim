"""WebAuthn, password plus email, and short-lived sessions for the single configured administrator."""

import hmac
import json
import re
import secrets
import time
from hashlib import pbkdf2_hmac, sha256
from urllib.parse import urlsplit


ADMIN_SESSION_AGE = 30 * 60
CHALLENGE_AGE = 3 * 60
AUTH_CHALLENGES_PER_CLIENT = 8
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
SETUP = re.compile(r"[A-Za-z0-9_-]{32}")

SCHEMA = """
CREATE TABLE IF NOT EXISTS admin_passkeys (
    email TEXT NOT NULL, credential BLOB NOT NULL UNIQUE, public_key BLOB NOT NULL,
    sign_count INTEGER NOT NULL, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_sessions (
    token TEXT PRIMARY KEY, email TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_password_codes (
    token TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
    binding TEXT NOT NULL REFERENCES sessions(token) ON DELETE CASCADE,
    proof TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL,
    version TEXT NOT NULL, proposed TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_challenges (
    token TEXT PRIMARY KEY, email TEXT NOT NULL, challenge BLOB NOT NULL,
    action TEXT NOT NULL, binding TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_challenges_expiry ON admin_challenges(expires);
CREATE TABLE IF NOT EXISTS admin_challenge_clients (
    token TEXT PRIMARY KEY NOT NULL REFERENCES admin_challenges(token) ON DELETE CASCADE,
    client TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_challenge_clients_ip ON admin_challenge_clients(client);
"""


def digest(value):
    return sha256(value.encode()).hexdigest()


class PasskeyError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


class AdminPasskeys:
    def __init__(self, email, origin):
        # Keep the storefront usable in deployments without an administrator.
        import webauthn
        from webauthn.helpers import structs
        from webauthn.helpers.exceptions import WebAuthnException

        self.library = webauthn
        self.structs = structs
        self.invalid_proof = (WebAuthnException, ValueError, TypeError, KeyError)
        self.email = email
        self.origin = origin
        self.rp_id = urlsplit(origin).hostname
        self.user_id = sha256(email.encode()).digest()

    def is_active(self, db, session, fresh=False):
        threshold = int(time.time()) + (ADMIN_SESSION_AGE - CHALLENGE_AGE if fresh else 0)
        return bool(session) and db.execute(
            "SELECT 1 FROM admin_sessions WHERE token=? AND email=? AND expires>?",
            (session, self.email, threshold),
        ).fetchone() is not None

    def has_key(self, db):
        return db.execute("SELECT 1 FROM admin_passkeys WHERE email=? LIMIT 1", (self.email,)).fetchone() is not None

    def can_bootstrap(self, db, verified_email):
        return verified_email == self.email and not self.has_key(db) and self.setup_record(db) is not None

    @staticmethod
    def setup_record(db, *, recovery=False):
        name = "admin_recovery" if recovery else "admin_setup"
        record = db.execute("SELECT value FROM settings WHERE name=?", (name,)).fetchone()
        if not record:
            return None
        saved_hash, _, expires = record[0].partition(":")
        if expires.isdecimal() and int(expires) > int(time.time()):
            return saved_hash
        return None

    def begin(self, db, requested, body, session, verified_email, customer_session, client_ip):
        if verified_email != self.email or not customer_session:
            raise PasskeyError(404, "missing")
        now = int(time.time())
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM admin_challenges WHERE expires<=?", (now,))
            rows = db.execute("SELECT credential FROM admin_passkeys WHERE email=?", (self.email,)).fetchall()
            credentials = [self.structs.PublicKeyCredentialDescriptor(id=row[0]) for row in rows]
            challenge = secrets.token_bytes(32)
            flow = secrets.token_urlsafe(32)
            verification = self.structs.UserVerificationRequirement.REQUIRED
            if requested == "authenticate":
                if not credentials:
                    raise PasskeyError(404, "admin_key_missing")
                client = digest(client_ip)
                outstanding = db.execute("SELECT COUNT(*) FROM admin_challenge_clients WHERE client=?",
                                         (client,)).fetchone()[0]
                if outstanding >= AUTH_CHALLENGES_PER_CLIENT:
                    raise PasskeyError(429, "admin_attempts")
                binding = customer_session
                options = self.library.generate_authentication_options(
                    rp_id=self.rp_id, challenge=challenge, timeout=120_000,
                    allow_credentials=credentials, user_verification=verification,
                )
            else:
                if len(credentials) >= 8:
                    raise PasskeyError(409, "admin_key_limit")
                if self.is_active(db, session):
                    if not self.is_active(db, session, fresh=True):
                        raise PasskeyError(403, "admin_reauthenticate")
                    action, binding = "add", session
                else:
                    secret = body.get("setup")
                    # An operator-issued, expiring recovery code may add a new
                    # device, never replace an existing key or grant a session alone.
                    saved_hash = self.setup_record(db, recovery=bool(credentials))
                    if (not isinstance(secret, str)
                            or not SETUP.fullmatch(secret) or not saved_hash
                            or not hmac.compare_digest(digest(secret), saved_hash)):
                        raise PasskeyError(403, "admin_setup")
                    action = "recover" if credentials else "first"
                    binding = customer_session + ":" + saved_hash
                requested = action
                options = self.library.generate_registration_options(
                    rp_id=self.rp_id, rp_name="Допустим, — админка", user_id=self.user_id,
                    user_name=self.email, user_display_name="Владелец «Допустим,»",
                    challenge=challenge, timeout=120_000, exclude_credentials=credentials,
                    authenticator_selection=self.structs.AuthenticatorSelectionCriteria(
                        resident_key=self.structs.ResidentKeyRequirement.PREFERRED, user_verification=verification,
                    ),
                )
                outstanding = db.execute(
                    "SELECT COUNT(*) FROM admin_challenges WHERE email=? AND action=? AND binding=?",
                    (self.email, action, binding),
                ).fetchone()[0]
                if outstanding >= AUTH_CHALLENGES_PER_CLIENT:
                    raise PasskeyError(429, "admin_attempts")
            token = digest(flow)
            db.execute("INSERT INTO admin_challenges VALUES (?,?,?,?,?,?)",
                       (token, self.email, challenge, requested, binding, now + CHALLENGE_AGE))
            if requested == "authenticate":
                db.execute("INSERT INTO admin_challenge_clients VALUES (?,?)", (token, client))
        return {"flow": flow, "options": json.loads(self.library.options_to_json(options))}

    def finish(self, db, requested, body, session, verified_email, customer_session):
        flow, credential = body.get("flow"), body.get("credential")
        if not isinstance(flow, str) or not TOKEN.fullmatch(flow) or not isinstance(credential, dict):
            raise PasskeyError(400, "admin_proof")
        # Consume the challenge independently of verification or database rollback.
        with db:
            record = db.execute(
                "DELETE FROM admin_challenges WHERE token=? AND email=? AND expires>? RETURNING challenge,action,binding",
                (digest(flow), self.email, int(time.time())),
            ).fetchone()
        if not record or (record["action"] == "authenticate") != (requested == "authenticate"):
            raise PasskeyError(400, "admin_proof")
        if verified_email != self.email or not customer_session:
            raise PasskeyError(404, "missing")
        if requested == "authenticate" and record["binding"] != customer_session:
            raise PasskeyError(400, "admin_proof")
        if record["action"] == "add" and (record["binding"] != session or not self.is_active(db, session)):
            raise PasskeyError(403, "admin_setup")

        context = dict(expected_challenge=record["challenge"], expected_rp_id=self.rp_id,
                       expected_origin=self.origin, require_user_verification=True)
        with db:
            db.execute("BEGIN IMMEDIATE")
            try:
                if requested == "authenticate":
                    credential_id = credential.get("rawId")
                    if not isinstance(credential_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,2048}", credential_id):
                        raise PasskeyError(400, "admin_proof")
                    key_id = self.library.base64url_to_bytes(credential_id)
                    key = db.execute("SELECT public_key,sign_count FROM admin_passkeys WHERE email=? AND credential=?",
                                     (self.email, key_id)).fetchone()
                    if not key:
                        raise PasskeyError(400, "admin_proof")
                    result = self.library.verify_authentication_response(
                        credential=credential, credential_public_key=key["public_key"],
                        credential_current_sign_count=key["sign_count"], **context,
                    )
                    db.execute("UPDATE admin_passkeys SET sign_count=? WHERE email=? AND credential=?",
                               (result.new_sign_count, self.email, key_id))
                else:
                    if record["action"] in ("first", "recover"):
                        recovery = record["action"] == "recover"
                        saved_hash = self.setup_record(db, recovery=recovery)
                        if (self.has_key(db) != recovery or not saved_hash or
                                record["binding"] != customer_session + ":" + saved_hash):
                            raise PasskeyError(403, "admin_setup")
                    if record["action"] == "add" and not self.is_active(db, session):
                        raise PasskeyError(403, "admin_setup")
                    if db.execute("SELECT COUNT(*) FROM admin_passkeys WHERE email=?", (self.email,)).fetchone()[0] >= 8:
                        raise PasskeyError(409, "admin_key_limit")
                    result = self.library.verify_registration_response(credential=credential, **context)
                    inserted = db.execute("INSERT OR IGNORE INTO admin_passkeys VALUES (?,?,?,?,?)",
                                          (self.email, result.credential_id, result.credential_public_key,
                                           result.sign_count, int(time.time())))
                    if inserted.rowcount != 1:
                        raise PasskeyError(409, "admin_proof")
                    if record["action"] in ("first", "recover"):
                        db.execute("DELETE FROM settings WHERE name IN ('admin_setup','admin_recovery')")
                    else:
                        return None
            except self.invalid_proof:
                raise PasskeyError(400, "admin_proof") from None
            return new_admin_session(db, self.email, session)


PASSWORD_CODE_AGE = 5 * 60
PASSWORD_ROUNDS = 600_000


class AdminPassword:
    """A password and an independent mailbox challenge, for the verified owner only."""

    def __init__(self, server):
        self.server = server
        self.email = server.admin_email
        self.setting = "admin_password:" + digest(self.email)

    def state(self, db):
        saved = db.execute("SELECT value FROM settings WHERE name=?", (self.setting,)).fetchone()
        if saved:
            return "login", saved[0]
        setup = db.execute("SELECT value FROM settings WHERE name='admin_password_setup'").fetchone()
        if setup:
            value, _, expires = setup[0].partition(":")
            if re.fullmatch(r"[a-f0-9]{64}", value) and expires.isdecimal() and int(expires) > int(time.time()):
                return "setup", setup[0]
        return "off", ""

    @staticmethod
    def _verifier(password, salt):
        try:
            raw = password.encode("utf-8")
        except UnicodeError:
            raise PasskeyError(400, "admin_password_length") from None
        derived = pbkdf2_hmac("sha256", raw, bytes.fromhex(salt), PASSWORD_ROUNDS)
        return f"pbkdf2-sha256:{PASSWORD_ROUNDS}:{salt}:{derived.hex()}"

    def _check_password(self, mode, current, body):
        password = body.get("password")
        if not isinstance(password, str) or not 15 <= len(password) <= 128 or not password.strip():
            raise PasskeyError(400, "admin_password_length")
        if mode == "setup":
            setup = body.get("setup")
            if (not isinstance(setup, str) or not SETUP.fullmatch(setup)
                    or not hmac.compare_digest(digest(setup), current.partition(":")[0])):
                raise PasskeyError(403, "admin_setup")
            return self._verifier(password, secrets.token_hex(16))
        match = re.fullmatch(r"pbkdf2-sha256:[0-9]+:([a-f0-9]{32}):[a-f0-9]{64}", current)
        if (mode != "login" or not match or "setup" in body
                or not hmac.compare_digest(current, self._verifier(password, match[1]))):
            raise PasskeyError(403, "admin_password")
        return ""

    def _require_owner(self, db, binding):
        if not binding or not db.execute("SELECT 1 FROM sessions WHERE token=? AND email=? AND expires>?",
                                         (binding, self.email, int(time.time()))).fetchone():
            raise PasskeyError(404, "missing")

    def begin(self, db, body, binding, reserve_mail, client_ip):
        now = int(time.time())
        rate = self.server.proof("admin-password-rate", self.email)
        # Commit each attempt before checking the password. Don't hold a write lock during PBKDF2 or SMTP.
        with db:
            db.execute("BEGIN IMMEDIATE")
            self._require_owner(db, binding)
            mode, current = self.state(db)
            if mode == "off":
                raise PasskeyError(403, "admin_setup")
            if db.execute("SELECT COUNT(*) FROM sends WHERE email=? AND sent>?", (rate, now-900)).fetchone()[0] >= 10:
                raise PasskeyError(429, "admin_attempts")
            db.execute("INSERT INTO sends VALUES (?, '', ?)", (rate, now))
        proposed = self._check_password(mode, current, body)
        flow = secrets.token_urlsafe(32)
        code = f"{secrets.randbelow(100_000_000):08d}"
        mail_rate = self.server.proof("admin-password-mail", self.email)
        with db:
            db.execute("BEGIN IMMEDIATE")
            self._require_owner(db, binding)
            if self.state(db) != (mode, current):
                raise PasskeyError(403, "admin_setup")
            now = int(time.time())
            if db.execute("SELECT 1 FROM sends WHERE email=? AND sent>?", (mail_rate, now-30)).fetchone():
                raise PasskeyError(429, "admin_attempts")
            eligible, _ = reserve_mail(db, self.email, client_ip, now)
            if not eligible:
                raise PasskeyError(429, "mail_capacity")
            db.execute("INSERT INTO sends VALUES (?, '', ?)", (mail_rate, now))
            db.execute("DELETE FROM admin_password_codes WHERE email=? OR expires<=?", (self.email, now))
            db.execute("""INSERT INTO admin_password_codes
                       (token,email,binding,proof,expires,attempts,version,proposed) VALUES (?,?,?,?,?,0,?,?)""",
                       (digest(flow), self.email, binding, self.server.proof("admin-code:" + flow, code),
                        now + PASSWORD_CODE_AGE, digest(current), proposed))
        return flow, code

    def finish(self, db, body, binding, session):
        flow, code = body.get("flow"), body.get("code")
        if (not isinstance(flow, str) or not TOKEN.fullmatch(flow)
                or not isinstance(code, str) or not re.fullmatch(r"[0-9]{8}", code)):
            raise PasskeyError(400, "admin_code")
        now = int(time.time())
        with db:
            db.execute("BEGIN IMMEDIATE")
            self._require_owner(db, binding)
            row = db.execute("""SELECT * FROM admin_password_codes WHERE token=? AND email=? AND binding=?
                              AND expires>? AND attempts<5""", (digest(flow), self.email, binding, now)).fetchone()
            if not row:
                raise PasskeyError(400, "admin_code")
            if hmac.compare_digest(row["proof"], self.server.proof("admin-code:" + flow, code)):
                mode, current = self.state(db)
                if (mode != ("setup" if row["proposed"] else "login")
                        or not hmac.compare_digest(digest(current), row["version"])):
                    raise PasskeyError(403, "admin_setup")
                if mode == "setup":
                    db.execute("INSERT INTO settings (name,value) VALUES (?,?)", (self.setting, row["proposed"]))
                    db.execute("DELETE FROM settings WHERE name='admin_password_setup'")
                db.execute("DELETE FROM admin_password_codes WHERE email=?", (self.email,))
                return new_admin_session(db, self.email, session)
            db.execute("UPDATE admin_password_codes SET attempts=attempts+1 WHERE token=?", (digest(flow),))
        # Invalid attempts must be committed even when the client receives an error.
        raise PasskeyError(400, "admin_code")


def new_admin_session(db, email, session):
    token = secrets.token_urlsafe(32)
    now = int(time.time())
    db.execute("DELETE FROM admin_sessions WHERE token=? OR expires<=?", (session, now))
    db.execute("INSERT INTO admin_sessions VALUES (?,?,?)", (digest(token), email, now + ADMIN_SESSION_AGE))
    return token
