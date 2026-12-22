const fs = require('fs');
const path = require('path');

function pad2(n) { return String(n).padStart(2, '0'); }

function formatTimestamp(d = new Date()) {
  const yyyy = d.getFullYear();
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mi = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}.${ms}`;
}

class Logger {
  constructor(options = {}) {
    this.enabled = options.enabled !== false;
    this.file = options.file ? path.resolve(options.cwd || process.cwd(), options.file) : null;
    this.maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 1024 * 1024;
    this.maxFiles = Number(options.maxFiles) > 0 ? Math.floor(Number(options.maxFiles)) : 5;
    this._ensureDir();
  }

  _ensureDir() {
    if (!this.enabled || !this.file) return;
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
  }

  _rotateIfNeeded(nextBytes) {
    if (!this.enabled || !this.file) return;
    let size = 0;
    try {
      if (fs.existsSync(this.file)) size = fs.statSync(this.file).size;
    } catch {
      return;
    }
    if (size + nextBytes <= this.maxBytes) return;

    // Rotate: file -> file.1 ... file.(maxFiles-1), drop oldest
    for (let i = this.maxFiles - 1; i >= 1; i--) {
      const src = `${this.file}.${i}`;
      const dst = `${this.file}.${i + 1}`;
      try {
        if (fs.existsSync(dst)) fs.unlinkSync(dst);
      } catch {}
      try {
        if (fs.existsSync(src)) fs.renameSync(src, dst);
      } catch {}
    }
    try {
      if (fs.existsSync(this.file)) fs.renameSync(this.file, `${this.file}.1`);
    } catch {
      // If rename fails (e.g. locked), fall back to truncation
      try { fs.truncateSync(this.file, 0); } catch {}
    }
  }

  _write(level, msg, meta) {
    const ts = formatTimestamp();
    const metaStr = meta ? ` ${safeJson(meta)}` : '';
    const line = `[${ts}] [${level}] ${msg}${metaStr}`;
    // Console
    const out = level === 'ERROR' ? console.error : console.log;
    out(line);
    // File
    if (this.enabled && this.file) {
      const bytes = Buffer.byteLength(line + '\n', 'utf8');
      try {
        this._rotateIfNeeded(bytes);
        fs.appendFileSync(this.file, line + '\n', { encoding: 'utf8' });
      } catch {
        // Never crash the app because logging failed
      }
    }
  }

  info(msg, meta) { this._write('INFO', msg, meta); }
  warn(msg, meta) { this._write('WARN', msg, meta); }
  error(msg, meta) { this._write('ERROR', msg, meta); }
  debug(msg, meta) {
    if (process.env.NETPULSED_DEBUG === '1') this._write('DEBUG', msg, meta);
  }
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return '"[unserializable]"';
  }
}

module.exports = { Logger, formatTimestamp };
