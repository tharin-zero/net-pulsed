# netpulsed

**netpulsed** is a Windows Node.js background keepalive tool that sends independent HTTP(S) pings through each active physical network adapter (Wi-Fi, USB tethering, Ethernet) so every connection stays active.

`netpulsed` is a small, reliable Windows-focused Node.js tool that keeps internet connections alive by sending a keepalive HTTP(S) GET request over **each active physical IPv4 connection independently** (for example Wi-Fi + USB tethering).

It binds each request to the adapter's local IPv4 address (`localAddress`, `family: 4`), runs each connection on its own schedule, logs results, and can verify which public IP each adapter actually exits through.

## What it does

- Every **15 seconds** (configurable), sends a `GET` request to the target URL from each active physical IPv4 adapter.
- Default target: `https://selfcare.hutch.lk/selfcare/login.html`
- Runs adapters independently (one scheduler per connection).
- **10 second timeout** per request.
- **No overlapping requests** on the same connection.
- On failure: retries with exponential backoff, but **never more than 1 request per 5 seconds per connection**.
- Skips internal/virtual adapters (loopback, APIPA, Hyper-V/vEthernet/WSL, VMware, VirtualBox, VPN/TAP/TUN, etc.). On Windows it uses `Get-NetAdapter`/`Get-NetIPAddress` when available for accurate filtering.
- Detects adapter reconnects/IP changes (periodic rescan) and possible sleep/wake (clock jump), then pings immediately.
- Shows per-connection status: adapter name, IP, status, last success, latency, success count, failure count.
- Manual speed test per connection.
- Logs to a rotating log file.

## Requirements

- Windows (designed for Windows; adapter filtering uses PowerShell when available)
- Node.js **18+** (tested with Node 26)
- npm packages: none required (uses Node built-ins)

## Setup

1. Open PowerShell in the project folder:

```powershell
cd E:\net-pulsed
```

2. (Optional) install nothing — there are no runtime dependencies. If you want, you can still run:

```powershell
npm install
```

## Configuration

Edit `config.json`:

```json
{
  "url": "https://selfcare.hutch.lk/selfcare/login.html",
  "intervalSeconds": 15,
  "timeoutSeconds": 10,
  "minRetrySeconds": 5,
  "maxRetrySeconds": 60,
  "speedTestUrl": "https://speed.cloudflare.com/__down?bytes=10000000",
  "log": {
    "enabled": true,
    "file": "logs/netpulsed.log",
    "maxBytes": 1048576,
    "maxFiles": 5
  }
}
```

### Config rules

- `url` must be an `http://` or `https://` URL.
- `intervalSeconds` must be **>= 5**.
- `minRetrySeconds` is floored at **5** seconds to enforce the "never more than one request per 5 seconds per connection" rule.
- `speedTestUrl` (optional) is used by the manual speed test. Pick a URL that returns a reasonably large download.

### CLI overrides

CLI options override config values:

```powershell
node src/index.js --url https://example.com --interval 20
node src/index.js --config C:\path\to\config.json
```

Options:

- `--url <http(s)-url>`: target URL to GET
- `--interval <seconds>`: keepalive interval per connection (>= 5)
- `--config <path>`: config file path (default `./config.json`)
- `--once`: ping each active connection once and exit
- `--list`: list detected/skipped adapters and exit
- `--verify`: verify which public IP each connection uses and exit
- `--speed`: run a manual speed test per connection and exit
- `-h, --help`: show help

## Running

### Foreground (recommended for first run)

```powershell
npm start
# or
node src/index.js
```

In an interactive terminal, the monitor shows a live table and supports keys:

- `q` quit
- `p` ping all connections immediately
- `r` rescan adapters now
- `s` run a manual speed test per connection

### One-shot test

```powershell
npm run once
# or
node src/index.js --once
```

### List detected adapters

```powershell
npm run list
# or
node src/index.js --list
```

### Manual speed test

```powershell
npm run speed
# or
node src/index.js --speed
```

The speed test downloads from `speedTestUrl` (default: Cloudflare speed endpoint) for ~5 seconds per adapter (capped at 25 MB) and reports approximate download Mbps. It is manual only.

## Routing verification (important)

Windows can sometimes route traffic in unexpected ways. `netpulsed` binds sockets to the adapter's local IPv4 address (`localAddress`, `family: 4`) and logs the actual socket local address/port for each request.

To verify real egress per connection, run:

```powershell
npm run verify
# or
node src/index.js --verify
```

This makes bound requests to public IP-echo endpoints and reports:

- the socket local address used (proves the bind)
- the public IP seen by the server

**How to read the result:**

- **PASS / different public IPs**: requests are leaving via different external routes/NATs (true per-connection separation).
- **MIXED / same public IP**: the socket bind worked, but Windows/NAT sent both connections out the same upstream route. The tool is still binding per adapter, but true internet egress is not separated on that machine/network.
- **Binding not confirmed**: a socket did not use the expected local address; investigate adapter/routing/firewall issues.

> Real-world check performed on the development machine (two active adapters: `192.168.1.181` Realtek Ethernet and `10.61.53.252` USB/RNDIS tether "Ethernet 2"): both requests bound to the correct local IPs and were seen as different public IPs (`45.121.91.229` and `103.21.166.179`). That confirms true per-connection egress separation on that setup. Your results may differ depending on Windows routing metrics, VPNs, or ISP/NAT behavior.

## Run hidden at startup (Windows)

The most reliable no-Electron option is a Scheduled Task that runs at logon.

### Option A: Scheduled Task (recommended)

1. Create a small launcher script `start-netpulsed-hidden.vbs` in the project folder (this example uses the absolute project path):

```vbscript
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "E:\net-pulsed"
WshShell.Run "cmd /c node src\index.js --config ""E:\net-pulsed\config.json""", 0, False
```

2. Create a scheduled task (runs at user logon):

```powershell
schtasks /Create /TN "netpulsed" /TR "wscript.exe \"E:\net-pulsed\start-netpulsed-hidden.vbs\"" /SC ONLOGON /RL LIMITED /F
```

3. Start it now (optional):

```powershell
schtasks /Run /TN "netpulsed"
```

Notes:
- The task runs hidden (`0` window). Logs go to `logs/netpulsed.log`.
- Make sure the `node` path is available in the PATH for the user session. If not, use the full path to `node.exe` in the VBS command.

### Option B: Startup folder

You can also place a shortcut to the `.vbs` launcher in:

```text
%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup
```

## Stopping it

### If running in a terminal

- Press `q` (or `Ctrl+C`).

### If running hidden (Scheduled Task / background)

Find and stop the Node process:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'net-pulsed|netpulsed|src\\index.js' } |
  Select-Object ProcessId, CommandLine
```

Then stop it by PID:

```powershell
Stop-Process -Id <PID>
```

To remove the scheduled task:

```powershell
schtasks /Delete /TN "netpulsed" /F
```

## Logs

- Default log file: `logs/netpulsed.log`
- Rotation: size-based (`maxBytes`, default 1 MB) with up to `maxFiles` old files (`netpulsed.log.1`, etc.).
- Logs include timestamps, adapter name/IP, status, latency, HTTP status, socket local bind, and errors.

## How it behaves (details)

- **Per-connection independence:** each adapter gets its own runner with its own timer/state.
- **No overlap:** a connection will not start a new request while its previous request is in flight.
- **Backoff:** on failure, retry delay grows exponentially (5s, 10s, 20s, ...) up to `maxRetrySeconds`, and never below 5s.
- **Reconnect/IP change:** adapters are rescanned every 10 seconds; added/removed/IP-changed adapters are handled and pinged immediately.
- **Sleep/wake:** a large clock jump triggers a rescan and immediate ping.
- **Binding:** requests use Node's `http`/`https` with `localAddress` and `family: 4`. The actual socket local address is recorded.

## Reusing `ping.js`

If a `ping.js` already exists in this project, it can be reused as a reference/legacy implementation. This build does not depend on it (none was present in the workspace at build time).

## Troubleshooting

- **No adapters detected:** run `node src/index.js --list` to see what was detected and why others were skipped.
- **Requests fail on one adapter:** check the log for the error code (DNS, timeout, route, firewall). Confirm the adapter has internet access.
- **Both adapters show same public IP in `--verify`:** binding may be fine, but Windows routing/NAT is using the same upstream. Adjust interface metrics/routes or network setup if you need true separation.
- **Corporate/VPN adapters:** VPN/virtual adapters are intentionally skipped to avoid routing keepalives through tunnels.

