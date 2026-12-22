const os = require('os');
const { execFileSync } = require('child_process');

const VIRTUAL_NAME_PATTERNS = [
  /virtual/i,
  /vbox/i,
  /virtualbox/i,
  /vmware/i,
  /hyper-?v/i,
  /wsl/i,
  /loopback/i,
  /tunnel/i,
  /teredo/i,
  /isatap/i,
  /6to4/i,
  /miniport/i,
  /tailscale/i,
  /zerotier/i,
  /docker/i,
  /vethernet/i,
  /vpn/i,
  /wireguard/i,
  /openvpn/i,
  /tap-windows/i,
  /tap adapter/i,
  /tun\d/i,
  /nordlynx/i,
  /radmin/i,
  /hamachi/i,
  /cloudflarew?arp/i,
  /pseudo/i,
  /bluetooth/i,
];

function runPowerShellJson(script) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const text = (out || '').trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null; // unavailable or failed
  }
}

function getWindowsAdapterInfo() {
  // Get-NetAdapter gives physical/virtual + status. Get-NetIPInterface gives connection metric & NlMtu.
  const script = `
$adapters = @(Get-NetAdapter -ErrorAction SilentlyContinue | Select-Object Name,InterfaceDescription,ifIndex,Status,Virtual,HardwareInterface,MacAddress,MediaType,LinkSpeed);
$ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object InterfaceAlias,InterfaceIndex,IPAddress,PrefixOrigin,AddressState);
@{ adapters = $adapters; ips = $ips } | ConvertTo-Json -Depth 4 -Compress
`;
  return runPowerShellJson(script);
}

function buildWindowsLookup() {
  const info = getWindowsAdapterInfo();
  if (!info || typeof info !== 'object') return null;
  // PowerShell ConvertTo-Json returns an object here; handle array defensively.
  const root = Array.isArray(info) ? (info[0] && typeof info[0] === 'object' ? info[0] : null) : info;
  if (!root) return null;
  const adapters = Array.isArray(root.adapters) ? root.adapters : (root.adapters ? [root.adapters] : []);
  const ips = Array.isArray(root.ips) ? root.ips : (root.ips ? [root.ips] : []);

  const byName = new Map();
  for (const a of adapters) {
    if (!a || !a.Name) continue;
    byName.set(String(a.Name).toLowerCase(), a);
  }
  const ipByKey = new Map(); // name|ip -> ipinfo
  for (const ip of ips) {
    if (!ip) continue;
    const key = `${String(ip.InterfaceAlias || '').toLowerCase()}|${ip.IPAddress}`;
    ipByKey.set(key, ip);
  }
  return { byName, ipByKey, ok: true };
}

function isVirtualByNameOrDesc(name, description) {
  const hay = `${name || ''} ${description || ''}`;
  return VIRTUAL_NAME_PATTERNS.some((re) => re.test(hay));
}

function isApipa(ip) {
  return typeof ip === 'string' && ip.startsWith('169.254.');
}

function isLoopback(ip) {
  return typeof ip === 'string' && (ip === '127.0.0.1' || ip.startsWith('127.'));
}

function classifyAdapter(name, addr, winLookup) {
  const reasons = [];
  if (!addr || addr.family !== 'IPv4') reasons.push('not-ipv4');
  if (addr && addr.internal) reasons.push('internal');
  if (isLoopback(addr && addr.address)) reasons.push('loopback');
  if (isApipa(addr && addr.address)) reasons.push('apipa');

  let win = null;
  let ipInfo = null;
  if (winLookup && winLookup.ok) {
    win = winLookup.byName.get(String(name).toLowerCase()) || null;
    ipInfo = winLookup.ipByKey.get(`${String(name).toLowerCase()}|${addr.address}`) || null;

    if (win) {
      if (win.Status && String(win.Status).toLowerCase() !== 'up') reasons.push(`status:${win.Status}`);
      if (win.Virtual === true) reasons.push('windows-virtual');
      if (win.HardwareInterface === false) reasons.push('not-hardware');
      const desc = String(win.InterfaceDescription || '');
      const media = String(win.MediaType || '');
      if (isVirtualByNameOrDesc(name, desc)) reasons.push('virtual-name');
      // Some VPNs show as hardware-ish; catch common VPN media types/descriptions
      if (/vpn|virtual|tunnel/i.test(media)) reasons.push('virtual-media');
    } else {
      // No windows record: fall back to name heuristics
      if (isVirtualByNameOrDesc(name, '')) reasons.push('virtual-name');
    }

    if (ipInfo && ipInfo.AddressState !== undefined && ipInfo.AddressState !== null) {
      const st = ipInfo.AddressState;
      const stStr = String(st).toLowerCase();
      // Accept Preferred (4 or "Preferred"). Skip tentative/duplicate/invalid/deprecated.
      const okState = st === 4 || stStr === 'preferred' || stStr === '4';
      if (!okState) {
        reasons.push(`addr-state:${st}`);
      }
    }
  } else {
    // No PowerShell info: heuristic only
    if (isVirtualByNameOrDesc(name, '')) reasons.push('virtual-name');
  }

  const skip = reasons.length > 0;
  return { skip, reasons, win, ipInfo };
}

function discoverAdapters() {
  const interfaces = os.networkInterfaces();
  const winLookup = buildWindowsLookup();
  const results = [];
  const skipped = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!Array.isArray(addrs)) continue;
    for (const addr of addrs) {
      if (!addr) continue;
      // only consider IPv4
      const family = addr.family === 'IPv4' || addr.family === 4 ? 'IPv4' : String(addr.family);
      if (family !== 'IPv4') continue;

      const info = { ...addr, family: 'IPv4', name };
      const verdict = classifyAdapter(name, info, winLookup);
      const record = {
        name,
        address: addr.address,
        netmask: addr.netmask,
        mac: addr.mac,
        cidr: addr.cidr || null,
        internal: Boolean(addr.internal),
        description: verdict.win ? String(verdict.win.InterfaceDescription || '') : '',
        ifIndex: verdict.win ? verdict.win.ifIndex : null,
        status: verdict.win ? String(verdict.win.Status || '') : 'Unknown',
        linkSpeed: verdict.win ? String(verdict.win.LinkSpeed || '') : '',
        windowsVirtual: verdict.win ? verdict.win.Virtual === true : null,
        hardwareInterface: verdict.win ? verdict.win.HardwareInterface !== false : null,
        reasons: verdict.reasons,
      };
      if (verdict.skip) {
        skipped.push(record);
      } else {
        results.push(record);
      }
    }
  }

  // Stable sort for display
  results.sort((a, b) => a.name.localeCompare(b.name) || a.address.localeCompare(b.address));
  skipped.sort((a, b) => a.name.localeCompare(b.name) || a.address.localeCompare(b.address));

  return {
    adapters: results,
    skipped,
    windowsInfoAvailable: Boolean(winLookup && winLookup.ok),
    scannedAt: new Date().toISOString(),
  };
}

function adapterKey(a) {
  return `${a.name}|${a.address}`;
}

function diffAdapters(prev, next) {
  const prevMap = new Map((prev || []).map((a) => [adapterKey(a), a]));
  const nextMap = new Map((next || []).map((a) => [adapterKey(a), a]));
  const added = [];
  const removed = [];
  const changed = [];

  for (const [k, a] of nextMap) {
    if (!prevMap.has(k)) added.push(a);
  }
  for (const [k, a] of prevMap) {
    if (!nextMap.has(k)) removed.push(a);
  }
  // Same name but different IP shows up as remove+add; also detect description/status changes for same key
  for (const [k, a] of nextMap) {
    const p = prevMap.get(k);
    if (p && (p.status !== a.status || p.description !== a.description)) changed.push({ before: p, after: a });
  }
  return { added, removed, changed };
}

function summarizeAdapter(a) {
  const desc = a.description ? ` (${a.description})` : '';
  return `${a.name}${desc} [${a.address}]`;
}

module.exports = {
  discoverAdapters,
  diffAdapters,
  adapterKey,
  summarizeAdapter,
  buildWindowsLookup,
};
