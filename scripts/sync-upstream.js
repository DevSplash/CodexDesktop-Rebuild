#!/usr/bin/env node
/**
 * sync-upstream.js — Extract full upstream Codex resources
 *
 * Output structure per platform:
 *   src/{platform}/
 *     _asar/              Extracted app.asar content (patch target)
 *     app.asar.unpacked/  Native modules (kept as-is from upstream)
 *     codex|codex.exe     CLI binary from the official desktop bundle
 *     rg|rg.exe           ripgrep binary from the official desktop bundle
 *     plugins/            Bundled plugins
 *     native/             Platform native modules
 *     ...                 All other upstream resources
 *
 * Usage:
 *   node scripts/sync-upstream.js [--force] [--skip-mac] [--skip-win]
 */

const https = require("https");
const tls = require("tls");
const http = require("http");
const fs = require("fs");
const path = require("path");
const { execFileSync, execSync } = require("child_process");

// TLS certs for MS delivery CDN
const certsDir = path.join(__dirname, "certs");
const extraCAs = [...tls.rootCertificates];
for (const f of ["ms-root-ca.pem", "ms-update-ca.pem"]) {
  const p = path.join(certsDir, f);
  if (fs.existsSync(p)) extraCAs.push(fs.readFileSync(p, "utf-8"));
}
https.globalAgent.options.ca = extraCAs;

const PROJECT_ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(PROJECT_ROOT, "src");
const TEMP_DIR = path.join(require("os").tmpdir(), "codex-sync");
const VERSION_FILE = path.join(__dirname, ".versions.json");

const APPCAST_ARM64 = "https://persistent.oaistatic.com/codex-app-prod/appcast.xml";
const APPCAST_X64 = "https://persistent.oaistatic.com/codex-app-prod/appcast-x64.xml";

const args = process.argv.slice(2);
const FORCE = args.includes("--force");
const CHECK_ONLY = args.includes("--check-only");
const SKIP_MAC = args.includes("--skip-mac");
const SKIP_WIN = args.includes("--skip-win");

// ─── Helpers ────────────────────────────────────────────────────

function httpGet(url) {
  const mod = url.startsWith("https") ? https : http;
  return new Promise((resolve, reject) => {
    mod.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location)
        return httpGet(res.headers.location).then(resolve, reject);
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
}

function curlDownload(url, dest, label) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label}: missing or invalid download URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label}: unsupported download URL protocol ${parsed.protocol}`);
  }

  console.log(`  [dl] ${label}`);
  execFileSync(
    "curl",
    ["-L", "--fail", "--retry", "3", "--retry-delay", "2", "-o", dest, url],
    { stdio: "inherit" },
  );
}

function extractArchive(archive, dest) {
  if (process.platform === "darwin" && archive.endsWith(".zip")) {
    // ditto preserves macOS symlinks + resource forks (required for .app)
    execSync(`ditto -xk "${archive}" "${dest}"`);
  } else {
    // 7zz for Windows MSIX and Linux (symlinks don't matter — only ASAR content used)
    for (const bin of ["7zz", "7z"]) {
      try {
        execSync(`${bin} x -y -o"${dest}" "${archive}"`, { stdio: "pipe" });
        return;
      } catch {
        if (fs.readdirSync(dest).length > 0) return;
      }
    }
    throw new Error(`Failed to extract ${archive}`);
  }
}

function decodeAppxNames(root) {
  // MSIX zip entries percent-encode '@' as %40 (also $ and +). Store install
  // decodes them; 7-Zip/tar do not, so asar then looks for @worklouder and fails.
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name));
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      let decoded;
      try { decoded = decodeURIComponent(entry.name); } catch { continue; }
      if (decoded === entry.name) continue;
      const from = path.join(dir, entry.name);
      const to = path.join(dir, decoded);
      if (fs.existsSync(to)) {
        console.warn(`   [warn] encoded path collision: ${entry.name} -> ${decoded}`);
        continue;
      }
      fs.renameSync(from, to);
    }
  };
  walk(root);
}

function findFile(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return full;
    if (e.isDirectory()) { const r = findFile(full, name); if (r) return r; }
  }
  return null;
}

function copyRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  let count = 0;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dest, e.name);
    if (e.isDirectory()) { count += copyRecursive(s, d); }
    else if (e.isSymbolicLink()) { /* skip */ }
    else { fs.copyFileSync(s, d); count++; }
  }
  return count;
}

function clearDir(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
}

function countFiles(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) n += countFiles(path.join(dir, e.name));
    else n++;
  }
  return n;
}

// ─── Version detection ──────────────────────────────────────────

async function getAppcastVersion(url) {
  const { XMLParser } = require("fast-xml-parser");
  const res = await httpGet(url);
  if (res.status !== 200) throw new Error(`Appcast fetch failed: ${res.status}`);
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", removeNSPrefix: true });
  const parsed = parser.parse(res.body.toString());
  const items = parsed.rss?.channel?.item;
  const latest = Array.isArray(items) ? items[0] : items;
  let enc = latest.enclosure;
  if (Array.isArray(enc)) enc = enc[0];
  return {
    version: latest.shortVersionString || latest.title,
    build: String(latest.version || ""),
    url: enc?.["@_url"] || "",
  };
}

async function getWindowsVersion() {
  const msstore = require("./fetch-msstore");
  const cookie = await msstore.getCookie();
  const info = await msstore.getAppInfo("9plm9xgg6vks", "US");
  if (!info.categoryId) throw new Error("No CategoryID");
  const pkgs = await msstore.getFileList(cookie, info.categoryId, "Retail");
  if (pkgs.length === 0) throw new Error("No packages");
  const pkg = msstore.selectPackageForArchitecture(pkgs, "x64");
  const url = await msstore.getDownloadUrl(pkg.updateID, pkg.revisionNumber, "Retail", pkg.digest);
  if (!url) throw new Error(`No download URL for ${pkg.name}`);
  const verMatch = pkg.name.match(/_(\d+\.\d+\.\d+(?:\.\d+)?)_/);
  return { version: verMatch?.[1] || "unknown", url, packageName: pkg.name };
}

// ─── Extract macOS ──────────────────────────────────────────────

async function syncMac(variant, appcastUrl, destDir) {
  const label = `macOS-${variant}`;
  console.log(`\n-- ${label}`);

  const info = await getAppcastVersion(appcastUrl);
  console.log(`   version: ${info.version} (build ${info.build})`);

  const zipPath = path.join(TEMP_DIR, `Codex-${variant}-${info.version}.zip`);
  const extractDir = path.join(TEMP_DIR, `${variant}-extract`);

  if (!fs.existsSync(zipPath)) {
    curlDownload(info.url, zipPath, label);
  } else {
    console.log(`   [cache] ${zipPath}`);
  }

  console.log("   [unzip]");
  clearDir(extractDir);
  extractArchive(zipPath, extractDir);

  const resourcesDir = findResourcesDir(extractDir);
  if (!resourcesDir) throw new Error(`${label}: Resources directory not found`);

  assembleOutput(resourcesDir, destDir, label);

  // build-from-upstream needs the original .app bundle for its executable and
  // frameworks. Runner temp directories are not guaranteed to persist across
  // workflow steps, so keep a local generated copy on macOS.
  if (process.platform === "darwin") {
    let appPath = path.resolve(resourcesDir);
    while (path.extname(appPath).toLowerCase() !== ".app") {
      const parent = path.dirname(appPath);
      if (parent === appPath) {
        appPath = null;
        break;
      }
      appPath = parent;
    }
    if (!appPath) {
      throw new Error(`${label}: application bundle not found above Resources`);
    }
    const cachedApp = path.join(destDir, "Codex.app");
    console.log(`   [cache] ${path.basename(appPath)} -> source directory/Codex.app`);
    execSync(`ditto "${appPath}" "${cachedApp}"`);
  }

  return info;
}

// ─── Extract Windows ────────────────────────────────────────────

async function syncWin(destDir, cachedInfo) {
  console.log("\n-- Windows");

  const info = cachedInfo && cachedInfo.url ? cachedInfo : await getWindowsVersion();
  console.log(`   version: ${info.version}`);

  const msixPath = path.join(TEMP_DIR, info.packageName || `codex-win-${info.version}.msix`);
  const extractDir = path.join(TEMP_DIR, "win-extract");

  if (!fs.existsSync(msixPath)) {
    curlDownload(info.url, msixPath, "Windows MSIX");
  } else {
    console.log(`   [cache] ${msixPath}`);
  }

  console.log("   [unzip]");
  clearDir(extractDir);
  extractArchive(msixPath, extractDir);
  decodeAppxNames(extractDir);

  const resourcesDir = path.join(extractDir, "app", "resources");
  if (!fs.existsSync(resourcesDir)) {
    const alt = findFile(extractDir, "app.asar");
    throw new Error(`Windows: resources dir not found${alt ? `, app.asar at ${alt}` : ""}`);
  }

  assembleOutput(resourcesDir, destDir, "Windows");
  return info;
}

// ─── Assemble output ────────────────────────────────────────────

function assembleOutput(resourcesDir, destDir, label) {
  const asarPath = path.join(resourcesDir, "app.asar");
  if (!fs.existsSync(asarPath)) throw new Error(`${label}: app.asar not found`);

  console.log(`   [assemble] -> ${path.relative(PROJECT_ROOT, destDir)}/`);
  clearDir(destDir);

  // 1. Extract app.asar → _asar/ (for patching)
  const asarDest = path.join(destDir, "_asar");
  console.log("   [asar extract] -> _asar/");
  execSync(`npx asar extract "${asarPath}" "${asarDest}"`);

  // 1b. Upstream 26.1209.41427+ splits webview/ into a sibling webview.asar.
  // Extract it into _asar/webview/ so all patch scripts keep seeing a single
  // unified tree, and record a marker so build-from-upstream/prepare-src can
  // repack both archives faithfully.
  const webviewAsarPath = path.join(resourcesDir, "webview.asar");
  if (fs.existsSync(webviewAsarPath)) {
    const webviewTmp = path.join(destDir, "_webview_asar_tmp");
    clearDir(webviewTmp);
    console.log("   [asar extract] webview.asar -> _asar/webview/");
    execSync(`npx asar extract "${webviewAsarPath}" "${webviewTmp}"`);

    const nestedWebview = path.join(webviewTmp, "webview");
    const targetWebview = path.join(asarDest, "webview");
    const rootPrefix = fs.existsSync(nestedWebview) ? "webview" : "";
    const webviewSrc = rootPrefix ? nestedWebview : webviewTmp;

    if (fs.existsSync(targetWebview)) {
      fs.rmSync(targetWebview, { recursive: true, force: true });
    }
    try {
      fs.renameSync(webviewSrc, targetWebview);
    } catch {
      copyRecursive(webviewSrc, targetWebview);
    }
    if (rootPrefix) {
      // Preserve any sibling top-level entries inside webview.asar if upstream adds them.
      for (const entry of fs.readdirSync(webviewTmp, { withFileTypes: true })) {
        if (entry.name === "webview") continue;
        const s = path.join(webviewTmp, entry.name);
        const d = path.join(asarDest, entry.name);
        if (entry.isDirectory()) copyRecursive(s, d);
        else if (!entry.isSymbolicLink()) fs.copyFileSync(s, d);
      }
    }
    fs.rmSync(webviewTmp, { recursive: true, force: true });
    fs.writeFileSync(
      path.join(destDir, ".split-webview-asar"),
      JSON.stringify({ rootPrefix }, null, 2) + "\n",
      "utf-8",
    );
  }

  // 2. Copy app.asar.unpacked/ as-is (native modules)
  const unpackedSrc = path.join(resourcesDir, "app.asar.unpacked");
  if (fs.existsSync(unpackedSrc)) {
    const n = copyRecursive(unpackedSrc, path.join(destDir, "app.asar.unpacked"));
    console.log(`   [copy] app.asar.unpacked/ (${n} files)`);
  }

  // 3. Copy all other resources (binaries, plugins, native, etc.)
  let extraCount = 0;
  for (const e of fs.readdirSync(resourcesDir, { withFileTypes: true })) {
    if (e.name === "app.asar" || e.name === "app.asar.unpacked" || e.name === "webview.asar") continue;
    if (e.name.endsWith(".lproj")) continue;
    const s = path.join(resourcesDir, e.name);
    const d = path.join(destDir, e.name);
    if (e.isDirectory()) { extraCount += copyRecursive(s, d); }
    else if (!e.isSymbolicLink()) { fs.copyFileSync(s, d); extraCount++; }
  }
  console.log(`   [copy] ${extraCount} extra resource files`);

  const total = countFiles(destDir);
  console.log(`   [ok] ${total} files total`);
}

function findResourcesDir(extractDir) {
  const appDir = findFile(extractDir, "app.asar");
  return appDir ? path.dirname(appDir) : null;
}

// ─── Version state ──────────────────────────────────────────────

function loadVersions() {
  try { return JSON.parse(fs.readFileSync(VERSION_FILE, "utf-8")); } catch { return {}; }
}
function saveVersions(v) {
  fs.writeFileSync(VERSION_FILE, JSON.stringify(v, null, 2) + "\n");
}

// ─── Main ───────────────────────────────────────────────────────

function requiredPlatforms() {
  const required = [];
  if (!SKIP_MAC) required.push("mac-arm64", "mac-x64");
  if (!SKIP_WIN) required.push("win");
  return required;
}

async function main() {
  console.log("== Codex upstream sync ==\n");
  fs.mkdirSync(TEMP_DIR, { recursive: true });

  const results = {};
  const failures = [];

  // Detect versions
  if (!SKIP_MAC) {
    try {
      const arm64Info = await getAppcastVersion(APPCAST_ARM64);
      console.log(`\n   mac-arm64: ${arm64Info.version} (build ${arm64Info.build})`);
      results["mac-arm64"] = arm64Info;
    } catch (e) {
      console.error(`   [x] mac-arm64 check: ${e.message}`);
      failures.push(`mac-arm64 check: ${e.message}`);
    }

    try {
      const x64Info = await getAppcastVersion(APPCAST_X64);
      console.log(`   mac-x64:   ${x64Info.version} (build ${x64Info.build})`);
      results["mac-x64"] = x64Info;
    } catch (e) {
      console.error(`   [x] mac-x64 check: ${e.message}`);
      failures.push(`mac-x64 check: ${e.message}`);
    }
  }

  if (!SKIP_WIN) {
    try {
      const winInfo = await getWindowsVersion();
      console.log(`   win:       ${winInfo.version}`);
      results.win = winInfo;
    } catch (e) {
      console.error(`   [x] win check: ${e.message}`);
      failures.push(`win check: ${e.message}`);
    }
  }

  const missing = requiredPlatforms().filter((key) => !results[key]);
  if (CHECK_ONLY) {
    console.log("\n== Check only, skipping download ==");
    if (missing.length) {
      throw new Error(`Required upstream check failed (${missing.join(", ")}): ${failures.join("; ")}`);
    }
    return;
  }

  if (missing.length) {
    throw new Error(`Required upstream check failed (${missing.join(", ")}): ${failures.join("; ")}`);
  }

  // Download and extract
  if (!SKIP_MAC && results["mac-arm64"]) {
    try {
      results["mac-arm64"] = await syncMac("arm64", APPCAST_ARM64, path.join(SRC_DIR, "mac-arm64"));
    } catch (e) {
      console.error(`   [x] mac-arm64: ${e.message}`);
      failures.push(`mac-arm64: ${e.message}`);
      delete results["mac-arm64"];
    }
  }
  if (!SKIP_MAC && results["mac-x64"]) {
    try {
      results["mac-x64"] = await syncMac("x64", APPCAST_X64, path.join(SRC_DIR, "mac-x64"));
    } catch (e) {
      console.error(`   [x] mac-x64: ${e.message}`);
      failures.push(`mac-x64: ${e.message}`);
      delete results["mac-x64"];
    }
  }
  if (!SKIP_WIN && results.win) {
    try {
      results.win = await syncWin(path.join(SRC_DIR, "win"), results.win);
    } catch (e) {
      console.error(`   [x] win: ${e.message}`);
      failures.push(`win: ${e.message}`);
      delete results.win;
    }
  }

  const saved = loadVersions();
  for (const [key, info] of Object.entries(results)) {
    saved[key] = { version: info.version, build: info.build || "", checkedAt: new Date().toISOString() };
  }
  saveVersions(saved);

  const missingAfterSync = requiredPlatforms().filter((key) => !results[key]);
  if (missingAfterSync.length) {
    throw new Error(`Required upstream sync failed (${missingAfterSync.join(", ")}): ${failures.join("; ")}`);
  }

  console.log("\n== Done ==");
  for (const [key, info] of Object.entries(results)) {
    console.log(`   ${key}: ${info.version}`);
  }
}

main().catch((e) => { console.error(`\n[x] ${e.message}`); process.exit(1); });
