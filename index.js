const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { Pool } = require("pg");
const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, "proposals.json");

const dbUrl = (process.env.DATABASE_URL || "").trim();
const pool = dbUrl
  ? new Pool({
      connectionString: dbUrl.includes("sslmode=")
        ? dbUrl
        : `${dbUrl}${dbUrl.includes("?") ? "&" : "?"}sslmode=require`
    })
  : null;

app.set("trust proxy", 1);
app.use(express.json({ limit: "6mb" }));
app.use((req, res, next) => {
  if (req.path.startsWith("/api/") && req.path !== "/api/tts") {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});
app.use(express.static(path.join(__dirname, "public")));

function loadDb() {
  try {
    if (!fs.existsSync(DB_FILE)) return {};
    return JSON.parse(fs.readFileSync(DB_FILE, "utf8") || "{}");
  } catch { return {}; }
}

function saveDb(db) {
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

async function initStorage() {
  if (!pool) return;
  await pool.query("CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, data JSONB NOT NULL)");
}

async function getProposal(id) {
  if (!pool) return loadDb()[id] || null;
  const r = await pool.query("SELECT data FROM proposals WHERE id = $1", [id]);
  return r.rows[0]?.data || null;
}

async function insertProposal(id, data) {
  if (!pool) { const db = loadDb(); db[id] = data; saveDb(db); return; }
  await pool.query(
    "INSERT INTO proposals (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data",
    [id, JSON.stringify(data)]
  );
}

async function withProposalLock(id, fn) {
  if (!pool) {
    const db = loadDb();
    return fn(db[id] || null, async (u) => { db[id] = u; saveDb(db); });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query("SELECT data FROM proposals WHERE id = $1 FOR UPDATE", [id]);
    const out = await fn(r.rows[0]?.data || null, async (u) => {
      await client.query(
        "INSERT INTO proposals (id, data) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data",
        [id, JSON.stringify(u)]
      );
    });
    await client.query("COMMIT");
    return out;
  } catch (e) { await client.query("ROLLBACK"); throw e; }
  finally { client.release(); }
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const generateOtp = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
const hashOtp = (otp, salt) => crypto.scryptSync(otp, salt, 64).toString("hex");
const safeEq = (a, b, enc = "utf8") => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, enc), bb = Buffer.from(b, enc);
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};

function cleanImg(raw, maxLen = 280000) {
  return typeof raw === "string" && raw.startsWith("data:image/") && raw.length <= maxLen ? raw : "";
}

function cleanQuestions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 10).map((q, i) => {
    const opt1 = String(q?.opt1 ?? "Yes").trim().slice(0, 60) || "Yes";
    const opt2 = q?.opt2 === undefined ? "No" : String(q.opt2).trim().slice(0, 60);
    return {
      id: `q_${i + 1}`,
      text: String(q?.text || "").trim().slice(0, 200),
      opt1,
      opt2,
      playfulNo: Boolean(q?.playfulNo && opt2),
      voiceAudio: typeof q?.voiceAudio === "string" && q.voiceAudio.startsWith("data:audio/") && q.voiceAudio.length <= 350000 ? q.voiceAudio : ""
    };
  }).filter((q) => q.text.length > 0);
}

const ALLOWED_THEMES = new Set(["sunset", "proposal", "night"]);
const ALLOWED_VOICES = new Set(["auto", "andrew", "madhur", "prabhat"]);

/* NATURAL HUMAN-LIKE MALE NEURAL VOICE ENDPOINT */
const ttsCache = new Map();
function escapeXml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function pickMaleVoice(text, style) {
  if (style === "andrew") return "en-US-AndrewMultilingualNeural";
  if (style === "madhur") return "hi-IN-MadhurNeural";
  if (style === "prabhat") return "en-IN-PrabhatNeural";
  const hasHindiOrHinglish = /[\u0900-\u097F]/.test(text) || /\b(kya|tum|tumhe|meri|mera|mere|main|hoon|haan|nahi|pyar|dil|saath|yaad|jaan|chahiye|chalo|chalogi|baat|baatein|zindagi|muskaan|sach|karo|batao|ek|baar|aur|soch|lo|mujhe)\b/i.test(text);
  return hasHindiOrHinglish ? "hi-IN-MadhurNeural" : "en-IN-PrabhatNeural";
}

app.get("/api/tts", wrap(async (req, res) => {
  const text = String(req.query?.text || "").replace(/[\u0000-\u001F]/g, " ").trim().slice(0, 260);
  const style = ALLOWED_VOICES.has(req.query?.voice) ? req.query.voice : "auto";
  if (!text) return res.status(400).end();

  const voiceName = pickMaleVoice(text, style);
  const cacheKey = `${voiceName}:${text}`;
  const cached = ttsCache.get(cacheKey);
  if (cached) {
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.send(cached);
  }

  const tts = new MsEdgeTTS({ connectionTimeoutMs: 8000, synthesisTimeoutMs: 15000 });
  const fmt = OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3 || "audio-24khz-48kbitrate-mono-mp3";
  await tts.setMetadata(voiceName, fmt);
  const { audioStream } = await tts.toStream(escapeXml(text));
  const chunks = [];
  await new Promise((resolve, reject) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    audioStream.on("data", (c) => chunks.push(c));
    audioStream.on("end", done);
    audioStream.on("close", done);
    audioStream.on("error", (err) => { if (!settled) { settled = true; reject(err); } });
  });

  const buf = Buffer.concat(chunks);
  if (ttsCache.size >= 120) ttsCache.delete(ttsCache.keys().next().value);
  ttsCache.set(cacheKey, buf);

  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(buf);
}));

app.get("/health", (req, res) => res.json({ ok: true }));

app.post("/api/proposals", wrap(async (req, res) => {
  const senderName = String(req.body?.senderName || "").trim().slice(0, 50);
  const crushName = String(req.body?.crushName || "").trim().slice(0, 50);
  const finalNote = String(req.body?.finalNote || "").trim().slice(0, 1000);
  const theme = ALLOWED_THEMES.has(req.body?.theme) ? req.body.theme : "sunset";
  const voiceStyle = ALLOWED_VOICES.has(req.body?.voiceStyle) ? req.body.voiceStyle : "auto";
  const boyPhoto = cleanImg(req.body?.boyPhoto);
  const girlPhoto = cleanImg(req.body?.girlPhoto);
  const bgPhoto = cleanImg(req.body?.bgPhoto, 380000);
  const memoryPhoto = cleanImg(req.body?.memoryPhoto, 380000);
  const questions = cleanQuestions(req.body?.questions);
  if (!questions.length) return res.status(400).json({ error: "Add at least 1 question." });

  const id = crypto.randomBytes(8).toString("hex");
  const senderToken = crypto.randomBytes(16).toString("hex");
  const otp = generateOtp();
  const salt = crypto.randomBytes(16).toString("hex");

  await insertProposal(id, {
    id, senderToken, senderName, crushName, theme, voiceStyle,
    boyPhoto, girlPhoto, bgPhoto, memoryPhoto,
    questions, finalNote,
    otpHash: hashOtp(otp, salt), otpSalt: salt, otpPlain: otp,
    locked: false, burned: false, attempts: 0, maxAttempts: 5,
    openCount: 0, answerToken: "", answerTokenExpires: 0,
    answers: [], createdAt: Date.now()
  });

  const baseUrl = `${req.protocol}://${req.get("host")}`;
  res.status(201).json({
    id, senderToken, otp,
    receiverUrl: `${baseUrl}/?id=${id}`,
    dashboardUrl: `${baseUrl}/?manage=${id}&token=${senderToken}`
  });
}));

app.get("/api/proposals/:id/dashboard", wrap(async (req, res) => {
  const token = String(req.header("x-sender-token") || "");
  const row = await getProposal(req.params.id);
  if (!row || !safeEq(row.senderToken, token)) return res.status(401).json({ error: "Unauthorized." });
  if (row.burned) return res.json({ status: "BURNED" });

  const baseUrl = `${req.protocol}://${req.get("host")}`;
  res.json({
    status: row.locked ? "LOCKED" : "ACTIVE",
    id: row.id, senderName: row.senderName, crushName: row.crushName,
    locked: row.locked, otp: row.locked ? null : row.otpPlain,
    attempts: row.attempts, maxAttempts: row.maxAttempts, openCount: row.openCount,
    answers: row.answers,
    receiverUrl: `${baseUrl}/?id=${row.id}`,
    dashboardUrl: `${baseUrl}/?manage=${row.id}&token=${row.senderToken}`
  });
}));

app.post("/api/proposals/:id/new-code", wrap(async (req, res) => {
  const token = String(req.header("x-sender-token") || "");
  const r = await withProposalLock(req.params.id, async (row, save) => {
    if (!row || !safeEq(row.senderToken, token)) return { code: 401, body: { error: "Unauthorized." } };
    if (row.burned) return { code: 410, body: { error: "Deleted." } };
    const otp = generateOtp(), salt = crypto.randomBytes(16).toString("hex");
    row.otpPlain = otp; row.otpSalt = salt; row.otpHash = hashOtp(otp, salt);
    row.locked = false; row.attempts = 0; row.answerToken = ""; row.answerTokenExpires = 0;
    await save(row);
    return { code: 200, body: { status: "ACTIVE", otp, locked: false, attempts: 0, maxAttempts: row.maxAttempts } };
  });
  res.status(r.code).json(r.body);
}));

app.delete("/api/proposals/:id", wrap(async (req, res) => {
  const token = String(req.header("x-sender-token") || "");
  const r = await withProposalLock(req.params.id, async (row, save) => {
    if (!row || !safeEq(row.senderToken, token)) return { code: 401, body: { error: "Unauthorized." } };
    row.burned = true; row.locked = true; row.otpPlain = ""; row.otpHash = "";
    row.questions = []; row.finalNote = ""; row.answers = []; row.answerToken = "";
    row.boyPhoto = ""; row.girlPhoto = ""; row.bgPhoto = ""; row.memoryPhoto = "";
    await save(row);
    return { code: 200, body: { burned: true } };
  });
  res.status(r.code).json(r.body);
}));

app.get("/api/proposals/:id/status", wrap(async (req, res) => {
  const row = await getProposal(req.params.id);
  if (!row || row.burned) return res.status(404).json({ error: "Proposal not found." });
  res.json({
    id: row.id, senderName: row.senderName, crushName: row.crushName,
    locked: row.locked, attemptsLeft: Math.max(0, row.maxAttempts - row.attempts),
    openCount: row.openCount
  });
}));

app.post("/api/proposals/:id/unlock", wrap(async (req, res) => {
  const otp = String(req.body?.otp || "").trim();
  if (!/^\d{6}$/.test(otp)) return res.status(400).json({ error: "Enter a 6-digit code." });

  const r = await withProposalLock(req.params.id, async (row, save) => {
    if (!row || row.burned) return { code: 404, body: { error: "Proposal not found." } };
    if (row.locked || !row.otpHash) return { code: 423, body: { locked: true, error: "Card is locked. Ask him for a new code." } };

    if (!safeEq(hashOtp(otp, row.otpSalt), row.otpHash, "hex")) {
      row.attempts += 1;
      if (row.attempts >= row.maxAttempts) {
        row.locked = true; row.otpPlain = ""; row.otpHash = ""; row.otpSalt = "";
        await save(row);
        return { code: 423, body: { locked: true, attemptsLeft: 0, error: "Too many wrong codes! Ask him for a new code." } };
      }
      await save(row);
      return { code: 401, body: { attemptsLeft: row.maxAttempts - row.attempts, error: "Wrong code! Try again." } };
    }

    const answerToken = crypto.randomBytes(16).toString("hex");
    row.locked = true; row.otpPlain = ""; row.otpHash = ""; row.otpSalt = "";
    row.attempts = 0; row.openCount += 1;
    row.answerToken = answerToken;
    row.answerTokenExpires = Date.now() + 20 * 60 * 1000;
    await save(row);
    return {
      code: 200,
      body: {
        unlocked: true, answerToken,
        senderName: row.senderName, crushName: row.crushName,
        theme: row.theme || "sunset", voiceStyle: row.voiceStyle || "auto",
        boyPhoto: row.boyPhoto || "", girlPhoto: row.girlPhoto || "",
        bgPhoto: row.bgPhoto || "", memoryPhoto: row.memoryPhoto || "",
        questions: row.questions, finalNote: row.finalNote
      }
    };
  });
  res.status(r.code).json(r.body);
}));

app.post("/api/proposals/:id/answers", wrap(async (req, res) => {
  const answerToken = String(req.body?.answerToken || "");
  const r = await withProposalLock(req.params.id, async (row, save) => {
    if (!row || row.burned) return { code: 404, body: { error: "Not found." } };
    if (!row.answerToken || !safeEq(row.answerToken, answerToken) || Date.now() > row.answerTokenExpires) {
      return { code: 403, body: { error: "Session expired." } };
    }
    row.answers = Array.isArray(req.body?.answers)
      ? req.body.answers.slice(0, 15).map((a) => ({
          questionText: String(a?.questionText || "").slice(0, 200),
          answer: String(a?.answer || "Yes").trim().slice(0, 80) || "Yes",
          isPositive: a?.isPositive !== false,
          noDodges: Number(a?.noDodges || 0)
        }))
      : [];
    row.answerToken = ""; row.answerTokenExpires = 0;
    await save(row);
    return { code: 200, body: { saved: true } };
  });
  res.status(r.code).json(r.body);
}));

app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: "Server error." }); });

initStorage().then(() => {
  app.listen(PORT, "0.0.0.0", () => console.log(`HeartLock running on port ${PORT} (${pool ? "Postgres" : "Local JSON"})`));
}).catch((err) => { console.error(err); process.exit(1); });
