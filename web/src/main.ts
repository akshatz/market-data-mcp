type Match = { symbol: string; name: string };
type Quote = { symbol: string; name: string; date: string; close: number };
type Point = { date: string; close: number; high: number; low: number };
type Signal = { text: string; note: string };
type News = { title: string | null; url: string | null };

const $ = <T extends Element>(id: string) => document.getElementById(id) as unknown as T;
const exchange = $<HTMLSelectElement>("exchange");
const period = $<HTMLSelectElement>("period");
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
  points = [];
  hideHover();
  advice.textContent = "";
}

function option(label: string, symbol: string) {
  const li = document.createElement("li");
  const button = document.createElement("button");
  button.textContent = label;
  button.onclick = () => {
    selected = symbol;
    search.value = symbol;
    matches.replaceChildren();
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
  try {
    const [quote, history, items, signal] = await Promise.all([
      api<Quote>("quote", params),
      api<Point[]>("history", { ...params, period: period.value }),
      api<News[]>("news", params).catch(() => []),
      api<Signal>("recommendation", params).catch((e: Error) => ({ text: e.message, note: "" })),
    ]);
    if (id !== loadId) return;
    title.textContent = `${quote.name ? `${quote.name} - ` : ""}${quote.symbol}: ${quote.close.toFixed(2)} (${quote.date})`;
    advice.textContent = `${signal.text} ${signal.note}`;
    const closes = history.map((p) => p.close);
    const min = Math.min(...closes);
    const max = Math.max(...closes);
    const range = max - min || 1;
    $<HTMLElement>("range").textContent = `Closing price: low ${min.toFixed(2)}, high ${max.toFixed(2)}`;
    $<HTMLSpanElement>("start").textContent = history[0]?.date ?? "";
    $<HTMLSpanElement>("end").textContent = history.at(-1)?.date ?? "";
    graph.hidden = false;
    points = history;
    line.setAttribute("points", closes
      .map((c, i) => `${(i / Math.max(closes.length - 1, 1)) * 600},${190 - ((c - min) / range) * 180}`)
      .join(" "));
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

period.onchange = load;
exchange.onchange = () => {
  clearTimeout(timer);
  searchId++;
  loadId++;
  selected = search.value = "";
  matches.replaceChildren();
  clear();
  if (exchange.value === "DOWJONES") {
    selected = search.value = "^DJI"; // one index, so show it straight away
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
  form.hidden = false;
}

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
  if (res.ok) return enter(body.username);
  error.textContent = typeof body?.detail === "string" ? body.detail : "Check your details and try again.";
};

$<HTMLButtonElement>("logout").onclick = async () => {
  await fetch("/api/logout", { method: "POST" });
  location.reload(); // drops everything the last user loaded
};

api<{ username: string }>("me")
  .then((user) => enter(user.username))
  .catch(showLogin);
