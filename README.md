# Market Data MCP

Stock quotes, price history, news and a rule-based buy/sell/hold signal, available as an MCP server and as a small web UI. Data comes from Yahoo Finance through `yfinance`.

> **Not investment advice.** The BUY/SELL/HOLD signal uses past prices only and has not been backtested.
>
> **Unofficial, possibly delayed data.** `yfinance` is an unofficial library that reads Yahoo Finance's public pages. Prices may be delayed, wrong or missing, and Yahoo can change or block access at any time. Yahoo offers its data for personal use: do not resell it or build a commercial service on it. Check important prices with your broker before you trade.

## Requirements

- Python 3.10 or later
- Node.js 20.19+ or 22.12+ (web UI only)

## Setup

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Use it with Claude Code

Run the server over HTTP with your own key (pick a long random one and keep it out of git):

```bash
export MCP_API_KEY="$(openssl rand -hex 32)"
PORT=8001 python server.py --http
```

Then register it:

```bash
claude mcp add --transport http market-data http://localhost:8001/mcp \
  --header "Authorization: Bearer $MCP_API_KEY"
```

`claude mcp list` should show `market-data` as connected. Try: "What is the latest close for INFY on NSE?"

- The key is saved in `~/.claude.json`. Don't use `--scope project`: that writes it to `.mcp.json`, which is meant to be committed.
- The server is read-only: its tools fetch prices and news and change nothing.
- Only expose the port to your own machine. Don't put it on a public URL without HTTPS and per-user sign-in.

## Web UI

First create `.env` in the project root (it is ignored by git). Use a long password of letters and numbers:

```
POSTGRES_PASSWORD=change-me
DATABASE_URL=postgresql://market:change-me@127.0.0.1:5440/market
```

Then run the API and the UI in two terminals, both starting from the project root.

```bash
# Terminal 1: database and API
docker compose up -d db
source .venv/bin/activate
uvicorn api:app --port 8000 --env-file .env
```

```bash
# Terminal 2: UI
cd web
npm install
npm run dev
```

Open http://localhost:5173 and create an account.

### What it shows

- Stock search by name or symbol on the chosen exchange
- Company name, latest closing price and date
- The BUY, SELL or HOLD signal with its reasons and the 50-day closing high and low
- A closing price graph with a tab for each period: 1D (5-minute prices), 5D, 1M, 3M, 6M, YTD, 1Y and 5Y. Hover or tap it to see that point's close, high and low
- Recent news links under References

### Accounts

Stock data in the web UI needs a login. Accounts are kept in the `users` table of a Postgres database (`DATABASE_URL`): username, email, password hash (scrypt), last login time and last logout time, in UTC. A login lasts 7 days, and each account has one active session. There is no password reset or email verification. Set `COOKIE_SECURE=1` when serving over HTTPS. The MCP server does not use these accounts.

## MCP server

Over stdio, for clients such as Claude Desktop (use absolute paths):

```json
{
  "mcpServers": {
    "market-data": {
      "command": "/path/to/market-data-mcp/.venv/bin/python",
      "args": ["/path/to/market-data-mcp/server.py"]
    }
  }
}
```

Over streamable HTTP, served at `http://localhost:8001/mcp`:

```bash
PORT=8001 python server.py --http
```

The port is set to 8001 here so it can run alongside the web API.

### Tools

| Tool | Returns |
|---|---|
| `search_stocks` | Stocks matching a name or symbol |
| `get_quote` | Company name, latest daily close and volume |
| `get_price_history` | Daily close, high and low for `5d`, `1mo`, `3mo`, `6mo`, `ytd`, `1y` or `5y` |
| `get_intraday` | Close, high and low every 5 minutes over the latest trading day |
| `get_company_news` | Recent headlines and links |
| `get_recommendation` | BUY, SELL or HOLD with reasons |

Indices: `NIFTY`, `BANKNIFTY`, `SENSEX`, `SP500`, `NASDAQ`, `DOW`, or any Yahoo symbol starting with `^`. The exchange is ignored for them.

Supported exchanges: NSE (default), BSE, NYSE, NASDAQ, DOWJONES, LSE, TOKYO, HONGKONG, SHANGHAI, SHENZHEN, TORONTO, AUSTRALIA, XETRA, PARIS and SINGAPORE. `DOWJONES` is the Dow Jones Industrial Average index rather than an exchange; choosing it shows the index.

## How the signal works

| Check | +1 | −1 |
|---|---|---|
| Price compared with its 50-day average | above | below |
| 20-day average compared with 50-day average | above | below |
| 14-day RSI | under 30 | over 70 |

A total of 2 or more is **BUY**, −2 or less is **SELL**, and anything else is **HOLD**. It needs at least 50 days of prices. It uses past prices only, ignores news and fundamentals, and has not been backtested.

## In laptop-ai-backend

`laptop-ai-backend` can run this server as its `market-data` service, built from this repository with `Dockerfile`. It listens on `http://localhost:8013/mcp` (`http://market-data:8000/mcp` inside the stack) and needs `MARKET_DATA_API_KEY` in that project's `.env`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8000` | Port for `server.py --http` |
| `MCP_API_KEY` | unset | HTTP MCP requests need `Authorization: Bearer <key>`. `server.py --http` refuses to start without it (or `AUTHENTIK_USERINFO_URL`), unless `ALLOW_NO_AUTH=1` |
| `AUTHENTIK_USERINFO_URL` | unset | Also accept an Authentik access token as `Authorization: Bearer <token>`, checked against this userinfo URL (for example `https://auth.example.com/application/o/userinfo/`) and cached for a minute. Any valid token from that Authentik is accepted. If Authentik cannot be reached, requests are refused. `MCP_API_KEY` keeps working alongside it |
| `ALLOW_NO_AUTH` | unset | Set to `1` to run `--http` without `MCP_API_KEY` or `AUTHENTIK_USERINFO_URL` (not recommended) |
| `HOST` | `127.0.0.1` | Address for `server.py --http`. The Docker image sets `0.0.0.0` |
| `RATE_LIMIT` | `60` | Requests per minute per IP; the total limit is five times this |
| `MARKET_DATA_PROVIDER` | `yfinance` | Where prices come from; only `yfinance` is built in |
| `DATABASE_URL` | none, required by the web API | Postgres connection for accounts; Docker Compose sets its own for the `web` service |
| `POSTGRES_PASSWORD` | none, required by Docker Compose | Password for the Compose database |
| `COOKIE_SECURE` | unset | Set to `1` to send the login cookie over HTTPS only |
| `TRUST_PROXY` | unset | Set to `1` to read the client IP from `X-Forwarded-For`, only behind a trusted proxy |

## Docker

Web UI, API and Postgres, at http://localhost:8080 (needs `.env`, see above):

```bash
docker compose up -d --build
```

The `pgdata` volume keeps the accounts between runs. To look at them:

```bash
docker compose exec db psql -U market -c "SELECT username, email, login_time, logout_time FROM users"
```

`Dockerfile` builds the HTTP MCP server only:

```bash
docker build -t market-data-mcp .
docker run -p 8000:8000 -e MCP_API_KEY=your-secret market-data-mcp
```

Without `MCP_API_KEY` or `AUTHENTIK_USERINFO_URL` the HTTP server refuses to start, so set it before running it (`ALLOW_NO_AUTH=1` skips the check, and then anyone who can reach the port can use the server).

## License

[MIT](LICENSE). The MIT license covers this code only. Market data comes from Yahoo Finance through `yfinance` and is subject to Yahoo's terms.
