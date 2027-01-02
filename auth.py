"""User accounts for the web UI, stored in Postgres."""
import hashlib
import hmac
import os
import re
import secrets
import smtplib
from email.message import EmailMessage
from datetime import datetime, timedelta, timezone

import psycopg
from psycopg.rows import dict_row
from fastapi import APIRouter, BackgroundTasks, Cookie, Depends, HTTPException, Response
from fastapi.responses import RedirectResponse
from typing import Annotated

from pydantic import AfterValidator, BaseModel, Field, model_validator

DATABASE_URL = os.environ["DATABASE_URL"]
SESSION = timedelta(days=7)
ACTIVATION = timedelta(hours=24)  # how long the emailed link and code work
RESET = timedelta(minutes=15)  # how long an emailed password-reset code works
MAX_CODE_TRIES = 5
router = APIRouter(prefix="/api")


def _query(sql: str, args: tuple = ()):
    with psycopg.connect(DATABASE_URL, row_factory=dict_row) as db:  # commits, then closes
        cur = db.execute(sql, args)
        return cur.fetchone() if cur.description else None


_query("""CREATE TABLE IF NOT EXISTS users (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    username TEXT NOT NULL,
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    login_time TIMESTAMPTZ,
    logout_time TIMESTAMPTZ,
    session_hash TEXT
)""")
# Existing accounts count as activated; register() inserts new ones as not activated.
_query("ALTER TABLE users ADD COLUMN IF NOT EXISTS activated BOOLEAN NOT NULL DEFAULT true")
_query("ALTER TABLE users ADD COLUMN IF NOT EXISTS activation_token_hash TEXT")
_query("ALTER TABLE users ADD COLUMN IF NOT EXISTS activation_code_hash TEXT")
_query("ALTER TABLE users ADD COLUMN IF NOT EXISTS activation_expires TIMESTAMPTZ")
_query("ALTER TABLE users ADD COLUMN IF NOT EXISTS activation_tries INTEGER NOT NULL DEFAULT 0")
_query("ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_code_hash TEXT")
_query("ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_expires TIMESTAMPTZ")
_query("ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_tries INTEGER NOT NULL DEFAULT 0")
_query("""CREATE TABLE IF NOT EXISTS query_log (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id),
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL,
    queried_at TIMESTAMPTZ NOT NULL DEFAULT now()
)""")
_query("CREATE INDEX IF NOT EXISTS query_log_user_time ON query_log (user_id, queried_at)")
_query("CREATE UNIQUE INDEX IF NOT EXISTS users_username ON users (lower(username))")
_query("CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users (lower(email))")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _hash(password: str, salt: bytes) -> str:
    key = hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)
    return f"{salt.hex()}${key.hex()}"


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _strong(password: str) -> str:
    if not (re.search(r"[A-Z]", password) and re.search(r"[a-z]", password)
            and re.search(r"\d", password) and re.search(r"[^A-Za-z0-9]", password)):
        raise ValueError("Password needs an uppercase letter, a lowercase letter, a number and a special character")
    return password


# For new passwords only. Login stays lenient so accounts made under the old rule can still sign in.
NewPassword = Annotated[str, Field(min_length=8, max_length=32), AfterValidator(_strong)]


class Login(BaseModel):
    email: str = Field(max_length=254, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    password: str = Field(min_length=8, max_length=128)


NAME_IN_PASSWORD = "Password must not contain your username"


class Register(Login):
    password: NewPassword
    username: str = Field(min_length=3, max_length=30, pattern=r"^\w+$")

    @model_validator(mode="after")
    def _no_name(self):
        if self.username.lower() in self.password.lower():
            raise ValueError(NAME_IN_PASSWORD)
        return self


def _start_session(user_id: int, response: Response):
    token = secrets.token_urlsafe(32)
    _query("UPDATE users SET login_time = %s, session_hash = %s WHERE id = %s",
           (_now(), _token_hash(token), user_id))
    response.set_cookie("session", token, max_age=int(SESSION.total_seconds()),
                        httponly=True, samesite="strict",
                        secure=os.getenv("COOKIE_SECURE") == "1")


def current_user(session: str = Cookie("")) -> dict:
    user = _query("SELECT * FROM users WHERE session_hash = %s", (_token_hash(session),))
    if not user or _now() - user["login_time"] > SESSION:
        raise HTTPException(401, "Please log in")
    return user


def _send_email(to: str, subject: str, body: str):
    """Sends through SMTP_* settings; with no SMTP_HOST it prints the email (for local use)."""
    host = os.getenv("SMTP_HOST")
    if not host:
        print(f"--- email to {to}: {subject}\n{body}\n---", flush=True)
        return
    msg = EmailMessage()
    msg["From"], msg["To"], msg["Subject"] = os.environ["SMTP_FROM"], to, subject
    msg.set_content(body)
    try:
        with smtplib.SMTP(host, int(os.getenv("SMTP_PORT", "587")), timeout=15) as smtp:
            smtp.starttls()
            if os.getenv("SMTP_USER"):
                smtp.login(os.environ["SMTP_USER"], os.environ["SMTP_PASSWORD"])
            smtp.send_message(msg)
    except (OSError, smtplib.SMTPException) as e:
        print(f"Could not send email to {to}: {e}", flush=True)


def _code_hash(email: str, code: str) -> str:
    return _token_hash(f"{email.lower()}:{code}")


def _issue_activation(user_id: int, email: str, background: BackgroundTasks):
    """Stores a fresh link token and 6-digit code (valid 24 hours) and emails them."""
    token = secrets.token_urlsafe(32)
    code = f"{secrets.randbelow(10**6):06d}"
    _query("""UPDATE users SET activation_token_hash = %s, activation_code_hash = %s,
              activation_expires = %s, activation_tries = 0 WHERE id = %s""",
           (_token_hash(token), _code_hash(email, code), _now() + ACTIVATION, user_id))
    link = f"{os.getenv('APP_URL', 'http://localhost:8080').rstrip('/')}/api/activate?token={token}"
    background.add_task(_send_email, email, "Activate your Stock data account",
                        f"Open this link to activate your account:\n{link}\n\n"
                        f"Or enter this code on the sign-in page: {code}\n\n"
                        "Both expire in 24 hours. If you did not sign up, ignore this email.")


@router.post("/register")
def register(body: Register, background: BackgroundTasks):
    try:
        user = _query("""INSERT INTO users (username, email, password_hash, activated)
                         VALUES (%s, %s, %s, false) RETURNING id""",
                      (body.username, body.email, _hash(body.password, secrets.token_bytes(16))))
    except psycopg.errors.UniqueViolation:
        raise HTTPException(409, "That username or email is already registered")
    _issue_activation(user["id"], body.email, background)
    return {"pending": True, "email": body.email}


class Resend(BaseModel):
    email: str = Field(max_length=254, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


@router.post("/resend")
def resend(body: Resend, background: BackgroundTasks):
    user = _query("SELECT id FROM users WHERE lower(email) = lower(%s) AND NOT activated", (body.email,))
    if user:
        _issue_activation(user["id"], body.email, background)
    return {}  # same answer either way, so this does not reveal which emails exist


@router.get("/activate")
def activate_link(token: str):
    user = _query("""UPDATE users SET activated = true, activation_token_hash = NULL,
                     activation_code_hash = NULL, activation_expires = NULL
                     WHERE activation_token_hash = %s AND NOT activated AND activation_expires > %s
                     RETURNING id""", (_token_hash(token), _now()))
    return RedirectResponse("/?activated=1" if user else "/?activated=0", status_code=303)


class Activate(Resend):
    code: str = Field(pattern=r"^\d{6}$")


@router.post("/activate")
def activate_code(body: Activate, response: Response):
    bad = HTTPException(400, "That code is wrong or has expired. Request a new one.")
    user = _query("""UPDATE users SET activation_tries = activation_tries + 1
                     WHERE lower(email) = lower(%s) AND NOT activated AND activation_expires > %s
                     AND activation_tries < %s RETURNING *""", (body.email, _now(), MAX_CODE_TRIES))
    if not user or not hmac.compare_digest(user["activation_code_hash"] or "", _code_hash(body.email, body.code)):
        raise bad
    _query("""UPDATE users SET activated = true, activation_token_hash = NULL,
              activation_code_hash = NULL, activation_expires = NULL WHERE id = %s""", (user["id"],))
    _start_session(user["id"], response)
    return {"username": user["username"]}


@router.post("/forgot")
def forgot(body: Resend, background: BackgroundTasks):
    user = _query("SELECT id FROM users WHERE lower(email) = lower(%s)", (body.email,))
    if user:
        code = f"{secrets.randbelow(10**6):06d}"
        _query("UPDATE users SET reset_code_hash = %s, reset_expires = %s, reset_tries = 0 WHERE id = %s",
               (_code_hash(body.email, code), _now() + RESET, user["id"]))
        background.add_task(_send_email, body.email, "Your Stock data password reset code",
                            f"Your code is {code}. It expires in 15 minutes.\n"
                            "If you did not ask to reset your password, ignore this email.")
    return {}  # same answer either way, so this does not reveal which emails exist


class Reset(Activate):
    password: NewPassword


@router.post("/reset")
def reset(body: Reset):
    user = _query("""UPDATE users SET reset_tries = reset_tries + 1
                     WHERE lower(email) = lower(%s) AND reset_expires > %s AND reset_tries < %s
                     RETURNING *""", (body.email, _now(), MAX_CODE_TRIES))
    if not user or not hmac.compare_digest(user["reset_code_hash"] or "", _code_hash(body.email, body.code)):
        raise HTTPException(400, "That code is wrong or has expired. Request a new one.")
    if user["username"].lower() in body.password.lower():
        raise HTTPException(400, NAME_IN_PASSWORD)
    # A reset proves the address is theirs, so it also activates the account. It signs out every device.
    _query("""UPDATE users SET password_hash = %s, activated = true, session_hash = NULL,
              reset_code_hash = NULL, reset_expires = NULL WHERE id = %s""",
           (_hash(body.password, secrets.token_bytes(16)), user["id"]))
    return {}


@router.post("/login")
def login(body: Login, response: Response):
    user = _query("SELECT * FROM users WHERE lower(email) = lower(%s)", (body.email,))
    # Hash even for an unknown email, so response time does not reveal which emails exist.
    stored = user["password_hash"] if user else "00" * 16 + "$"
    ok = hmac.compare_digest(_hash(body.password, bytes.fromhex(stored.split("$")[0])), stored)
    if not user or not ok:
        raise HTTPException(401, "Wrong email or password")
    if not user["activated"]:
        raise HTTPException(403, "Activate your account first: use the link or code we emailed you.")
    _start_session(user["id"], response)
    return {"username": user["username"]}


@router.post("/logout")
def logout(response: Response, user: dict = Depends(current_user)):
    _query("UPDATE users SET logout_time = %s, session_hash = NULL WHERE id = %s", (_now(), user["id"]))
    response.delete_cookie("session")
    return {}


@router.get("/me")
def me(user: dict = Depends(current_user)):
    return {"username": user["username"]}


class Selection(BaseModel):
    symbol: str = Field(min_length=1, max_length=32)
    exchange: str = Field(min_length=1, max_length=16)


@router.post("/selection")
def selection(body: Selection, user: dict = Depends(current_user)):
    """Records that this user picked a stock."""
    _query("INSERT INTO query_log (user_id, symbol, exchange) VALUES (%s, %s, %s)",
           (user["id"], body.symbol.upper(), body.exchange))
    return {}
