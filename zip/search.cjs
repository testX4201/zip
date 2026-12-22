// Looking things up: web, news, Wikipedia, YouTube, weather, pages and PDFs.
// `web` asks the Mac app, which loads pages in a real browser engine out of
// sight. Search engines send unrelated results to plain requests from a program,
// and a wrong page is worse than none. Without the app (tests, scripts) only
// the plain requests below are used.
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const { setTimeout: pause } = require("node:timers/promises");
const execFileAsync = promisify(execFile);

const AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

async function get(
  url,
  { signal, timeout = 4500, method, body, headers = {} } = {},
) {
  const limit = AbortSignal.timeout(timeout);
  const resp = await fetch(url, {
    method,
    body,
    headers: {
      "User-Agent": AGENT,
      "Accept-Language": "en-US,en;q=0.9",
      ...headers,
    },
    redirect: "follow",
    signal: signal ? AbortSignal.any([signal, limit]) : limit,
  });
  return resp;
}
const getJson = async (url, opts) => {
  const r = await get(url, opts);
  if (!r.ok) throw Error(`HTTP ${r.status}`);
  return r.json();
};

const NAMED = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
  deg: "°",
  middot: "·",
};
const entities = (s) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (all, hex, dec, name) => {
    const code = hex ? parseInt(hex, 16) : dec ? Number(dec) : 0;
    if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
    return NAMED[String(name || "").toLowerCase()] ?? all;
  });
const plain = (html) =>
  entities(
    String(html || "")
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();

// Readable text with one line per block, taken from the article when there is one.
function htmlToText(html) {
  let s = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(
      /<(script|style|noscript|template|svg|head|iframe)\b[\s\S]*?<\/\1\s*>/gi,
      " ",
    );
  let best = "";
  for (const m of s.matchAll(
    /<(article|main)\b[^>]*>([\s\S]*?)<\/\1\s*>|<div\b[^>]*\b(?:id="(?:mw-content-text|content|main-content)"|role="main")[^>]*>([\s\S]*)/gi,
  )) {
    const inside = m[2] ?? m[3] ?? "";
    if (inside.length > best.length) best = inside;
  }
  if (plain(best).length > 600) s = best;
  return entities(
    s
      .replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, "\n")
      .replace(/<\/?(?:td|th)\b[^>]*>/gi, " ")
      .replace(
        /<\/?(?:p|div|li|ul|ol|tr|table|h[1-6]|section|article|br|hr|blockquote|pre|dd|dt)\b[^>]*>/gi,
        "\n",
      )
      .replace(/<[^>]+>/g, ""),
  )
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

const COMMON = new Set(
  "the and for are was were what when where which who whom whose how why does did has have had with from that this these those about into over than then them they their there his her him she you your our its it's is in on at of to a an or by as be do if so no not can could will would should may might me my we us i am best latest current new now today find search show tell give list".split(
    " ",
  ),
);
const terms = (query) => [
  ...new Set(
    String(query || "")
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{N}.'’-]*/gu)
      ?.map((w) => w.replace(/['’]s$|[.'’-]+$/g, ""))
      .filter((w) => w.length > 1 && !COMMON.has(w)) || [],
  ),
];

// The parts of a page that speak to the question, in page order.
function passages(text, query, limit) {
  const all = String(text || "");
  if (all.length <= limit) return all;
  const want = terms(query);
  if (!want.length) return all.slice(0, limit);
  const blocks = [];
  const size = Math.max(160, Math.min(420, limit / 3));
  for (const line of all.split("\n")) {
    const last = blocks.at(-1);
    if (last && last.length + line.length < size)
      blocks[blocks.length - 1] = `${last}\n${line}`;
    else blocks.push(line);
  }
  const intro = blocks[0].slice(0, limit * 0.4);
  const best = blocks
    .map((block, at) => {
      const low = block.toLowerCase();
      const hits = want.filter((w) => low.includes(w)).length;
      return { at, block, score: hits + (hits && /\d/.test(block) ? 0.4 : 0) };
    })
    .slice(1)
    .filter((b) => b.score > 0)
    .sort((a, b) => b.score - a.score || a.at - b.at);
  const chosen = [];
  let used = intro.length;
  for (const b of best) {
    if (used + b.block.length > limit) continue;
    chosen.push(b);
    used += b.block.length;
  }
  if (!chosen.length) return all.slice(0, limit);
  return [
    intro,
    ...chosen.sort((a, b) => a.at - b.at).map((b) => b.block),
  ].join("\n…\n");
}

const isPdf = (url) => /\.pdf(?:$|[?#])|arxiv\.org\/pdf\//i.test(String(url));

async function readPage(
  url,
  { query = "", limit = 4000, signal, web, timeout = 5000 } = {},
) {
  const address = String(url || "").trim();
  if (!/^https?:\/\//i.test(address))
    return { url: address, error: "Only http and https addresses." };
  const cut = (page) => ({
    ...page,
    text: passages(page.text, query, limit),
  });
  if (web && isPdf(address)) {
    const pdf = await web({
      do: "pdf",
      url: address,
      hint: query,
      limit: 20000,
    });
    if (pdf?.text) return cut(pdf);
  }
  let problem = "";
  try {
    const r = await get(address, { signal, timeout });
    const type = r.headers.get("content-type") || "";
    if (/pdf/i.test(type) && web) {
      await r.body?.cancel();
      const pdf = await web({
        do: "pdf",
        url: address,
        hint: query,
        limit: 20000,
      });
      if (pdf?.text) return cut(pdf);
    } else if (r.ok) {
      const raw = (await r.text()).slice(0, 3_000_000);
      const text = /json|text\/plain/i.test(type) ? raw : htmlToText(raw);
      // A page that needs scripts, or a check for robots, has next to no text.
      if (text.length > 400 || !web)
        return cut({
          url: r.url || address,
          title: plain(
            raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1],
          ).slice(0, 160),
          text,
        });
    } else problem = `HTTP ${r.status}`;
  } catch (err) {
    if (signal?.aborted) throw err;
    problem = err?.message || String(err);
  }
  const page = web
    ? await web({ do: "read", url: address, limit: 20000 })
    : null;
  if (page?.text) return cut(page);
  return {
    url: address,
    error: page?.error || problem || "The page is empty.",
  };
}

// ---- Weather

const SKY = {
  0: "clear",
  1: "mostly clear",
  2: "partly cloudy",
  3: "overcast",
  45: "fog",
  48: "freezing fog",
  51: "light drizzle",
  53: "drizzle",
  55: "heavy drizzle",
  56: "freezing drizzle",
  57: "freezing drizzle",
  61: "light rain",
  63: "rain",
  65: "heavy rain",
  66: "freezing rain",
  67: "freezing rain",
  71: "light snow",
  73: "snow",
  75: "heavy snow",
  77: "snow grains",
  80: "light showers",
  81: "showers",
  82: "heavy showers",
  85: "snow showers",
  86: "heavy snow showers",
  95: "thunderstorm",
  96: "thunderstorm with hail",
  99: "thunderstorm with hail",
};
const WEATHER =
  /\b(?:weather|forecast|temperature|rain(?:ing|y)?|sunny|humidity|windy?|snow(?:ing)?|umbrella|how (?:hot|cold|warm))\b/i;
const NOT_A_PLACE =
  /\b(?:what(?:'|’)?s|whats|what|is|the|it|be|will|like|going|to|weather|forecast|temperature|rain(?:ing|y)?|sunny|humidity|windy?|snow(?:ing)?|umbrella|do|i|need|an?|how|hot|cold|warm|right|now|today|tonight|tomorrow|this|next|week(?:end)?|morning|afternoon|evening|night|on|in|at|for|near|me|here|outside|current(?:ly)?|local|please|hourly|daily|days?|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?|(?:jan|feb)(?:ruary|uary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|(?:nov|dec)(?:ember)?|\d+(?:st|nd|rd|th)?)\b|[?!.,-]/gi;

// macOS ships the coordinates of every time zone's city. That is where "the
// weather" means, without asking a server where this Mac is.
function homeCity(zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  try {
    const row = fs
      .readFileSync("/usr/share/zoneinfo/zone.tab", "utf8")
      .split("\n")
      .map((line) => line.split("\t"))
      .find((cols) => cols[2] === zone);
    const m = row?.[1].match(/^([+-]\d{4,6})([+-]\d{5,7})$/);
    if (!m) return null;
    const degrees = (v, whole) => {
      const sign = v[0] === "-" ? -1 : 1;
      const digits = v.slice(1);
      return (
        sign *
        (Number(digits.slice(0, whole)) +
          Number(digits.slice(whole, whole + 2)) / 60)
      );
    };
    return {
      name: zone.split("/").at(-1).replace(/_/g, " "),
      latitude: degrees(m[1], 2),
      longitude: degrees(m[2], 3),
    };
  } catch {
    return null;
  }
}
const weatherPlace = (query) =>
  String(query || "")
    .replace(NOT_A_PLACE, " ")
    .replace(/\s+/g, " ")
    .trim();

async function weather(query, signal) {
  const asked = weatherPlace(query);
  const home = homeCity();
  let place = home;
  if (asked && asked.toLowerCase() !== home?.name.toLowerCase()) {
    // "Sydney NSW Australia" only matches by its first words.
    const words = asked.split(" ");
    for (let n = words.length; n > 0 && place === home; n--) {
      const found = await getJson(
        `https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&format=json&name=${encodeURIComponent(words.slice(0, n).join(" "))}`,
        { signal },
      );
      if (found.results?.[0]) place = found.results[0];
    }
    if (place === home) return null;
  }
  if (!place) return null;
  const f = await getJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&timezone=auto&forecast_days=7&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m&hourly=temperature_2m,precipitation_probability,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,wind_speed_10m_max,uv_index_max`,
    { signal, timeout: 6000 },
  );
  const sky = (code) => SKY[code] || "";
  const nowAt = String(f.current?.time || "");
  const from = f.hourly?.time?.findIndex((t) => t >= nowAt) ?? -1;
  return {
    place: [place.name, place.admin1, place.country].filter(Boolean).join(", "),
    units: "°C, km/h, mm",
    now: {
      time: nowAt,
      temp: f.current?.temperature_2m,
      feels: f.current?.apparent_temperature,
      sky: sky(f.current?.weather_code),
      humidity_pct: f.current?.relative_humidity_2m,
      wind: f.current?.wind_speed_10m,
    },
    next_hours:
      from < 0
        ? []
        : [3, 6, 9, 12, 18, 24].map(
            (h) =>
              `${f.hourly.time[from + h]?.slice(5).replace("T", " ")} ${f.hourly.temperature_2m[from + h]}° ${sky(f.hourly.weather_code[from + h])}, rain ${f.hourly.precipitation_probability[from + h] ?? 0}%`,
          ),
    days: (f.daily?.time || []).map((date, i) => ({
      day: new Date(`${date}T12:00:00`).toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
      }),
      min: f.daily.temperature_2m_min[i],
      max: f.daily.temperature_2m_max[i],
      sky: sky(f.daily.weather_code[i]),
      rain_pct: f.daily.precipitation_probability_max[i],
      rain_mm: f.daily.precipitation_sum[i],
      wind_max: f.daily.wind_speed_10m_max[i],
      uv: f.daily.uv_index_max[i],
    })),
  };
}

// ---- Sources

function parseDdgLiteHtml(html, limit = 6) {
  const text = String(html || "");
  const links = [
    ...text.matchAll(
      /<a\b([^>]*\bclass=['"]?[^'">]*result-link[^'">]*['"]?[^>]*)>([\s\S]*?)<\/a>/gi,
    ),
  ];
  const snips = [
    ...text.matchAll(/class=['"]?result-snippet['"]?[^>]*>([\s\S]*?)<\/td>/gi),
  ].map((m) => plain(m[1]));
  const out = [];
  for (let i = 0; i < Math.min(limit, links.length); i++) {
    let url = entities(
      links[i][1].match(/\bhref=['"]([^'"]+)['"]/i)?.[1] || "",
    );
    const wrapped = url.match(/[?&]uddg=([^&]+)/);
    if (wrapped) {
      try {
        url = decodeURIComponent(wrapped[1]);
      } catch {}
    } else if (url.startsWith("//")) url = "https:" + url;
    const title = plain(links[i][2]);
    if (title && /^https?:\/\//i.test(url))
      out.push({
        title,
        url,
        ...(snips[i] ? { snippet: snips[i].slice(0, 220) } : {}),
      });
  }
  return out;
}

// Search engines that suspect a program answer with pages about something else.
function onTopic(results, query) {
  const want = terms(query);
  if (!want.length || !results.length) return results.length > 0;
  const need = Math.max(1, Math.ceil(want.length / 3));
  return results.slice(0, 6).some((r) => {
    const low = `${r.title} ${r.snippet || ""} ${r.url}`.toLowerCase();
    return want.filter((w) => low.includes(w)).length >= need;
  });
}

async function webResults(q, count, signal, web) {
  if (web) {
    const r = await web({ do: "search", query: q, count });
    if (Array.isArray(r?.web) && onTopic(r.web, q)) return r.web;
  }
  const r = await get("https://lite.duckduckgo.com/lite/", {
    signal,
    method: "POST",
    body: "q=" + encodeURIComponent(q),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  const found = r.status === 200 ? parseDdgLiteHtml(await r.text(), count) : [];
  return onTopic(found, q) ? found : [];
}

async function news(q, count, signal) {
  const r = await get(
    `https://news.google.com/rss/search?hl=en-US&gl=US&ceid=US:en&q=${encodeURIComponent(q)}`,
    { signal },
  );
  if (!r.ok) return [];
  return [...(await r.text()).matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .slice(0, count)
    .map(([, item]) => {
      const field = (tag) =>
        plain(
          item.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1],
        );
      return {
        title: field("title"),
        source: field("source"),
        date: field("pubDate").slice(5, 16),
      };
    })
    .filter((n) => n.title);
}

async function wikipedia(q, signal) {
  const j = await getJson(
    `https://en.wikipedia.org/w/api.php?action=query&format=json&generator=search&gsrlimit=2&prop=extracts|info&inprop=url&exintro=1&explaintext=1&exchars=700&gsrsearch=${encodeURIComponent(q)}`,
    { signal, headers: { "User-Agent": "ZipAssistant/1.0 (macOS)" } },
  );
  return Object.values(j?.query?.pages || {})
    .sort((a, b) => a.index - b.index)
    .filter((p) => p.extract)
    .map((p) => ({
      title: p.title,
      url: p.fullurl,
      extract: p.extract.trim(),
    }));
}

async function youtube(q, signal) {
  const r = await get(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
    { signal, timeout: 5200 },
  );
  if (!r.ok) return null;
  const page = await r.text();
  const at = page.indexOf("var ytInitialData = ");
  const end = page.indexOf(";</script>", at);
  if (at < 0 || end < 0) return null;
  const data = JSON.parse(page.slice(at + 20, end));
  const items =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
      ?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents || [];
  const channels = [];
  const videos = [];
  for (const it of items) {
    const c = it.channelRenderer;
    const v = it.videoRenderer;
    if (c && channels.length < 2) {
      const handle = c.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl;
      channels.push({
        name: c.title?.simpleText || "",
        channel_id: c.channelId || "",
        url: `https://www.youtube.com${handle || `/channel/${c.channelId}`}`,
      });
    } else if (v?.videoId && videos.length < 5) {
      videos.push({
        title: v.title?.runs?.[0]?.text || "",
        channel: v.ownerText?.runs?.[0]?.text || "",
        published: v.publishedTimeText?.simpleText || "",
        duration: v.lengthText?.simpleText || "",
        url: `https://www.youtube.com/watch?v=${v.videoId}`,
      });
    }
  }
  // A matching channel's own feed lists its uploads in order, newest first.
  let uploads = [];
  if (channels[0]?.channel_id) {
    const feed = await get(
      `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channels[0].channel_id)}`,
      { signal, timeout: 3000 },
    ).catch(() => null);
    if (feed?.ok)
      uploads = [...(await feed.text()).matchAll(/<entry>([\s\S]*?)<\/entry>/g)]
        .slice(0, 5)
        .map(([, e]) => ({
          title: plain(e.match(/<title>([\s\S]*?)<\/title>/)?.[1]),
          url: `https://www.youtube.com/watch?v=${e.match(/<yt:videoId>([^<]+)/)?.[1]}`,
          published: e.match(/<published>([^<]+)/)?.[1]?.slice(0, 16) || "",
          description: plain(
            e.match(/<media:description>([\s\S]*?)<\/media:description>/)?.[1],
          ).slice(0, 500),
        }));
  }
  return {
    ...(channels.length ? { channels } : {}),
    ...(uploads.length ? { latest_channel_uploads: uploads } : {}),
    ...(videos.length ? { videos } : {}),
  };
}

// Pages worth reading right away. Video and social sites have no article text.
const NO_ARTICLE =
  /^https?:\/\/(?:[\w-]+\.)*(?:youtube|youtu|twitter|x|facebook|instagram|tiktok|linkedin|pinterest)\.\w+\//i;

async function runWebSearch(
  {
    query = "",
    url = "",
    urls = null,
    type = "auto",
    max_results = 6,
    fast = false,
    read = true,
  } = {},
  signal,
  web = null,
) {
  const ask = web
    ? (payload) =>
        web(payload).catch((err) => {
          if (signal?.aborted) throw err;
          return null;
        })
    : null;
  const addresses = (Array.isArray(urls) ? urls : [])
    .concat(url || [])
    .map((u) => String(u || "").trim())
    .filter(Boolean)
    .slice(0, 4);
  if (addresses.length) {
    const limit = addresses.length > 2 ? 3200 : 5200;
    return {
      pages: await Promise.all(
        addresses.map((u) => readPage(u, { query, limit, signal, web: ask })),
      ),
    };
  }
  const q = String(query || "").trim();
  if (!q) throw Error("web_search needs a query or urls.");
  const count = Math.max(1, Math.min(10, Number(max_results) || 6));
  const quietly = (promise, empty) =>
    promise.catch((err) => {
      if (signal?.aborted) throw err;
      return empty;
    });

  if (!fast && (type === "weather" || (type === "auto" && WEATHER.test(q)))) {
    const w = await quietly(weather(q, signal), null);
    if (w) return { query: q, weather: w };
  }
  const webFound = quietly(webResults(q, fast ? 8 : count, signal, ask), []);
  if (fast) return { query: q, web: await webFound };

  const extras = {
    youtube:
      type === "youtube" || /\b(?:youtube|youtuber|yt channel)\b/i.test(q)
        ? quietly(youtube(q, signal), null)
        : null,
    news: quietly(news(q, 5, signal), []),
    wikipedia: quietly(wikipedia(q, signal), []),
  };
  if (type === "youtube") {
    const found = await extras.youtube;
    if (found && Object.keys(found).length) return { query: q, youtube: found };
  }
  const results = await webFound;
  // Snippets rarely hold the answer. Read the best pages now, while the model
  // would otherwise spend a whole turn asking for them.
  const reading =
    read === false
      ? []
      : results
          .filter((r) => !NO_ARTICLE.test(r.url) && !isPdf(r.url))
          .slice(0, 3)
          .map((r) =>
            readPage(r.url, {
              query: q,
              limit: 1100,
              signal,
              web: null,
              timeout: 1500,
            })
              .then((page) => {
                if (page.text?.length > 160) r.excerpt = page.text;
              })
              .catch(() => {}),
          );
  const enough = async () => {
    const start = Date.now();
    let settled = 0;
    for (const p of reading) p.then(() => settled++);
    while (Date.now() - start < 1200 && settled < Math.min(2, reading.length))
      await pause(20);
  };
  const waitFor = (promise, ms) =>
    promise ? Promise.race([promise, pause(ms, undefined)]) : null;
  const [, yt, newsFound, wiki] = await Promise.all([
    enough(),
    waitFor(extras.youtube, 1500),
    waitFor(extras.news, 700),
    waitFor(extras.wikipedia, 700),
  ]);
  return {
    query: q,
    ...(results.length ? { web: results.map((r) => ({ ...r })) } : {}),
    ...(yt && Object.keys(yt).length ? { youtube: yt } : {}),
    ...(wiki?.length ? { wikipedia: wiki } : {}),
    ...(newsFound?.length ? { news: newsFound } : {}),
    ...(results.length
      ? {}
      : {
          note: "The web index gave nothing useful. Don't repeat this query: open the likely site in the browser, or search there.",
        }),
  };
}

// Which result to open. A site named in the search wins over rank.
function pickResult(results, { query = "", domain = "", index } = {}) {
  const list = results.filter((r) => /^https?:/i.test(r?.url || ""));
  if (!list.length) return null;
  const host = (r) => {
    try {
      return new URL(r.url).hostname.toLowerCase();
    } catch {
      return "";
    }
  };
  // Google's own links hide the address. The one it shows is good enough to choose by.
  const where = (r) => `${host(r)} ${String(r.shown || "").toLowerCase()}`;
  if (Number(index) > 0) return list[Math.min(list.length - 1, Number(index))];
  const wantsPdf = /\bpdf\b/i.test(query);
  const pages = wantsPdf ? list : list.filter((r) => !isPdf(r.url));
  const pool = pages.length ? pages : list;
  const site = String(domain || "")
    .toLowerCase()
    .replace(/^https?:\/\/(?:www\.)?|\/.*$/g, "");
  if (site) {
    const hit = pool.find((r) => where(r).includes(site));
    if (hit) return hit;
  }
  const words = new Set(terms(query));
  return (
    pool.find((r) =>
      host(r)
        .split(".")
        .slice(0, -1)
        .some((label) => label.length > 3 && words.has(label)),
    ) || pool[0]
  );
}
// arXiv's abstract page scrolls, links and reads better than its PDF viewer.
const readablePage = (url, query = "") => {
  const paper = /^https?:\/\/arxiv\.org\/pdf\/(\d{4}\.\d{4,5}(?:v\d+)?)/i.exec(
    url,
  );
  return paper && !/\bpdf\b/i.test(query)
    ? `https://arxiv.org/abs/${paper[1]}`
    : url;
};

// ---- PDFs on this Mac

async function readLocalPdf(
  fileUrlOrPath,
  hint = "",
  maxChars = 7500,
  web = null,
) {
  let file = String(fileUrlOrPath || "").trim();
  if (/^file:\/\//i.test(file)) {
    try {
      file = decodeURIComponent(new URL(file).pathname);
    } catch {
      return null;
    }
  }
  if (!/\.pdf$/i.test(file) || !fs.existsSync(file)) return null;
  if (web) {
    const pdf = await web({
      do: "pdf",
      url: file,
      hint,
      limit: maxChars,
    }).catch(() => null);
    if (pdf?.text)
      return {
        path: file,
        pages: pdf.pages,
        matched_pages: pdf.matched_pages || 0,
        text: pdf.text,
      };
  }
  const script = `
import json, sys
path, hint = sys.argv[1], sys.argv[2].strip().lower()
try:
    import pypdf
    pages = [p.extract_text() or "" for p in pypdf.PdfReader(path).pages]
except Exception:
    import pymupdf
    pages = [p.get_text("text") or "" for p in pymupdf.open(path)]
chunks = ["--- Page %d ---\\n%s" % (i + 1, t.strip()) for i, t in enumerate(pages)]
hit = [c for c in chunks if hint and hint in c.lower()]
print(json.dumps({"pages": len(pages), "matched": len(hit), "text": "\\n\\n".join(hit + [c for c in chunks if c not in hit])}))`;
  try {
    const { stdout } = await execFileAsync(
      "python3",
      ["-c", script, file, String(hint || "")],
      { timeout: 3000, maxBuffer: 16 * 1024 * 1024 },
    );
    const out = JSON.parse(stdout);
    return {
      path: file,
      pages: out.pages,
      matched_pages: out.matched,
      text: out.text.slice(0, maxChars),
    };
  } catch {
    return null;
  }
}

module.exports = {
  runWebSearch,
  readPage,
  readLocalPdf,
  parseDdgLiteHtml,
  htmlToText,
  passages,
  onTopic,
  pickResult,
  readablePage,
  weatherPlace,
  homeCity,
};
