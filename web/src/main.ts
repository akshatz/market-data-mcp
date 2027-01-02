type Match = { symbol: string; name: string };
type Quote = { symbol: string; name: string; date: string; close: number };
type Point = { date: string; close: number; high: number; low: number };
type Signal = { text: string; note: string };
type News = { title: string | null; url: string | null };
type Bar = { time: string; close: number; high: number; low: number };

// 1d is the latest trading day in 5-minute steps; the rest are daily closes.
const PERIODS = ["1d", "5d", "1mo", "3mo", "6mo", "ytd", "1y", "5y"];
const LABEL: Record<string, string> = { "1d": "1D", "5d": "5D", "1mo": "1M", "3mo": "3M", "6mo": "6M", ytd: "YTD", "1y": "1Y", "5y": "5Y" };
let tab = "1d";

const $ = <T extends Element>(id: string) => document.getElementById(id) as unknown as T;
const exchange = $<HTMLSelectElement>("exchange");
const tabs = $<HTMLDivElement>("tabs");
const graphNote = $<HTMLParagraphElement>("graph-note");
const search = $<HTMLInputElement>("search");
const matches = $<HTMLUListElement>("matches");
const title = $<HTMLHeadingElement>("quote");
const line = $<SVGPolylineElement>("line");
const news = $<HTMLUListElement>("news");
const refs = $<HTMLHeadingElement>("refs");
const graph = $<HTMLElement>("graph");
const cursor = $<SVGLineElement>("cursor");
const hover = $<HTMLDivElement>("hover");
const tip = $<HTMLDivElement>("tip");
let points: Point[] = [];
const advice = $<HTMLParagraphElement>("advice");

let selected = "";
let timer: number | undefined;
let searchId = 0;
let loadId = 0;
let graphId = 0;

async function api<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const res = await fetch(`/api/${path}?${new URLSearchParams(params)}`);
  if (res.status === 401) showLogin();
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.detail ?? "Request failed. Is the API running?");
  return res.json();
}

function clear() {
  title.textContent = "";
  line.setAttribute("points", "");
  news.replaceChildren();
  refs.hidden = true;
  graph.hidden = true;
  graphId++; // a graph still loading for the old stock must not appear
  graphNote.textContent = "";
  points = [];
  hideHover();
  advice.textContent = "";
}

// Records the pick; logging must never block showing the stock.
function logSelection(symbol: string) {
  void fetch("/api/selection", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ symbol, exchange: exchange.value }),
  }).catch(() => {});
}

function option(label: string, symbol: string) {
  const li = document.createElement("li");
  const button = document.createElement("button");
  button.textContent = label;
  button.onclick = () => {
    selected = symbol;
    search.value = symbol;
    matches.replaceChildren();
    logSelection(symbol);
    load();
  };
  li.append(button);
  return li;
}

search.oninput = () => {
  clearTimeout(timer);
  const id = ++searchId;
  const q = search.value.trim();
  if (!q) return matches.replaceChildren();
  timer = window.setTimeout(async () => {
    const found = await api<Match[]>("search", { q, exchange: exchange.value }).catch(() => []);
    if (id !== searchId) return; // a newer keystroke won
    matches.replaceChildren(
      ...found.map((m) => option(`${m.name} - ${m.symbol}`, m.symbol)),
      option(`Use "${q.toUpperCase()}" as symbol`, q.toUpperCase()),
    );
  }, 300);
};

async function load() {
  if (!selected) return;
  const id = ++loadId;
  clear();
  title.textContent = "Loading...";
  const params = { symbol: selected, exchange: exchange.value };
  void drawGraphs(); // in parallel with the quote, news and signal
  try {
    const [quote, items, signal] = await Promise.all([
      api<Quote>("quote", params),
      api<News[]>("news", params).catch(() => []),
      api<Signal>("recommendation", params).catch((e: Error) => ({ text: e.message, note: "" })),
    ]);
    if (id !== loadId) return;
    title.textContent = `${quote.name ? `${quote.name} - ` : ""}${quote.symbol}: ${quote.close.toFixed(2)} (${quote.date})`;
    advice.textContent = `${signal.text} ${signal.note}`;
    refs.hidden = !items.length;
    news.replaceChildren(...items.map((n) => {
      const li = document.createElement("li");
      const el = document.createElement(n.url?.startsWith("https://") ? "a" : "span");
      el.textContent = n.title ?? "Untitled";
      if (el instanceof HTMLAnchorElement) Object.assign(el, { href: n.url, target: "_blank", rel: "noopener noreferrer" });
      li.append(el);
      return li;
    }));
  } catch (e) {
    if (id === loadId) title.textContent = (e as Error).message;
  }
}

// The polyline's points for closes, in a 600 x height box (same scaling as the big graph).
function polylinePoints(closes: number[], height: number) {
  const min = Math.min(...closes);
  const range = Math.max(...closes) - min || 1;
  return closes
    .map((c, i) => `${(i / Math.max(closes.length - 1, 1)) * 600},${height - 10 - ((c - min) / range) * (height - 20)}`)
    .join(" ");
}

async function fetchHistory(period: string, params: Record<string, string>): Promise<Point[]> {
  if (period !== "1d") return api<Point[]>("history", { ...params, period });
  const bars = await api<Bar[]>("intraday", params);
  return bars.map((b) => ({ date: b.time, close: b.close, high: b.high, low: b.low }));
}

function drawOne(data: Point[]) {
  if (data.length < 2) {
    graphNote.textContent = "Not enough prices for this period yet.";
    return;
  }
  const closes = data.map((p) => p.close);
  $<HTMLElement>("range").textContent = `Closing price: low ${Math.min(...closes).toFixed(2)}, high ${Math.max(...closes).toFixed(2)}`;
  $<HTMLSpanElement>("start").textContent = data[0]!.date;
  $<HTMLSpanElement>("end").textContent = data.at(-1)!.date;
  graph.hidden = false;
  points = data;
  line.setAttribute("points", polylinePoints(closes, 200));
  if (tab === "ytd" && data[0]!.date.slice(0, 4) < data.at(-1)!.date.slice(0, 4)) {
    graphNote.textContent = `Early in the year, YTD starts from the last close of the previous year (${data[0]!.date}).`;
  }
}

// Draws the graph for the selected period tab.
async function drawGraphs() {
  if (!selected) return;
  const id = ++graphId;
  const params = { symbol: selected, exchange: exchange.value };
  graph.hidden = true;
  graphNote.textContent = "";
  try {
    const data = await fetchHistory(tab, params);
    if (id !== graphId) return;
    drawOne(data);
  } catch (e) {
    if (id === graphId) graphNote.textContent = (e as Error).message;
  }
}

function buildTabs() {
  tabs.replaceChildren(...PERIODS.map((p) => {
    const button = document.createElement("button");
    button.type = "button";
    button.role = "tab";
    button.textContent = LABEL[p]!;
    button.dataset.tab = p;
    button.onclick = () => {
      tab = p;
      tabs.querySelectorAll("button").forEach((b) => b.setAttribute("aria-selected", String(b === button)));
      void drawGraphs();
    };
    button.setAttribute("aria-selected", String(p === tab));
    return button;
  }));
}
buildTabs();

function hideHover() {
  cursor.setAttribute("visibility", "hidden");
  tip.hidden = true;
  hover.textContent = "\u00a0"; // keep the row's height
}

function showHover(event: PointerEvent) {
  if (!points.length) return;
  const box = (event.currentTarget as Element).getBoundingClientRect();
  const at = Math.min(Math.max((event.clientX - box.left) / box.width, 0), 1);
  const last = points.length - 1;
  const i = Math.round(at * last);
  const x = String((i / Math.max(last, 1)) * 600);
  cursor.setAttribute("x1", x);
  cursor.setAttribute("x2", x);
  cursor.setAttribute("visibility", "visible");
  hover.textContent = `${points[i]!.date}: ${points[i]!.close.toFixed(2)}`;

  // The polyline's y values use the same 200-unit height as the SVG on screen.
  const y = line.points.getItem(i).y * (box.height / 200);
  const leftSide = i > last / 2; // flip near the right edge so it stays on screen
  const { high, low } = points[i]!;
  tip.textContent = `${hover.textContent}\nHigh: ${high.toFixed(2)}\nLow: ${low.toFixed(2)}`;
  tip.style.left = `${(i / Math.max(last, 1)) * 100}%`;
  tip.style.top = `${y}px`;
  tip.style.transform = `translate(${leftSide ? "calc(-100% - 8px)" : "8px"}, -50%)`;
  tip.hidden = false;
}

const plot = line.ownerSVGElement!;
plot.addEventListener("pointermove", showHover);
plot.addEventListener("pointerdown", showHover); // tap on touch screens
plot.addEventListener("pointerleave", hideHover);

exchange.onchange = () => {
  clearTimeout(timer);
  searchId++;
  loadId++;
  selected = search.value = "";
  matches.replaceChildren();
  clear();
  if (exchange.value === "DOWJONES") {
    selected = search.value = "^DJI"; // one index, so show it straight away
    logSelection(selected);
    load();
  }
};

const form = $<HTMLFormElement>("auth");
const app = $<HTMLDivElement>("app");
const username = form.elements.namedItem("username") as HTMLInputElement;
const submit = $<HTMLButtonElement>("submit");
const toggle = $<HTMLButtonElement>("toggle");
const error = $<HTMLParagraphElement>("error");
let registering = false;

function showLogin() {
  app.hidden = true;
  otp.hidden = true;
  form.hidden = false;
}

// Second form: enter the emailed code to activate, or ask for and use a password-reset code.
const otp = $<HTMLFormElement>("otp");
const otpError = $<HTMLParagraphElement>("otp-error");
const otpField = (name: string) => otp.elements.namedItem(name) as HTMLInputElement;
type OtpMode = "activate" | "forgot" | "reset";
let otpMode: OtpMode = "activate";

function showOtp(mode: OtpMode, email = "") {
  otpMode = mode;
  form.hidden = true;
  otp.hidden = false;
  otpError.textContent = "";
  if (email) otpField("email").value = email;
  otpField("email").hidden = mode !== "forgot";
  for (const name of ["code", "password"]) {
    const field = otpField(name);
    field.hidden = field.disabled = mode === "forgot" || (name === "password" && mode === "activate");
    field.required = !field.disabled;
  }
  $<HTMLParagraphElement>("otp-intro").textContent = {
    activate: `We emailed ${email} a link and a 6-digit code. Click the link, or enter the code here. Both work for 24 hours.`,
    forgot: "Enter your email address and we will send you a code to reset your password.",
    reset: `We emailed a code to ${email}. Enter it with a new password. It works for 15 minutes.`,
  }[mode];
  $<HTMLButtonElement>("otp-submit").textContent = { activate: "Activate", forgot: "Send code", reset: "Change password" }[mode];
  $<HTMLButtonElement>("otp-resend").hidden = mode === "forgot";
}

function detailText(body: { detail?: unknown } | null) {
  const d = body?.detail;
  if (typeof d === "string") return d;
  const msg = Array.isArray(d) ? (d[0] as { msg?: string } | undefined)?.msg : undefined;
  return msg ? msg.replace(/^Value error, /, "") : "Check your details and try again.";
}

async function post(path: string, data: unknown) {
  const res = await fetch(`/api/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  const body = await res.json().catch(() => null);
  return { ok: res.ok, body, message: detailText(body) };
}

$<HTMLButtonElement>("forgot").onclick = () => showOtp("forgot", (form.elements.namedItem("email") as HTMLInputElement).value);
$<HTMLButtonElement>("otp-back").onclick = showLogin;
$<HTMLButtonElement>("otp-resend").onclick = async () => {
  await post(otpMode === "activate" ? "resend" : "forgot", { email: otpField("email").value });
  otpError.textContent = "If that address needs a code, a new one is on its way.";
};

otp.onsubmit = async (event) => {
  event.preventDefault();
  otpError.textContent = "";
  const email = otpField("email").value;
  const code = otpField("code").value;
  if (otpMode === "forgot") {
    await post("forgot", { email });
    return showOtp("reset", email);
  }
  const r = otpMode === "activate" ? await post("activate", { email, code }) : await post("reset", { email, code, password: otpField("password").value });
  if (!r.ok) {
    otpError.textContent = r.message;
    return;
  }
  if (otpMode === "activate") return enter(r.body.username);
  otp.reset();
  showLogin();
  error.textContent = "Password changed. Log in with the new one.";
};

async function enter(name: string) {
  form.reset();
  form.hidden = true;
  app.hidden = false;
  error.textContent = "";
  $<HTMLSpanElement>("who").textContent = `Signed in as ${name}`;
  try {
    const list = await api<string[]>("exchanges");
    exchange.replaceChildren(...list.map((x) => new Option(x)));
  } catch (e) {
    title.textContent = (e as Error).message;
  }
}

toggle.onclick = () => {
  registering = !registering;
  username.hidden = username.disabled = !registering;
  username.required = registering;
  const pw = form.elements.namedItem("password") as HTMLInputElement;
  pw.maxLength = registering ? 32 : 128; // new passwords are 8-32 characters with a mix; login stays lenient
  pw.pattern = registering ? "(?=.*[a-z])(?=.*[A-Z])(?=.*\\d)(?=.*[^A-Za-z0-9]).{8,32}" : "";
  pw.title = registering ? "8 to 32 characters with an uppercase letter, a lowercase letter, a number and a special character" : "";
  pw.placeholder = registering ? "Password (8-32 characters: A-Z, a-z, 0-9, symbol)" : "Password";
  submit.textContent = registering ? "Create account" : "Log in";
  toggle.textContent = registering ? "I already have an account" : "Create an account";
  error.textContent = "";
};

form.onsubmit = async (event) => {
  event.preventDefault();
  error.textContent = "";
  const res = await fetch(`/api/${registering ? "register" : "login"}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(Object.fromEntries(new FormData(form))),
  });
  const body = await res.json().catch(() => null);
  if (res.ok && body.pending) return showOtp("activate", body.email);
  if (res.ok) return enter(body.username);
  if (res.status === 403) {
    await fetch("/api/resend", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: (form.elements.namedItem("email") as HTMLInputElement).value }) });
    return showOtp("activate", (form.elements.namedItem("email") as HTMLInputElement).value);
  }
  error.textContent = detailText(body);
};

$<HTMLButtonElement>("logout").onclick = async () => {
  await fetch("/api/logout", { method: "POST" });
  location.reload(); // drops everything the last user loaded
};

api<{ username: string }>("me")
  .then((user) => enter(user.username))
  .catch(() => {
    showLogin();
    const activated = new URLSearchParams(location.search).get("activated");
    if (activated) error.textContent = activated === "1" ? "Account activated. Log in." : "That link is invalid or has expired. Log in to get a new one.";
  });
