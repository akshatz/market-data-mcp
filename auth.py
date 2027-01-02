"""User accounts for the web UI, stored in Postgres."""
import hashlib
import hmac
import os
import secrets
from datetime import datetime, timedelta, timezone

import psycopg
from psycopg.rows import dict_row
from fastapi import APIRouter, Cookie, Depends, HTTPException, Response
from pydantic import BaseModel, Field

DATABASE_URL = os.environ["DATABASE_URL"]
SESSION = timedelta(days=7)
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


class Login(BaseModel):
    email: str = Field(max_length=254, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    password: str = Field(min_length=8, max_length=128)


class Register(Login):
    username: str = Field(min_length=3, max_length=30, pattern=r"^\w+$")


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


@router.post("/register")
def register(body: Register, response: Response):
    try:
        user = _query("INSERT INTO users (username, email, password_hash) VALUES (%s, %s, %s) RETURNING id",
                      (body.username, body.email, _hash(body.password, secrets.token_bytes(16))))
    except psycopg.errors.UniqueViolation:
        raise HTTPException(409, "That username or email is already registered")
    _start_session(user["id"], response)
    return {"username": body.username}


@router.post("/login")
def login(body: Login, response: Response):
    user = _query("SELECT * FROM users WHERE lower(email) = lower(%s)", (body.email,))
    # Hash even for an unknown email, so response time does not reveal which emails exist.
    stored = user["password_hash"] if user else "00" * 16 + "$"
    ok = hmac.compare_digest(_hash(body.password, bytes.fromhex(stored.split("$")[0])), stored)
    if not user or not ok:
        raise HTTPException(401, "Wrong email or password")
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
