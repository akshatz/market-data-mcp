"""HTTP API for the web UI. Run: uvicorn api:app --port 8000 --env-file .env"""
import os

from fastapi import Depends, FastAPI, HTTPException
from fastapi.staticfiles import StaticFiles

import auth
import server

app = FastAPI()
app.add_middleware(server.Guard, api_key=None,
                   per_minute=int(os.getenv("RATE_LIMIT", "60")))
app.include_router(auth.router)
logged_in = [Depends(auth.current_user)]


def run(fn, *args):
    try:
        return fn(*args)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception:
        raise HTTPException(502, "Could not reach the data source. Retry later.")


@app.get("/api/exchanges", dependencies=logged_in)
def exchanges():
    return list(server.SUFFIXES)


@app.get("/api/search", dependencies=logged_in)
def search(q: str, exchange: str = "NSE"):
    return run(server.search_stocks, q, exchange)


@app.get("/api/quote", dependencies=logged_in)
def quote(symbol: str, exchange: str = "NSE"):
    return run(server.get_quote, symbol, exchange)


@app.get("/api/history", dependencies=logged_in)
def history(symbol: str, period: str = "1mo", exchange: str = "NSE"):
    return run(server.get_price_history, symbol, period, exchange)


@app.get("/api/intraday", dependencies=logged_in)
def intraday(symbol: str, exchange: str = "NSE"):
    return run(server.get_intraday, symbol, exchange)


@app.get("/api/recommendation", dependencies=logged_in)
def recommendation(symbol: str, exchange: str = "NSE"):
    return run(server.get_recommendation, symbol, exchange)


@app.get("/api/news", dependencies=logged_in)
def news(symbol: str, exchange: str = "NSE"):
    return run(server.get_company_news, symbol, 5, exchange)


# The built web UI, present only in the Docker image. Mounted last so /api routes win.
if os.path.isdir("static"):
    app.mount("/", StaticFiles(directory="static", html=True))
