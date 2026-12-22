const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  url: 'https://selfcare.hutch.lk/selfcare/login.html',
  intervalSeconds: 15,
  timeoutSeconds: 10,
  minRetrySeconds: 5,
  maxRetrySeconds: 60,
  log: {
    enabled: true,
    file: 'logs/netpulsed.log',
    maxBytes: 1048576,
    maxFiles: 5,
  },
};

function isHttpUrl(value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  return u.protocol === 'http:' || u.protocol === 'https:';
}

function parsePositiveNumber(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${name} must be a positive number (got ${value})`);
  }
  return n;
}

function parseArgs(argv) {
  const args = {
    config: path.resolve(process.cwd(), 'config.json'),
    url: undefined,
    interval: undefined,
    once: false,
    speed: false,
    verify: false,
    list: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--once') args.once = true;
    else if (a === '--speed') args.speed = true;
    else if (a === '--verify') args.verify = true;
    else if (a === '--list') args.list = true;
    else if (a === '--url') {
      args.url = argv[++i];
      if (!args.url) throw new Error('--url requires a value');
    } else if (a === '--interval') {
      args.interval = argv[++i];
      if (!args.interval) throw new Error('--interval requires a value (seconds)');
    } else if (a === '--config') {
      args.config = argv[++i];
      if (!args.config) throw new Error('--config requires a path');
      args.config = path.resolve(process.cwd(), args.config);
    } else if (a.startsWith('--url=')) {
      args.url = a.slice('--url='.length);
    } else if (a.startsWith('--interval=')) {
      args.interval = a.slice('--interval='.length);
    } else if (a.startsWith('--config=')) {
      args.config = path.resolve(process.cwd(), a.slice('--config='.length));
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

function loadConfigFile(configPath) {
  if (!fs.existsSync(configPath)) {
    return { ...DEFAULTS, log: { ...DEFAULTS.log }, _configPath: configPath, _configMissing: true };
  }
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
  } catch (e) {
    throw new Error(`Could not read config file ${configPath}: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`Config file is not valid JSON (${configPath}): ${e.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Config file must contain a JSON object');
  }
  const merged = {
    ...DEFAULTS,
    ...parsed,
    log: { ...DEFAULTS.log, ...(parsed.log || {}) },
    _configPath: configPath,
    _configMissing: false,
  };
  return merged;
}

function validateConfig(cfg) {
  const out = { ...cfg, log: { ...cfg.log } };

  if (typeof out.url !== 'string' || !isHttpUrl(out.url)) {
    throw new Error(`url must be an http or https URL (got ${JSON.stringify(out.url)})`);
  }

  out.intervalSeconds = parsePositiveNumber(out.intervalSeconds, 'intervalSeconds');
  if (out.intervalSeconds < 5) {
    throw new Error(`intervalSeconds must be >= 5 seconds (got ${out.intervalSeconds})`);
  }

  out.timeoutSeconds = parsePositiveNumber(out.timeoutSeconds, 'timeoutSeconds');
  out.minRetrySeconds = parsePositiveNumber(out.minRetrySeconds, 'minRetrySeconds');
  out.maxRetrySeconds = parsePositiveNumber(out.maxRetrySeconds, 'maxRetrySeconds');

  if (out.minRetrySeconds < 5) {
    // honor the "never more than one request per 5 seconds per connection" rule
    out.minRetrySeconds = 5;
  }
  if (out.maxRetrySeconds < out.minRetrySeconds) {
    out.maxRetrySeconds = out.minRetrySeconds;
  }
  if (out.timeoutSeconds >= out.intervalSeconds) {
    // keep timeout below interval to avoid confusing overlap pressure; not fatal but warn-worthy.
    // We allow it but cap at interval-1s minimum 1.
    out.timeoutSeconds = Math.max(1, Math.min(out.timeoutSeconds, out.intervalSeconds - 1));
  }

  out.log.enabled = Boolean(out.log.enabled);
  out.log.maxBytes = parsePositiveNumber(out.log.maxBytes ?? DEFAULTS.log.maxBytes, 'log.maxBytes');
  out.log.maxFiles = Math.max(1, Math.floor(parsePositiveNumber(out.log.maxFiles ?? DEFAULTS.log.maxFiles, 'log.maxFiles')));
  if (typeof out.log.file !== 'string' || !out.log.file.trim()) {
    throw new Error('log.file must be a non-empty path string');
  }

  // Normalize URL (keeps it canonical)
  out.url = new URL(out.url).toString();
  return out;
}

function loadConfig(argv = process.argv) {
  const args = parseArgs(argv);
  const fileCfg = loadConfigFile(args.config);
  if (args.url !== undefined) fileCfg.url = args.url;
  if (args.interval !== undefined) fileCfg.intervalSeconds = args.interval;
  const cfg = validateConfig(fileCfg);
  cfg._args = args;
  return cfg;
}

function formatHelp() {
  return `netpulsed - keepalive pings per physical network connection (Windows)

Usage:
  node src/index.js [options]

Options:
  --url <http(s)-url>     Target URL to GET (default: config.json or Hutch selfcare)
  --interval <seconds>    Interval between pings per connection (>= 5, default: 15)
  --config <path>         Path to config.json (default: ./config.json)
  --once                  Ping each active connection once and exit
  --speed                 Run a manual speed test per active connection and exit
  --verify                Verify which public IP each connection uses and exit
  --list                  List detected physical IPv4 connections and exit
  -h, --help              Show this help

Examples:
  node src/index.js
  node src/index.js --url https://example.com --interval 20
  node src/index.js --once --verify
`;
}

module.exports = {
  DEFAULTS,
  parseArgs,
  loadConfig,
  loadConfigFile,
  validateConfig,
  formatHelp,
  isHttpUrl,
};
