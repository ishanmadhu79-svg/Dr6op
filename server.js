const express = require("express");
const multer = require("multer");
const low = require("lowdb");
const FileSync = require("lowdb/adapters/FileSync");
const bcrypt = require("bcryptjs");
const QRCode = require("qrcode");
const cron = require("node-cron");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, "uploads");
const MAX_MB = 100;
const EXPIRY_HOURS = 24;

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const adapter = new FileSync(path.join(__dirname, "db.json"));
const db = low(adapter);
db.defaults({ files: [] }).write();

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
  },
});

const upload = multer({ storage, limits: { fileSize: MAX_MB * 1024 * 1024 } });

const CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateCode() {
  return Array.from({ length: 6 }, () => CHARS[Math.floor(Math.random() * CHARS.length)]).join("");
}

function uniqueCode() {
  for (let i = 0; i < 10; i++) {
    const code = generateCode();
    const exists = db.get("files").find({ code }).value();
    if (!exists) return code;
  }
  throw new Error("Could not generate unique code");
}

function timeRemaining(expiresMs) {
  const diff = expiresMs - Date.now();
  if (diff <= 0) return "Expired";
  const h = Math.floor(diff / 3600000);
  const m = Math.floor((diff % 3600000) / 60000);
  return `${h}h ${m}m`;
}

cron.schedule("*/30 * * * *", () => {
  const now = Date.now();
  const expired = db.get("files").filter(f => f.expires <= now).value();
  for (const file of expired) {
    const filePath = path.join(UPLOAD_DIR, file.filename);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
  db.get("files").remove(f => f.expires <= now).write();
  if (expired.length) console.log(`[Cleanup] Removed ${expired.length} expired files`);
});

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.post("/api/upload", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file provided" });
    const code = uniqueCode();
    const now = Date.now();
    const expires = now + EXPIRY_HOURS * 3600 * 1000;
    const { password } = req.body;
    const passwordHash = password ? await bcrypt.hash(password, 10) : null;
    const qrCode = await QRCode.toDataURL(`http://localhost:${PORT}/?code=${code}`);
    db.get("files").push({ code, filename: req.file.filename, original: req.file.originalname, mimetype: req.file.mimetype, size: req.file.size, password: passwordHash, downloads: 0, created: now, expires }).write();
    res.json({ code, original: req.file.originalname, size: req.file.size, expires, timeRemaining: timeRemaining(expires), passwordProtected: !!password, qrCode });
  } catch (err) {
    if (req.file) fs.unlinkSync(req.file.path);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/file/:code", (req, res) => {
  const file = db.get("files").find({ code: req.params.code.toUpperCase() }).value();
  if (!file) return res.status(404).json({ error: "Invalid code. No file found." });
  if (Date.now() > file.expires) return res.status(410).json({ error: "This file has expired." });
  res.json({ code: file.code, original: file.original, mimetype: file.mimetype, size: file.size, downloads: file.downloads, expires: file.expires, timeRemaining: timeRemaining(file.expires), passwordProtected: !!file.password });
});

app.post("/api/download/:code", async (req, res) => {
  const file = db.get("files").find({ code: req.params.code.toUpperCase() }).value();
  if (!file) return res.status(404).json({ error: "Invalid code. No file found." });
  if (Date.now() > file.expires) return res.status(410).json({ error: "This file has expired." });
  if (file.password) {
    const { password } = req.body;
    if (!password) return res.status(401).json({ error: "Password required", requiresPassword: true });
    const ok = await bcrypt.compare(password, file.password);
    if (!ok) return res.status(401).json({ error: "Incorrect password", requiresPassword: true });
  }
  db.get("files").find({ code: file.code }).assign({ downloads: file.downloads + 1 }).write();
  res.download(path.join(UPLOAD_DIR, file.filename), file.original);
});

app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

app.use((err, req, res, next) => {
  if (err.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: `File too large. Max ${MAX_MB}MB.` });
  res.status(500).json({ error: err.message || "Something went wrong" });
});

app.listen(PORT, () => console.log(`\n◈ Dr6op running at http://localhost:${PORT}\n`));
