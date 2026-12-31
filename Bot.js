"use strict";

// ── Alias react-native-cheerio → cheerio-without-node-native ──
const Module = require("module");
const _origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === "react-native-cheerio") request = "cheerio-without-node-native";
  return _origResolve.call(this, request, parent, isMain, options);
};

const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

// ── CONFIG ─────────────────────────────────────
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const TMDB_API_KEY =
  process.env.TMDB_API_KEY || "1865f43a0549ca50d341dd9ab8b29f49";

const CB_DIR =
  process.env.CB_PROVIDERS_DIR || path.join(__dirname, "cb-providers");
const MANIFEST_PATH = path.join(CB_DIR, "manifest.json");

// Auto-clone cb-providers if missing (Railway fresh deploy)
if (!fs.existsSync(MANIFEST_PATH)) {
  console.log("cb-providers missing — cloning...");
  try {
    execSync(
      "git clone --depth 1 https://github.com/SA7ANI/cb-providers.git cb-providers",
      { cwd: __dirname, stdio: "inherit", timeout: 120000 }
    );
  } catch (e) {
    console.error("Clone failed:", e.message);
  }
}

if (!fs.existsSync(MANIFEST_PATH)) {
  console.error("manifest.json not found. Cannot start.");
  process.exit(1);
}

if (!BOT_TOKEN) {
  console.error("BOT_TOKEN env variable missing.");
  process.exit(1);
}

// ── LOAD MANIFEST + PROVIDERS ──────────────────
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
} catch (e) {
  console.error("manifest.json invalid:", e.message);
  process.exit(1);
}

let list = [];
if (Array.isArray(manifest)) list = manifest;
else if (Array.isArray(manifest.providers)) list = manifest.providers;
else if (manifest.providers && typeof manifest.providers === "object") {
  list = Object.entries(manifest.providers).map(([id, v]) => ({
    id,
    ...(typeof v === "object" ? v : { filename: v }),
  }));
}

const providers = [];

for (const meta of list) {
  if (meta.enabled === false) continue;

  const rel = meta.filename || meta.file || meta.path || meta.module;
  if (!rel) continue;

  const file = path.isAbsolute(rel) ? rel : path.join(CB_DIR, rel);
  if (!fs.existsSync(file)) {
    console.warn(`[skip] missing ${rel}`);
    continue;
  }

  try {
    const mod = require(file);
    const getStreams =
      (typeof mod === "function" && mod) ||
      mod.getStreams ||
      (mod.default && mod.default.getStreams);

    if (typeof getStreams !== "function") {
      console.warn(`[skip] ${meta.id || rel}: no getStreams()`);
      continue;
    }

    providers.push({
      meta: {
        id: meta.id || path.basename(rel, ".js"),
        name: meta.name || meta.id || path.basename(rel, ".js"),
        supportedTypes: meta.supportedTypes || meta.types || null,
      },
      getStreams,
    });
  } catch (e) {
    console.warn(`[skip] ${meta.id || rel}: ${e.message}`);
  }
}

console.log(`Loaded ${providers.length} provider(s)`);

if (!providers.length) {
  console.error("No providers loaded. Check cb-providers files.");
  process.exit(1);
}

// ── TELEGRAM ───────────────────────────────────
const bot = new TelegramBot(BOT_TOKEN, { polling: true });

const sessions = new Map(); // sid -> tmdb results[]
const userState = new Map(); // chatId -> { tmdbId, title }

const sid = () => Math.random().toString(36).slice(2, 8);

const esc = (t) =>
  String(t || "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));

const qScore = (q) => {
  const s = String(q || "").toLowerCase();
  if (s.includes("4k") || s.includes("2160")) return 5;
  if (s.includes("1080")) return 4;
  if (s.includes("720")) return 3;
  if (s.includes("480")) return 2;
  if (s.includes("360")) return 1;
  return 0;
};

// ── TMDB SEARCH ────────────────────────────────
async function tmdbSearch(query) {
  const [movies, tv] = await Promise.all([
    axios.get("https://api.themoviedb.org/3/search/movie", {
      params: { api_key: TMDB_API_KEY, query, include_adult: false },
      timeout: 15000,
    }),
    axios.get("https://api.themoviedb.org/3/search/tv", {
      params: { api_key: TMDB_API_KEY, query },
      timeout: 15000,
    }),
  ]);

  const out = [];

  for (const m of (movies.data.results || []).slice(0, 5)) {
    out.push({
      mediaType: "movie",
      id: m.id,
      title: m.title,
      year: (m.release_date || "").slice(0, 4),
    });
  }

  for (const t of (tv.data.results || []).slice(0, 5)) {
    out.push({
      mediaType: "tv",
      id: t.id,
      title: t.name,
      year: (t.first_air_date || "").slice(0, 4),
    });
  }

  return out;
}

// ── PROVIDER FETCH ─────────────────────────────
function supports(meta, mediaType) {
  const types = meta.supportedTypes;
  if (!types || !types.length) return true;
  if (types.includes(mediaType)) return true;
  if (types.includes("anime") && (mediaType === "movie" || mediaType === "tv"))
    return true;
  return false;
}

async function mapLimit(items, limit, fn) {
  const results = [];
  let i = 0;

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (i < items.length) {
        const idx = i++;
        try {
          results[idx] = await fn(items[idx]);
        } catch {
          results[idx] = [];
        }
      }
    }
  );

  await Promise.all(workers);
  return results.flat();
}

async function fetchStreams(tmdbId, mediaType, season, episode) {
  const usable = providers.filter((p) => supports(p.meta, mediaType));
  console.log(
    `Fetching ${mediaType} ${tmdbId} from ${usable.length}/${providers.length} providers`
  );

  const all = await mapLimit(usable, 5, async (p) => {
    try {
      const res = await Promise.race([
        Promise.resolve(
          p.getStreams(tmdbId, mediaType, season, episode, {})
        ),
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error("timeout 30s")), 30000)
        ),
      ]);

      if (!Array.isArray(res) || !res.length) return [];

      console.log(`[${p.meta.id}] → ${res.length} stream(s)`);

      return res
        .filter((s) => s && s.url)
        .map((s) => ({
          ...s,
          provider: s.provider || p.meta.name,
          providerId: p.meta.id,
        }));
    } catch (e) {
      console.warn(`[${p.meta.id}] ${e.message}`);
      return [];
    }
  });

  return all;
}

// ── SEND STREAMS ───────────────────────────────
async function sendStreams(chatId, title, streams) {
  const seen = new Set();
  const unique = [];

  for (const s of streams) {
    if (!s || !s.url) continue;
    if (seen.has(s.url)) continue;
    seen.add(s.url);
    unique.push(s);
  }

  if (!unique.length) {
    return bot.sendMessage(chatId, "❌ No streams found.");
  }

  unique.sort((a, b) => qScore(b.quality) - qScore(a.quality));

  const top = unique.slice(0, 24);

  for (let i = 0; i < top.length; i += 8) {
    const chunk = top.slice(i, i + 8);

    const keyboard = chunk.map((s) => [
      {
        text: `${s.provider || "Stream"} • ${s.quality || "auto"}`
          .replace(/\s+/g, " ")
          .slice(0, 60),
        url: s.url,
      },
    ]);

    await bot.sendMessage(
      chatId,
      `🎬 <b>${esc(title)}</b>\nPage ${Math.floor(i / 8) + 1} — ${chunk.length} link(s)`,
      {
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: keyboard },
      }
    );
  }

  if (unique.length > top.length) {
    await bot.sendMessage(
      chatId,
      `…and ${unique.length - top.length} more stream(s).`
    );
  }
}

// ── COMMANDS ───────────────────────────────────
bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    `🎬 <b>CB Providers Bot</b>\n\n` +
      `Search a movie or show:\n` +
      `<code>/search Inception</code>\n\n` +
      `<b>Commands:</b>\n` +
      `/search &lt;title&gt;\n` +
      `/providers — list loaded providers\n` +
      `/help — usage`,
    { parse_mode: "HTML" }
  );
});

bot.onText(/\/help/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    `<b>How to use:</b>\n\n` +
      `1. Send <code>/search movie name</code>\n` +
      `2. Tap a result from the list\n` +
      `3. For TV shows, send season & episode like <code>1 2</code> (S01E02)\n` +
      `4. Tap a stream button to open/download\n\n` +
      `⚠️ Streams come from public providers and may expire or fail. Try different links.`,
    { parse_mode: "HTML" }
  );
});

bot.onText(/\/providers/, (msg) => {
  if (!providers.length) {
    return bot.sendMessage(msg.chat.id, "No providers loaded.");
  }

  const lines = providers.map(
    (p, i) =>
      `${i + 1}. <b>${esc(p.meta.name)}</b> (<code>${esc(p.meta.id)}</code>)`
  );

  bot.sendMessage(
    msg.chat.id,
    `<b>Loaded providers (${providers.length}):</b>\n\n` + lines.join("\n"),
    { parse_mode: "HTML" }
  );
});

bot.onText(/\/search(?:@\w+)?(?:\s+(.+))?/, async (msg, match) => {
  const chatId = msg.chat.id;
  const query = (match[1] || "").trim();

  if (!query) {
    return bot.sendMessage(
      chatId,
      "Usage: <code>/search Inception</code>",
      { parse_mode: "HTML" }
    );
  }

  userState.delete(chatId);

  const loading = await bot.sendMessage(
    chatId,
    `🔎 Searching “${esc(query)}”…`,
    { parse_mode: "HTML" }
  );

  try {
    const results = await tmdbSearch(query);

    if (!results.length) {
      return bot.editMessageText("❌ No results on TMDB.", {
        chat_id: chatId,
        message_id: loading.message_id,
      });
    }

    const s = sid();
    sessions.set(s, results);

    const keyboard = results.map((r, i) => [
      {
        text: `${r.mediaType === "tv" ? "📺" : "🎬"} ${r.title} ${
          r.year ? `(${r.year})` : ""
        }`.slice(0, 60),
        callback_data: `sel|${s}|${i}`,
      },
    ]);

    bot.editMessageText(`Select a result for “${query}”:`, {
      chat_id: chatId,
      message_id: loading.message_id,
      reply_markup: { inline_keyboard: keyboard },
    });
  } catch (e) {
    console.error("tmdb:", e.message);
    bot.editMessageText("❌ TMDB search failed.", {
      chat_id: chatId,
      message_id: loading.message_id,
    });
  }
});

// ── CALLBACKS ──────────────────────────────────
bot.on("callback_query", async (query) => {
  try {
    const data = query.data || "";
    if (!data.startsWith("sel|")) return;

    const [, s, idxStr] = data.split("|");
    const results = sessions.get(s);
    const item = results && results[parseInt(idxStr, 10)];

    if (!item) {
      return bot.answerCallbackQuery(query.id, {
        text: "Expired. Search again.",
        show_alert: true,
      });
    }

    const chatId = query.message.chat.id;

    if (item.mediaType === "movie") {
      await bot.answerCallbackQuery(query.id, {
        text: "Fetching streams…",
      });

      const status = await bot.sendMessage(
        chatId,
        `🔎 Fetching streams for <b>${esc(item.title)}</b>…`,
        { parse_mode: "HTML" }
      );

      const streams = await fetchStreams(item.id, "movie", null, null);

      await bot.deleteMessage(chatId, status.message_id).catch(() => {});

      return sendStreams(chatId, item.title, streams);
    }

    // TV
    await bot.answerCallbackQuery(query.id, {
      text: "Send season and episode",
    });

    userState.set(chatId, {
      tmdbId: item.id,
      title: item.title,
    });

    bot.sendMessage(
      chatId,
      `📺 <b>${esc(item.title)}</b>\n\n` +
        `Send season and episode like:\n` +
        `<code>1 2</code> → S01E02\n` +
        `or <code>S01E02</code>`,
      { parse_mode: "HTML" }
    );
  } catch (e) {
    console.error("callback:", e.message);
    bot.answerCallbackQuery(query.id, { text: "Error" }).catch(() => {});
  }
});

// ── SEASON / EPISODE TEXT ──────────────────────
bot.on("message", async (msg) => {
  if (!msg.text || msg.text.startsWith("/")) return;

  const chatId = msg.chat.id;
  const state = userState.get(chatId);
  if (!state) return;

  const raw = msg.text.trim();
  let season, episode;

  let m = raw.match(/^[sS](\d{1,2})\s*[eE](\d{1,3})$/);
  if (m) {
    season = parseInt(m[1], 10);
    episode = parseInt(m[2], 10);
  } else {
    m = raw.match(/^(\d{1,2})[\s,xX-]+(\d{1,3})$/);
    if (m) {
      season = parseInt(m[1], 10);
      episode = parseInt(m[2], 10);
    }
  }

  if (!season || !episode) {
    return bot.sendMessage(
      chatId,
      "❌ Format not recognized. Send <code>1 2</code> for S01E02.",
      { parse_mode: "HTML" }
    );
  }

  userState.delete(chatId);

  const status = await bot.sendMessage(
    chatId,
    `🔎 Fetching <b>${esc(state.title)}</b> S${season}E${episode}…`,
    { parse_mode: "HTML" }
  );

  try {
    const streams = await fetchStreams(
      state.tmdbId,
      "tv",
      season,
      episode
    );

    await bot.deleteMessage(chatId, status.message_id).catch(() => {});

    sendStreams(
      chatId,
      `${state.title} S${String(season).padStart(2, "0")}E${String(
        episode
      ).padStart(2, "0")}`,
      streams
    );
  } catch (e) {
    console.error("tv:", e.message);
    bot.editMessageText("❌ Fetch failed.", {
      chat_id: chatId,
      message_id: status.message_id,
    });
  }
});

process.on("unhandledRejection", (e) => {
  console.error("unhandledRejection:", e?.message || e);
});

console.log("Bot started.");
