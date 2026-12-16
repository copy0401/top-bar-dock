// Process helpers: parse the procInfo scanner output and resolve terminal
// foreground children. Pure functions only — the scanner itself lives in
// Service.qml (procInfoScan). All PIDs may vanish mid-read; every helper
// returns "" / null instead of throwing.
//
// Scanner line format (one per pid, "|" separated, "|" sanitized to space):
//   pid|gioId|exeBase|eArg|childrenCsv|appUrl|cmdBase
//   gioId: desktop id from GIO_LAUNCHED_DESKTOP_FILE basename ("" if none)
//   exeBase: basename of /proc/<pid>/exe
//   eArg: basename of the arg after terminal "-e"/"-x" ("" if none)
//   childrenCsv: comma-separated basenames of direct children
//   appUrl: value of --app=<url> in cmdline ("" if none)
//   cmdBase: argv[0] basename

function sanitize(value) {
  return String(value || "").replace(/\|/g, " ").trim()
}

function parseProcLine(line) {
  var parts = String(line || "").split("|")
  if (parts.length < 7) return null
  var pid = Number(parts[0])
  if (!pid) return null
  return {
    pid: pid,
    gioId: sanitize(parts[1]),
    exeBase: sanitize(parts[2]).split("/").pop(),
    eArg: sanitize(parts[3]).split("/").pop(),
    children: sanitize(parts[4]).split(",")
      .map(function(c) { return sanitize(c).split("/").pop() })
      .filter(function(c) { return c.length > 0 }),
    appUrl: sanitize(parts[5]),
    cmdBase: sanitize(parts[6]).split("/").pop()
  }
}

function isShellName(name) {
  var n = String(name || "").toLowerCase()
  return n === "bash" || n === "zsh" || n === "fish" || n === "sh"
    || n === "dash" || n === "nu" || n === "elvish" || n === "ion"
}

var TERMINAL_EXES = [
  "ghostty", "foot", "kitty", "alacritty", "wezterm", "wezterm-gui",
  "xterm", "uxterm", "gnome-terminal-server", "konsole", "cosmic-term",
  "pantheon-terminal", "tilix", "terminator", "st", "urxvt"
]

function isTerminalExe(exeBase) {
  return TERMINAL_EXES.indexOf(String(exeBase || "").toLowerCase()) !== -1
}

// True when the window process itself is a terminal emulator (or an Omarchy
// terminal wrapper): its class is shared, the real app is a child.
function isTerminalLike(info, candidates) {
  if (!info) return false
  if (isTerminalExe(info.exeBase)) return true
  var cmd = String(info.cmdBase || "").toLowerCase()
  if (isTerminalExe(cmd)) return true
  for (var i = 0; i < (candidates || []).length; i++) {
    var c = String(candidates[i] || "").toLowerCase()
    if (c.indexOf("org.omarchy.terminal") === 0 || c.indexOf("org.omarchy.agent") === 0) return true
  }
  // "-e <tool>" in the packager cmdline is a terminal-wrapper giveaway.
  if (info.eArg) return true
  return false
}

// Ordered foreground-child candidates: explicit "-e" arg first (most
// reliable), then non-shell children in process order.
function terminalChildCandidates(info) {
  var out = []
  if (!info) return out
  if (info.eArg && out.indexOf(info.eArg) === -1) out.push(info.eArg)
  for (var i = 0; i < (info.children || []).length; i++) {
    var c = info.children[i]
    if (!c || isShellName(c)) continue
    if (out.indexOf(c) === -1) out.push(c)
  }
  return out
}

function normalizeId(value) {
  return String(value || "").toLowerCase().trim()
}

function domainOf(value) {
  var s = String(value || "").trim().toLowerCase()
  if (!s) return ""
  // Full URL (--app=https://youtube.com/) or bare host or our
  // vivaldi-<host>__-Default class.
  var m = s.match(/([a-z0-9-]+\.)+[a-z]{2,}/)
  if (!m) return ""
  var host = m[0]
  // Strip common www. prefix; keep the registrable-looking tail (last 2 labels).
  host = host.replace(/^www\./, "")
  var labels = host.split(".")
  if (labels.length > 2) host = labels.slice(-2).join(".")
  return host
}

// Chromium-family app windows are named "<browser>-<host>_<path>-Default"
// (the URL path arrives with "_" in place of "/"). Omarchy's
// omarchy-webapp-window-class always writes "chrome-", but Brave, Chromium,
// Vivaldi, Edge and friends each put their own prefix in front. Everything
// after the prefix is brand-independent, and it is the only per-window
// identity a shared browser process leaves behind: every --app window of one
// browser inherits that process's pid, cmdline and GIO environment.
//
// Ordinary browser windows ("brave-browser", "google-chrome", "vivaldi-stable")
// have no "-default" suffix and return null.
var BROWSER_APP_PREFIXES = [
  "brave", "chrome", "chromium", "google-chrome", "ungoogled-chromium",
  "microsoft-edge", "edge", "vivaldi", "opera", "helium", "thorium"
]

function browserAppWindow(value) {
  var s = String(value || "").trim().toLowerCase()
  if (s.length <= 8 || s.slice(-8) !== "-default") return null
  var body = s.slice(0, -8)
  var browser = ""
  for (var i = 0; i < BROWSER_APP_PREFIXES.length; i++) {
    var prefix = BROWSER_APP_PREFIXES[i]
    if (body.length > prefix.length && body.indexOf(prefix + "-") === 0) {
      browser = prefix
      break
    }
  }
  if (!browser) return null
  var rest = body.slice(browser.length + 1)
  if (!rest) return null
  // Store PWA ("brave-<32 char id>-Default"): no host to recover.
  if (/^[a-p]{32}$/.test(rest)) {
    return { browser: browser, host: "", path: "", crxId: rest, key: rest }
  }
  // App window named after a URL. The host never contains "_", so the first
  // one separates it from the path.
  var sep = rest.indexOf("_")
  if (sep <= 0) return null
  var host = rest.slice(0, sep)
  if (!/^[a-z0-9.-]+$/.test(host)) return null
  if (host.charAt(0) === "." || host.charAt(host.length - 1) === ".") return null
  if (host.indexOf("..") !== -1) return null
  var path = rest.slice(sep + 1).replace(/_/g, "/")
  if (path.charAt(0) !== "/") path = "/" + path
  return { browser: browser, host: host, path: path, crxId: "", key: rest }
}

// Plain browser windows (class == the browser itself, no per-window suffix).
// A browser process started by a web-app launch keeps that app's
// GIO_LAUNCHED_DESKTOP_FILE, so GIO is only trustworthy for these windows when
// it names the browser entry itself.
var BROWSER_CLIENT_CLASSES = [
  "brave-browser", "brave-browser-beta", "brave-browser-nightly",
  "chrome", "google-chrome", "google-chrome-beta", "google-chrome-unstable",
  "chromium", "chromium-browser", "ungoogled-chromium",
  "microsoft-edge", "microsoft-edge-stable", "microsoft-edge-beta",
  "vivaldi", "vivaldi-stable", "vivaldi-snapshot",
  "opera", "helium", "thorium"
]

function isBrowserClientClass(value) {
  return BROWSER_CLIENT_CLASSES.indexOf(String(value || "").trim().toLowerCase()) !== -1
}

// COSMIC-style CRX id: exactly 32 chars of a-p (Chrome/Edge/Brave/Vivaldi PWA).
function extractCrxId(value) {
  var s = String(value || "")
  if (!s) return ""
  var m = s.match(/chrome-([a-p]{32})-default/i)
  if (m) return m[1].toLowerCase()
  m = s.match(/crx_([a-p]{32})/i)
  if (m) return m[1].toLowerCase()
  m = s.match(/([a-p]{32})/)
  if (m) return m[1].toLowerCase()
  return ""
}

function basenameOf(path) {
  var s = String(path || "").trim().split(" ").shift()
  s = s.replace(/^["']|["']$/g, "")
  var slash = s.lastIndexOf("/")
  if (slash !== -1) s = s.slice(slash + 1)
  return s.toLowerCase()
}
