const EventEmitter = require('events');
const { requestOnce } = require('./requester');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function now() { return Date.now(); }

class ConnectionRunner extends EventEmitter {
  constructor({ adapter, config, logger }) {
    super();
    this.adapter = adapter; // { name, address, description, ... }
    this.config = config;
    this.logger = logger;
    this.key = `${adapter.name}|${adapter.address}`;

    this.status = 'idle'; // idle | ok | error | running | stopped
    this.lastSuccessAt = null;
    this.lastFailureAt = null;
    this.lastLatencyMs = null;
    this.lastError = null;
    this.lastStatusCode = null;
    this.successCount = 0;
    this.failureCount = 0;
    this.consecutiveFailures = 0;
    this.nextRunAt = null;
    this.stopped = true;
    this.inFlight = false;
    this._timer = null;
    this._wakeToken = 0;
    this._currentReason = null;
  }

  getSnapshot() {
    return {
      name: this.adapter.name,
      description: this.adapter.description || '',
      address: this.adapter.address,
      status: this.status,
      lastSuccessAt: this.lastSuccessAt,
      lastFailureAt: this.lastFailureAt,
      lastLatencyMs: this.lastLatencyMs,
      lastError: this.lastError,
      lastStatusCode: this.lastStatusCode,
      successCount: this.successCount,
      failureCount: this.failureCount,
      consecutiveFailures: this.consecutiveFailures,
      nextRunAt: this.nextRunAt,
      inFlight: this.inFlight,
    };
  }

  start(reason = 'start') {
    if (!this.stopped) return;
    this.stopped = false;
    this.status = 'idle';
    this._log('info', `Starting keepalive for ${this._label()}`, { reason, url: this.config.url, intervalSeconds: this.config.intervalSeconds });
    this._schedule(0, reason);
  }

  stop(reason = 'stop') {
    this.stopped = true;
    this.status = 'stopped';
    this._clearTimer();
    this._log('info', `Stopped keepalive for ${this._label()}`, { reason });
  }

  triggerNow(reason = 'manual') {
    if (this.stopped) return;
    this._log('info', `Triggering immediate ping for ${this._label()}`, { reason });
    this._schedule(0, reason);
  }

  updateAdapter(adapter) {
    // keep key stable? if address changes, runner should be replaced by manager
    this.adapter = adapter;
  }

  _label() {
    const desc = this.adapter.description ? ` (${this.adapter.description})` : '';
    return `${this.adapter.name}${desc} [${this.adapter.address}]`;
  }

  _log(level, msg, meta) {
    const payload = { adapter: this.adapter.name, address: this.adapter.address, ...(meta || {}) };
    if (this.logger && typeof this.logger[level] === 'function') this.logger[level](msg, payload);
    this.emit('log', { level, msg, meta: payload });
  }

  _clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _schedule(delayMs, reason) {
    this._clearTimer();
    if (this.stopped) return;
    const ms = Math.max(0, Math.floor(delayMs));
    this.nextRunAt = new Date(now() + ms).toISOString();
    this._currentReason = reason;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._tick(reason).catch((err) => {
        // should not happen; but never crash runner
        this._log('error', `Unexpected runner error for ${this._label()}: ${err && err.message ? err.message : err}`);
        this._schedule(this._computeBackoffMs(), 'unexpected-error');
      });
    }, ms);
    // Don't keep process alive only because of timers? we WANT it alive, so default is fine.
  }

  _computeBackoffMs() {
    // Exponential backoff based on consecutive failures: minRetry * 2^(n-1), capped.
    const minMs = this.config.minRetrySeconds * 1000;
    const maxMs = Math.max(this.config.maxRetrySeconds * 1000, minMs);
    const exp = Math.min(maxMs, minMs * Math.pow(2, Math.max(0, this.consecutiveFailures - 1)));
    // Floor to 5s is already enforced in config; keep explicit safety.
    return Math.max(5000, Math.floor(exp));
  }

  async _tick(reason) {
    if (this.stopped) return;
    if (this.inFlight) {
      // No overlapping requests on the same connection.
      this._log('warn', `Skipping tick because a request is already in flight for ${this._label()}`, { reason });
      this._schedule(1000, 'inflight-wait');
      return;
    }

    this.inFlight = true;
    this.status = 'running';
    const startedAt = new Date().toISOString();
    const label = this._label();
    this._log('info', `Pinging via ${label}`, { reason, url: this.config.url });

    let result;
    try {
      result = await requestOnce({
        url: this.config.url,
        localAddress: this.adapter.address,
        timeoutMs: this.config.timeoutSeconds * 1000,
        method: 'GET',
      });
    } catch (e) {
      result = { ok: false, error: e && e.message ? e.message : String(e), latencyMs: null };
    } finally {
      this.inFlight = false;
    }

    // Guard: if stopped while in flight, don't reschedule
    if (this.stopped) return;

    if (result.ok) {
      this.status = 'ok';
      this.lastSuccessAt = new Date().toISOString();
      this.lastLatencyMs = result.latencyMs;
      this.lastStatusCode = result.statusCode || null;
      this.lastError = null;
      this.successCount += 1;
      this.consecutiveFailures = 0;
      this._log('info', `OK via ${label}`, {
        statusCode: result.statusCode,
        latencyMs: result.latencyMs,
        socketLocalAddress: result.socketLocalAddress,
        socketLocalPort: result.socketLocalPort,
        bytesRead: result.bytesRead,
      });
      this._schedule(this.config.intervalSeconds * 1000, 'interval');
    } else {
      this.status = 'error';
      this.lastFailureAt = new Date().toISOString();
      this.lastLatencyMs = result.latencyMs ?? null;
      this.lastStatusCode = result.statusCode || null;
      this.lastError = result.error || 'Unknown error';
      this.failureCount += 1;
      this.consecutiveFailures += 1;
      const backoffMs = this._computeBackoffMs();
      this._log('warn', `FAIL via ${label}`, {
        error: this.lastError,
        code: result.code || null,
        statusCode: result.statusCode || null,
        latencyMs: result.latencyMs ?? null,
        socketLocalAddress: result.socketLocalAddress || null,
        consecutiveFailures: this.consecutiveFailures,
        nextRetryMs: backoffMs,
      });
      this._schedule(backoffMs, 'backoff');
    }

    this.emit('tick', this.getSnapshot());
    return result;
  }
}

module.exports = { ConnectionRunner };
