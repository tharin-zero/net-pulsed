const fs = require('fs');
const path = require('path');
const { discoverAdapters, diffAdapters, summarizeAdapter } = require('./adapters');
const { ConnectionRunner } = require('./runner');

function clearScreen() {
  if (process.stdout.isTTY) {
    process.stdout.write('\x1Bc');
  }
}

function pad(str, len) {
  const s = String(str ?? '');
  if (s.length >= len) return s.slice(0, len - 1) + '…';
  return s + ' '.repeat(len - s.length);
}

function fmtTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleTimeString();
}

function fmtLatency(ms) {
  if (ms == null) return '-';
  return `${ms} ms`;
}

function fmtStatus(s) {
  if (!s) return '-';
  return s.toUpperCase();
}

class Monitor {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.runners = new Map(); // key name|ip -> runner
    this._scanTimer = null;
    this._renderTimer = null;
    this._clockTimer = null;
    this._lastClock = Date.now();
    this._stopped = true;
  }

  listAdapters() {
    return discoverAdapters();
  }

  getActiveRunners() {
    return Array.from(this.runners.values());
  }

  start() {
    if (!this._stopped) return;
    this._stopped = false;
    this.logger.info('netpulsed starting', {
      url: this.config.url,
      intervalSeconds: this.config.intervalSeconds,
      timeoutSeconds: this.config.timeoutSeconds,
      minRetrySeconds: this.config.minRetrySeconds,
      maxRetrySeconds: this.config.maxRetrySeconds,
      platform: process.platform,
    });
    this._scanAndReconcile('startup');
    // Periodic rescan for reconnects/IP changes
    this._scanTimer = setInterval(() => this._scanAndReconcile('periodic-scan'), 10000);
    // Sleep/wake detection: if clock jumps forward by >30s, rescan and ping immediately
    this._clockTimer = setInterval(() => {
      const now = Date.now();
      const delta = now - this._lastClock;
      this._lastClock = now;
      if (delta > 30000) {
        this.logger.warn('Detected possible sleep/wake or clock jump; rescanning adapters and pinging immediately', { deltaMs: delta });
        this._scanAndReconcile('clock-jump');
        for (const r of this.runners.values()) r.triggerNow('clock-jump');
      }
    }, 5000);

    // Render status table periodically in TTY
    if (process.stdout.isTTY) {
      this._renderTimer = setInterval(() => this.render(), 1000);
      // Render once soon
      setTimeout(() => this.render(), 200);
    }

    this._installKeyHandlers();
  }

  stop(reason = 'shutdown') {
    if (this._stopped) return;
    this._stopped = true;
    if (this._scanTimer) clearInterval(this._scanTimer);
    if (this._renderTimer) clearInterval(this._renderTimer);
    if (this._clockTimer) clearInterval(this._clockTimer);
    this._scanTimer = this._renderTimer = this._clockTimer = null;
    for (const r of this.runners.values()) r.stop(reason);
    this.runners.clear();
    this.logger.info('netpulsed stopped', { reason });
  }

  _scanAndReconcile(reason) {
    const scan = discoverAdapters();
    const next = scan.adapters;
    const prev = Array.from(this.runners.values()).map(r => r.adapter);
    const diff = diffAdapters(prev, next);

    // Handle removed adapters
    for (const a of diff.removed) {
      const key = `${a.name}|${a.address}`;
      const r = this.runners.get(key);
      if (r) {
        this.logger.warn(`Adapter removed/disconnected: ${summarizeAdapter(a)}`, { reason });
        r.stop('adapter-removed');
        this.runners.delete(key);
      }
    }

    // Handle added adapters
    for (const a of diff.added) {
      const key = `${a.name}|${a.address}`;
      if (this.runners.has(key)) continue;
      this.logger.info(`Adapter detected: ${summarizeAdapter(a)}`, { reason });
      const runner = new ConnectionRunner({ adapter: a, config: this.config, logger: this.logger });
      this.runners.set(key, runner);
      runner.start('adapter-detected');
      // Immediate ping on detection is handled by start()
    }

    // Also detect same-name IP changes are represented as remove+add which is fine.
    // If no adapters at all, log once in a while
    if (next.length === 0) {
      this.logger.warn('No active physical IPv4 adapters detected. Will keep scanning.', { reason, windowsInfoAvailable: scan.windowsInfoAvailable });
    }

    return { scan, diff };
  }

  render() {
    if (!process.stdout.isTTY || this._stopped) return;
    const runners = this.getActiveRunners().sort((a,b) => a.adapter.name.localeCompare(b.adapter.name) || a.adapter.address.localeCompare(b.adapter.address));
    clearScreen();
    const now = new Date().toLocaleString();
    console.log(`netpulsed  |  ${now}`);
    console.log(`Target: ${this.config.url}`);
    console.log(`Interval: ${this.config.intervalSeconds}s  Timeout: ${this.config.timeoutSeconds}s  Min retry: ${this.config.minRetrySeconds}s`);
    console.log('Keys: [q] quit  [s] speed test (runs once, prints below)  [p] ping now  [r] rescan');
    console.log('');
    const headers = ['Adapter', 'IP', 'Status', 'Last OK', 'Latency', 'OK', 'Fail', 'Last Error'];
    const widths = [26, 16, 10, 12, 10, 6, 6, 40];
    console.log(headers.map((h,i)=>pad(h,widths[i])).join('  '));
    console.log(widths.map(w=>'-'.repeat(w)).join('  '));
    if (runners.length === 0) {
      console.log('(no active physical IPv4 adapters detected)');
    } else {
      for (const r of runners) {
        const s = r.getSnapshot();
        const row = [
          s.name,
          s.address,
          fmtStatus(s.status),
          fmtTime(s.lastSuccessAt),
          fmtLatency(s.lastLatencyMs),
          s.successCount,
          s.failureCount,
          s.lastError || '',
        ];
        console.log(row.map((v,i)=>pad(v,widths[i])).join('  '));
      }
    }
    console.log('');
    console.log(`Log: ${this.config.log && this.config.log.enabled ? path.resolve(process.cwd(), this.config.log.file) : '(disabled)'}`);
  }

  _installKeyHandlers() {
    if (!process.stdin.isTTY) return;
    try {
      process.stdin.setRawMode(true);
    } catch {
      return;
    }
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', async (key) => {
      const k = String(key);
      if (k === '\u0003' || k.toLowerCase() === 'q') {
        this.logger.info('Quit requested by user');
        this.stop('user-quit');
        process.exit(0);
      } else if (k.toLowerCase() === 'p') {
        this.logger.info('Manual immediate ping requested for all adapters');
        for (const r of this.runners.values()) r.triggerNow('manual-key');
        this.render();
      } else if (k.toLowerCase() === 'r') {
        this.logger.info('Manual adapter rescan requested');
        this._scanAndReconcile('manual-rescan');
        this.render();
      } else if (k.toLowerCase() === 's') {
        // Run speed tests without blocking the schedulers; run in background.
        this.logger.info('Manual speed test requested (running per adapter)...');
        // lazy require to avoid circular concerns
        const { runSpeedTests, printSpeedSummary } = require('./speedtest');
        try {
          const results = await runSpeedTests({ config: this.config, logger: this.logger });
          // print summary below the table on next render tick; also print now
          console.log('');
          printSpeedSummary(results);
          console.log('Press [q] to quit, [p] to ping now, [r] to rescan, [s] to speed test again.');
        } catch (e) {
          this.logger.error('Speed test failed', { error: e && e.message ? e.message : String(e) });
        }
      }
    });
  }
}

module.exports = { Monitor };
