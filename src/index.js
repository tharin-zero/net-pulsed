#!/usr/bin/env node
const path = require('path');
const { loadConfig, formatHelp } = require('./config');
const { Logger } = require('./logger');
const { discoverAdapters, summarizeAdapter } = require('./adapters');
const { requestOnce } = require('./requester');
const { Monitor } = require('./monitor');
const { runSpeedTests, printSpeedSummary } = require('./speedtest');
const { verifyRouting, printVerifySummary } = require('./verify');

async function listAdapters(config, logger) {
  const scan = discoverAdapters();
  logger.info('Adapter scan complete', { windowsInfoAvailable: scan.windowsInfoAvailable, active: scan.adapters.length, skipped: scan.skipped.length });
  console.log('');
  console.log('Active physical IPv4 adapters (will be used):');
  if (scan.adapters.length === 0) console.log('  (none)');
  for (const a of scan.adapters) {
    console.log(`  - ${a.name} [${a.address}]${a.description ? ` (${a.description})` : ''} status=${a.status} ifIndex=${a.ifIndex ?? '-'}`);
  }
  console.log('');
  console.log('Skipped adapters:');
  for (const a of scan.skipped) {
    console.log(`  - ${a.name} [${a.address}] reasons=${a.reasons.join(',')}`);
  }
  console.log('');
}

async function runOnce(config, logger) {
  const { adapters } = discoverAdapters();
  if (adapters.length === 0) {
    logger.warn('No active physical IPv4 adapters found.');
    return 1;
  }
  logger.info(`Running one keepalive ping per adapter`, { url: config.url, timeoutSeconds: config.timeoutSeconds });
  let failures = 0;
  for (const a of adapters) {
    const r = await requestOnce({
      url: config.url,
      localAddress: a.address,
      timeoutMs: config.timeoutSeconds * 1000,
      method: 'GET',
    });
    if (r.ok) {
      logger.info(`OK  ${summarizeAdapter(a)}`, { statusCode: r.statusCode, latencyMs: r.latencyMs, socketLocalAddress: r.socketLocalAddress, socketLocalPort: r.socketLocalPort, bytesRead: r.bytesRead });
    } else {
      failures++;
      logger.error(`FAIL ${summarizeAdapter(a)}`, { error: r.error, code: r.code || null, statusCode: r.statusCode || null, latencyMs: r.latencyMs ?? null, socketLocalAddress: r.socketLocalAddress || null });
    }
  }
  return failures > 0 ? 2 : 0;
}

async function main() {
  let config;
  try {
    config = loadConfig(process.argv);
  } catch (e) {
    console.error(`Config/argument error: ${e.message}`);
    console.error('');
    console.error(formatHelp());
    process.exit(1);
  }

  if (config._args.help) {
    console.log(formatHelp());
    process.exit(0);
  }

  const logger = new Logger({
    enabled: config.log.enabled,
    file: config.log.file,
    maxBytes: config.log.maxBytes,
    maxFiles: config.log.maxFiles,
    cwd: process.cwd(),
  });

  if (config._configMissing) {
    logger.warn(`Config file not found at ${config._configPath}; using defaults. Create it or pass --config.`, { configPath: config._configPath });
  } else {
    logger.info(`Loaded config`, { configPath: config._configPath });
  }

  const args = config._args;

  if (args.list) {
    await listAdapters(config, logger);
    return;
  }

  if (args.verify) {
    const report = await verifyRouting({ config, logger });
    printVerifySummary(report);
    // Exit code: 0 if confirmed separated, 2 if not separated / inconclusive
    process.exit(report.ok ? 0 : 2);
  }

  if (args.speed) {
    const results = await runSpeedTests({ config, logger });
    printSpeedSummary(results);
    const anyFail = results.some(r => !r.ok);
    process.exit(anyFail ? 2 : 0);
  }

  if (args.once) {
    const code = await runOnce(config, logger);
    process.exit(code);
  }

  // Default: monitor mode
  const monitor = new Monitor({ config, logger });
  monitor.start();

  const shutdown = (signal) => {
    logger.info(`Received ${signal}, shutting down...`);
    try { monitor.stop(`signal:${signal}`); } catch {}
    // give logs a moment
    setTimeout(() => process.exit(0), 100);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  // Windows: also handle 'SIGHUP' not typical; SIGBREAK on some cases
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));

  // Keep process alive
  if (process.stdin.isTTY) {
    // raw mode key handler keeps it alive
  } else {
    // When running hidden/no TTY, keep alive explicitly
    setInterval(() => {}, 1 << 30);
  }
}

main().catch((e) => {
  console.error(`Fatal: ${e && e.stack ? e.stack : e}`);
  process.exit(1);
});
