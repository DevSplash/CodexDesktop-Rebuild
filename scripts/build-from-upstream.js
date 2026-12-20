#!/usr/bin/env node
/**
 * build-from-upstream.js — Patch upstream Codex and repackage
 *
 * For macOS and Windows: no forge needed.
 * Takes the upstream app, patches ASAR in-place, preserves the desktop bundle's
 * native resources, and outputs a distributable.
 *
 * Usage:
 *   node scripts/build-from-upstream.js --platform mac-arm64
 *   node scripts/build-from-upstream.js --platform mac-x64
 *   node scripts/build-from-upstream.js --platform win
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, execSync } = require("child_process");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(PROJECT_ROOT, "src");
const OUT_DIR = path.join(PROJECT_ROOT, "out");

// ─── Helpers ────────────────────────────────────────────────────

function clearDir(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
}

function copyRecursive(src, dest, { skipNames = null } = {}) {
  fs.mkdirSync(dest, { recursive: true });
  let count = 0;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames?.has(e.name)) continue;
    const s = path.join(src, e.name), d = path.join(dest, e.name);
    if (e.isDirectory()) { count += copyRecursive(s, d); }
    else if (e.isSymbolicLink()) {
      const target = fs.readlinkSync(s);
      try { fs.symlinkSync(target, d); } catch {}
      count++;
    } else {
      fs.copyFileSync(s, d);
      count++;
    }
  }
  return count;
}

function readSplitWebviewMetadata(platformDir) {
  const markerPath = path.join(platformDir, ".split-webview-asar");
  if (!fs.existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, "utf-8"));
    return { rootPrefix: typeof parsed.rootPrefix === "string" ? parsed.rootPrefix : "webview" };
  } catch {
    return { rootPrefix: "webview" };
  }
}

function defaultAsarPack(sourceDir, outFile) {
  execSync(`npx asar pack "${sourceDir}" "${outFile}"`);
}

function repackAsars(asarDir, platformDir, resourcesDir, { packFn = defaultAsarPack } = {}) {
  const appAsarPath = path.join(resourcesDir, "app.asar");
  const webviewAsarPath = path.join(resourcesDir, "webview.asar");
  const webviewDir = path.join(asarDir, "webview");
  const stageRoot = path.join(platformDir, ".repack-webview-stage");
  const stagedWebview = path.join(stageRoot, "webview");

  // Recover if a previous interrupted repack left _asar/webview in the stage dir.
  if (fs.existsSync(stagedWebview) && !fs.existsSync(webviewDir)) {
    fs.renameSync(stagedWebview, webviewDir);
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }

  const markerMeta = readSplitWebviewMetadata(platformDir);
  const shouldSplit =
    Boolean(markerMeta || fs.existsSync(webviewAsarPath)) && fs.existsSync(webviewDir);

  if (!shouldSplit) {
    console.log("   [asar pack] _asar/ -> app.asar");
    packFn(asarDir, appAsarPath);
    return { split: false, appAsarPath, webviewAsarPath: null };
  }

  const rootPrefix = markerMeta?.rootPrefix ?? "webview";
  fs.mkdirSync(stageRoot, { recursive: true });
  let movedInPlace = false;
  try {
    try {
      fs.renameSync(webviewDir, stagedWebview);
      movedInPlace = true;
    } catch {
      movedInPlace = false;
    }

    if (movedInPlace) {
      console.log("   [asar pack] _asar/ (app only) -> app.asar");
      packFn(asarDir, appAsarPath);
      console.log("   [asar pack] _asar/webview/ -> webview.asar");
      packFn(rootPrefix === "webview" ? stageRoot : stagedWebview, webviewAsarPath);
    } else {
      const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), "codex-repack-"));
      try {
        const appStage = path.join(tmpStage, "app");
        copyRecursive(asarDir, appStage, { skipNames: new Set(["webview"]) });
        console.log("   [asar pack] _asar/ (app only) -> app.asar");
        packFn(appStage, appAsarPath);

        console.log("   [asar pack] _asar/webview/ -> webview.asar");
        if (rootPrefix === "webview") {
          const webStage = path.join(tmpStage, "web");
          copyRecursive(webviewDir, path.join(webStage, "webview"));
          packFn(webStage, webviewAsarPath);
        } else {
          packFn(webviewDir, webviewAsarPath);
        }
      } finally {
        fs.rmSync(tmpStage, { recursive: true, force: true });
      }
    }
  } finally {
    if (movedInPlace && fs.existsSync(stagedWebview)) {
      fs.renameSync(stagedWebview, webviewDir);
    }
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }

  return { split: true, appAsarPath, webviewAsarPath };
}

// ─── macOS build ────────────────────────────────────────────────

function buildMac(platform) {
  const platformDir = path.join(SRC_DIR, platform);
  const asarDir = path.join(platformDir, "_asar");

  if (!fs.existsSync(asarDir)) {
    console.error(`[x] ${platform}/_asar/ not found. Run sync-upstream first.`);
    process.exit(1);
  }

  // 1. Use the .app saved by sync-upstream. Temp directories can be cleaned
  // between GitHub Actions steps, so only use the extract cache as a fallback.
  const cachedApp = path.join(platformDir, "Codex.app");
  let appPath = fs.existsSync(cachedApp) ? cachedApp : null;

  // Find the .app in the ZIP extract cache for local syncs made before the
  // persistent cache was introduced.
  const tempDir = path.join(require("os").tmpdir(), "codex-sync");
  const variant = platform === "mac-arm64" ? "arm64" : "x64";
  const extractDir = path.join(tempDir, `${variant}-extract`);

  if (!appPath && fs.existsSync(extractDir)) {
    const findApp = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name.toLowerCase().endsWith(".app") && e.isDirectory()) return path.join(dir, e.name);
        if (e.isDirectory()) { const r = findApp(path.join(dir, e.name)); if (r) return r; }
      }
      return null;
    };
    appPath = findApp(extractDir);
  }

  if (!appPath) {
    console.error(`[x] Codex.app not found in cache. Run sync-upstream first.`);
    process.exit(1);
  }

  console.log(`   [source] ${appPath}`);

  // 2. Copy .app to output (ditto preserves symlinks + resource forks)
  const outAppDir = path.join(OUT_DIR, platform);
  clearDir(outAppDir);
  const outApp = path.join(outAppDir, "Codex.app");
  console.log("   [copy] Codex.app -> out/");
  execSync(`ditto "${appPath}" "${outApp}"`);

  const resourcesDir = path.join(outApp, "Contents", "Resources");

  // 3. Repack patched ASAR(s) (handles both legacy single app.asar and split app.asar + webview.asar)
  const packed = repackAsars(asarDir, platformDir, resourcesDir);

  // 4. Update ASAR integrity hash(es) in Info.plist
  const infoPlist = path.join(outApp, "Contents", "Info.plist");
  if (fs.existsSync(infoPlist)) {
    updateAsarIntegrity(packed.appAsarPath, infoPlist, "Resources/app.asar");
    if (packed.split && packed.webviewAsarPath) {
      updateAsarIntegrity(packed.webviewAsarPath, infoPlist, "Resources/webview.asar");
    }
  }

  // 5. Strip original signature + quarantine
  console.log("   [codesign] removing original signature");
  try { execSync(`codesign --remove-signature "${outApp}"`, { stdio: "pipe" }); } catch {}
  try { execSync(`xattr -rd com.apple.quarantine "${outApp}"`, { stdio: "pipe" }); } catch {}

  // 6. Keep the complete CLI/helper resource set from the official desktop
  // bundle. These binaries are version-coupled to the app-server protocol.

  // 7. Ad-hoc re-sign (prevents "damaged app" Gatekeeper error)
  console.log("   [codesign] ad-hoc signing");
  try {
    execSync(`codesign --sign - --force --deep "${outApp}"`, { stdio: "pipe" });
    console.log("   [ok] ad-hoc signed");
  } catch (e) {
    console.log(`   [!] ad-hoc sign failed: ${e.message}`);
  }

  // 8. Create DMG
  const version = getVersion(asarDir);
  const dmgName = `Codex-${platform}-${version}.dmg`;
  const dmgPath = path.join(OUT_DIR, dmgName);
  console.log(`   [dmg] ${dmgName}`);
  execSync(`hdiutil create -volname Codex -srcfolder "${outAppDir}" -ov -format UDZO "${dmgPath}"`, { stdio: "pipe" });
  const sizeMB = (fs.statSync(dmgPath).size / 1048576).toFixed(1);
  console.log(`   [ok] ${dmgPath} (${sizeMB} MB)`);
}

// ─── Windows build ──────────────────────────────────────────────

function buildWin(platform) {
  const platformDir = path.join(SRC_DIR, platform);
  const asarDir = path.join(platformDir, "_asar");

  if (!fs.existsSync(asarDir)) {
    console.error(`[x] win/_asar/ not found. Run sync-upstream first.`);
    process.exit(1);
  }

  // Windows: use the MSIX extract cache
  const tempDir = path.join(require("os").tmpdir(), "codex-sync");
  const extractDir = path.join(tempDir, "win-extract");
  const appDir = path.join(extractDir, "app");

  if (!fs.existsSync(appDir)) {
    console.error(`[x] MSIX extract not found. Run sync-upstream first.`);
    process.exit(1);
  }

  // Copy app/ to output
  const outAppDir = path.join(OUT_DIR, "win");
  clearDir(outAppDir);
  const outApp = path.join(outAppDir, "Codex-win32-x64");
  console.log("   [copy] MSIX app/ -> out/");
  copyRecursive(appDir, outApp);

  const resourcesDir = path.join(outApp, "resources");

  // Patch bundled Skydive.exe manifest (`uiAccess="true"` -> `"false"`) so portable
  // unpackaged Windows builds can direct-spawn Skydive without MSIX or EACCES.
  const skydiveExePath = path.join(resourcesDir, "skydive", "Skydive.exe");
  if (fs.existsSync(skydiveExePath)) {
    const { patchSkydiveExecutable } = require("./patch-windows-portable-core");
    const skyRes = patchSkydiveExecutable(skydiveExePath);
    if (skyRes.status === "patched") {
      console.log(`   [skydive] disabled uiAccess for unpackaged launch (stripped ${skyRes.strippedCertBytes}B signature)`);
    } else if (skyRes.status === "already") {
      console.log("   [skydive] uiAccess already disabled");
    }
  }

  // Compute old ASAR header hash(es) (before repack)
  const asarPath = path.join(resourcesDir, "app.asar");
  const oldHash = computeAsarHeaderHash(asarPath);
  console.log(`   [integrity] old app.asar hash: ${oldHash.slice(0, 16)}...`);

  const existingWebviewAsar = path.join(resourcesDir, "webview.asar");
  const oldWebviewHash = fs.existsSync(existingWebviewAsar)
    ? computeAsarHeaderHash(existingWebviewAsar)
    : null;
  if (oldWebviewHash) {
    console.log(`   [integrity] old webview.asar hash: ${oldWebviewHash.slice(0, 16)}...`);
  }

  // Repack patched ASAR(s)
  const packed = repackAsars(asarDir, platformDir, resourcesDir);

  // Compute new hash(es) and patch exe
  const newHash = computeAsarHeaderHash(packed.appAsarPath);
  console.log(`   [integrity] new app.asar hash: ${newHash.slice(0, 16)}...`);

  if (oldHash !== newHash) {
    patchWindowsAsarIntegrity(outApp, oldHash, newHash);
  }

  if (packed.split && packed.webviewAsarPath && oldWebviewHash) {
    const newWebviewHash = computeAsarHeaderHash(packed.webviewAsarPath);
    console.log(`   [integrity] new webview.asar hash: ${newWebviewHash.slice(0, 16)}...`);
    if (oldWebviewHash !== newWebviewHash) {
      patchWindowsAsarIntegrity(outApp, oldWebviewHash, newWebviewHash);
    }
  }

  // Keep the complete CLI/helper resource set from the official MSIX. These
  // binaries are version-coupled to the app-server protocol.

  // Create ZIP
  const version = getVersion(asarDir);
  const zipName = `Codex-win-x64-${version}.zip`;
  const zipPath = path.join(OUT_DIR, zipName);
  console.log(`   [zip] ${zipName}`);
  execSync(`7zz a -tzip -mx=5 "${zipPath}" .`, { cwd: outApp });

  const sizeMB = (fs.statSync(zipPath).size / 1048576).toFixed(1);
  console.log(`   [ok] ${zipPath} (${sizeMB} MB)`);
}

// ─── ASAR integrity ─────────────────────────────────────────────

function computeAsarHeaderHash(asarPath) {
  const crypto = require("crypto");
  const buf = fs.readFileSync(asarPath);
  const headerSize = buf.readUInt32LE(12);
  const header = buf.slice(16, 16 + headerSize);
  return crypto.createHash("sha256").update(header).digest("hex");
}

function patchExeHash(exePath, oldHash, newHash) {
  const buf = fs.readFileSync(exePath);
  const oldBuf = Buffer.from(oldHash, "ascii");
  const newBuf = Buffer.from(newHash, "ascii");
  let count = 0;
  let offset = 0;

  for (
    let idx = buf.indexOf(oldBuf, offset);
    idx >= 0;
    idx = buf.indexOf(oldBuf, offset)
  ) {
    newBuf.copy(buf, idx);
    count++;
    offset = idx + oldBuf.length;
  }

  if (count === 0) return 0;

  fs.writeFileSync(exePath, buf);
  console.log(`   [integrity] ${path.basename(exePath)}: patched ${count} hash occurrence(s)`);
  return count;
}

const ELECTRON_FUSE_SENTINEL = Buffer.from(
  "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX",
  "ascii",
);
const EMBEDDED_ASAR_INTEGRITY_FUSE_INDEX = 4;
const FUSE_STATE_DISABLED = 0x30;

function readElectronFuseWire(binaryPath) {
  const buf = fs.readFileSync(binaryPath);
  const sentinelOffset = buf.indexOf(ELECTRON_FUSE_SENTINEL);
  if (sentinelOffset < 0) return null;

  const headerOffset = sentinelOffset + ELECTRON_FUSE_SENTINEL.length;
  if (headerOffset + 2 > buf.length) {
    throw new Error(`Truncated Electron fuse header in ${binaryPath}`);
  }

  const version = buf[headerOffset];
  const length = buf[headerOffset + 1];
  const wireOffset = headerOffset + 2;
  if (wireOffset + length > buf.length) {
    throw new Error(`Truncated Electron fuse wire in ${binaryPath}`);
  }

  return {
    version,
    states: buf.subarray(wireOffset, wireOffset + length),
  };
}

function findWindowsAsarIntegrityFuse(appDir) {
  // Component-based Windows builds keep Electron's fuse wire in chrome.dll;
  // older layouts may keep it in the main executable. Check both forms.
  const candidates = fs.readdirSync(appDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:dll|exe)$/i.test(entry.name))
    .sort((a, b) => Number(b.name.toLowerCase() === "chrome.dll") - Number(a.name.toLowerCase() === "chrome.dll"));

  for (const entry of candidates) {
    const binaryPath = path.join(appDir, entry.name);
    const wire = readElectronFuseWire(binaryPath);
    if (!wire) continue;

    if (wire.version !== 1 || wire.states.length <= EMBEDDED_ASAR_INTEGRITY_FUSE_INDEX) {
      throw new Error(`Unsupported Electron fuse wire in ${binaryPath}`);
    }

    return {
      binaryPath,
      state: wire.states[EMBEDDED_ASAR_INTEGRITY_FUSE_INDEX],
    };
  }

  return null;
}

function patchWindowsAsarIntegrity(appDir, oldHash, newHash) {
  // Newer MSIX packages use ChatGPT.exe as the Electron host and keep
  // Codex.exe as a launcher. Locate the host by its embedded hash instead of
  // assuming either executable name.
  const executables = fs.readdirSync(appDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".exe"))
    .map((entry) => path.join(appDir, entry.name));

  let patchedFiles = 0;
  let patchedOccurrences = 0;
  for (const exePath of executables) {
    const count = patchExeHash(exePath, oldHash, newHash);
    if (count > 0) {
      patchedFiles++;
      patchedOccurrences += count;
    }
  }

  if (patchedFiles === 0) {
    const fuse = findWindowsAsarIntegrityFuse(appDir);
    if (fuse?.state === FUSE_STATE_DISABLED) {
      console.log(
        `   [integrity] ${path.basename(fuse.binaryPath)}: embedded ASAR integrity is disabled; hash patch not required`,
      );
      return;
    }

    throw new Error(
      `ASAR integrity hash ${oldHash} was not found in any top-level Windows executable`,
    );
  }

  console.log(
    `   [integrity] patched ${patchedOccurrences} occurrence(s) in ${patchedFiles} executable(s)`,
  );
}

function updateAsarIntegrity(asarPath, infoPlistPath, resourceKey = "Resources/app.asar") {
  const newHash = computeAsarHeaderHash(asarPath);
  const escapedKey = resourceKey.replace(/\./g, "\\.");
  const hashKeyPath = `ElectronAsarIntegrity.${escapedKey}.hash`;
  const algoKeyPath = `ElectronAsarIntegrity.${escapedKey}.algorithm`;
  execFileSync("plutil", ["-replace", hashKeyPath, "-string", newHash, infoPlistPath], { stdio: "pipe" });
  execFileSync("plutil", ["-replace", algoKeyPath, "-string", "SHA256", infoPlistPath], { stdio: "pipe" });

  // Verify
  const verify = execFileSync("plutil", ["-extract", hashKeyPath, "raw", infoPlistPath], { encoding: "utf-8" }).trim();
  if (verify === newHash) {
    console.log(`   [integrity] ${resourceKey} hash updated: ${newHash.slice(0, 16)}...`);
  } else {
    throw new Error(`ASAR integrity verify failed for ${resourceKey}`);
  }
}

// ─── Shared ─────────────────────────────────────────────────────

function getVersion(asarDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(asarDir, "package.json"), "utf-8"));
    return pkg.version || "unknown";
  } catch {
    return "unknown";
  }
}

// ─── Main ───────────────────────────────────────────────────────

function main() {
  const args = process.argv.slice(2);
  const platIdx = args.indexOf("--platform");
  const platform = platIdx !== -1 ? args[platIdx + 1] : null;

  if (!platform || !["mac-arm64", "mac-x64", "win"].includes(platform)) {
    console.error("[x] Usage: build-from-upstream.js --platform <mac-arm64|mac-x64|win>");
    process.exit(1);
  }

  console.log(`\n== Build from upstream: ${platform} ==\n`);
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (platform.startsWith("mac")) {
    buildMac(platform);
  } else {
    buildWin(platform);
  }
}

if (require.main === module) main();

module.exports = {
  computeAsarHeaderHash,
  findWindowsAsarIntegrityFuse,
  patchExeHash,
  patchWindowsAsarIntegrity,
  readElectronFuseWire,
  readSplitWebviewMetadata,
  repackAsars,
  updateAsarIntegrity,
};
