#!/usr/bin/env node
/**
 * Fix MSIX-only Windows package-identity assumptions for the portable Windows build:
 *
 * 1. `package.json` (`codexWindowsAppContainedCore` -> `"0"`):
 *    Electron reports extracted apps as packaged, but they lack a Windows package
 *    identity. Leaving this enabled calls getCurrentPackageFamily and aborts with
 *    APPMODEL_ERROR_NO_PACKAGE.
 * 2. `package.json` (`codexSkydiveExecutionAlias` -> `""`):
 *    Leaving the MSIX AppExecutionAlias ("openai-skydive-taskbar.exe") enabled
 *    makes Skydive launch call Windows package activation (launchSkydive), failing
 *    with APPMODEL_ERROR_NO_PACKAGE ("The process has no package identity").
 *    Clearing it switches Codex to its built-in direct-spawn fallback for
 *    `resources/skydive/Skydive.exe`.
 * 3. `resources/skydive/Skydive.exe` embedded RT_MANIFEST (`uiAccess="true"` -> `false`):
 *    Windows CreateProcess rejects `uiAccess="true"` executables with EACCES /
 *    ERROR_ELEVATION_REQUIRED when spawned unpackaged outside MSIX. Downgrading
 *    `uiAccess` in-place (preserving exact manifest byte length) and stripping the
 *    invalidated Authenticode certificate table lets direct-spawn succeed.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const { SRC_DIR, relPath } = require("./patch-util");

const CONTAINED_CORE_FLAG = "codexWindowsAppContainedCore";
const SKYDIVE_ALIAS_FLAG = "codexSkydiveExecutionAlias";

const METADATA_PATCHES = [
  { key: CONTAINED_CORE_FLAG, target: "0" },
  { key: SKYDIVE_ALIAS_FLAG, target: "" },
];

function patchMetadata(metadata) {
  let presentCount = 0;
  const changes = [];
  const next = { ...metadata };

  for (const { key, target } of METADATA_PATCHES) {
    if (!Object.prototype.hasOwnProperty.call(metadata, key)) continue;
    presentCount++;
    const current = metadata[key];
    if (current === target) continue;
    next[key] = target;
    changes.push({ key, original: current, target });
  }

  if (presentCount === 0) {
    return { status: "not-needed", metadata, changes: [] };
  }
  if (changes.length === 0) {
    return { status: "already", metadata, changes: [] };
  }

  return {
    status: "patched",
    metadata: next,
    changes,
    original: changes[0].original,
  };
}

function patchSkydiveBuffer(inputBuf) {
  const buf = Buffer.from(inputBuf);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error("Skydive.exe is not a valid PE binary (missing MZ header)");
  }
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff + 0x80 > buf.length || buf.readUInt32LE(peOff) !== 0x00004550) {
    throw new Error("Skydive.exe is not a valid PE binary (missing PE signature)");
  }

  const latin = buf.toString("latin1");
  const fullTagRe =
    /<requestedExecutionLevel\b[^>]*\buiAccess="true"[^>]*>(?:\s*<\/requestedExecutionLevel>)?/;
  const match = fullTagRe.exec(latin);

  if (!match) {
    if (latin.includes("<requestedExecutionLevel")) {
      return { status: "already", buffer: buf, strippedCertBytes: 0 };
    }
    throw new Error("Skydive.exe embedded manifest missing <requestedExecutionLevel>");
  }

  const origTag = match[0];
  let replacement;
  if (origTag.includes("</requestedExecutionLevel>")) {
    // Collapsing `></requestedExecutionLevel>` to `/>` saves 24 bytes, easily fitting `uiAccess="false"`.
    const collapsed = origTag
      .replace(/\buiAccess="true"/, 'uiAccess="false"')
      .replace(/>\s*<\/requestedExecutionLevel>$/, "/>");
    if (collapsed.length > origTag.length) {
      throw new Error("Replacement requestedExecutionLevel tag exceeds original length");
    }
    replacement = collapsed.padEnd(origTag.length, " ");
  } else {
    // Self-closing tag: omit uiAccess attribute (defaults to false in Windows SxS manifests)
    // to preserve exact manifest resource byte length.
    const omitted = origTag.replace(/\s*\buiAccess="true"/, "");
    const closeIdx = omitted.lastIndexOf("/>");
    if (closeIdx < 0) {
      throw new Error("Unexpected self-closing requestedExecutionLevel manifest tag");
    }
    const pad = " ".repeat(origTag.length - omitted.length);
    replacement = omitted.slice(0, closeIdx) + pad + omitted.slice(closeIdx);
  }

  if (replacement.length !== origTag.length) {
    throw new Error("Skydive.exe manifest patch byte length mismatch");
  }
  Buffer.from(replacement, "latin1").copy(buf, match.index);

  // Clear PE OptionalHeader CheckSum and Authenticode Certificate Table so Windows
  // does not reject the modified binary for an invalidated signature.
  const magic = buf.readUInt16LE(peOff + 24);
  if (magic !== 0x20b && magic !== 0x10b) {
    throw new Error(`Unsupported PE optional header magic: 0x${magic.toString(16)}`);
  }
  buf.writeUInt32LE(0, peOff + 24 + 64); // OptionalHeader.CheckSum

  const dataDirOff = peOff + 24 + (magic === 0x20b ? 112 : 96);
  const certEntryOff = dataDirOff + 4 * 8;
  const certFileOff = buf.readUInt32LE(certEntryOff);
  const certSize = buf.readUInt32LE(certEntryOff + 4);
  buf.writeUInt32LE(0, certEntryOff);
  buf.writeUInt32LE(0, certEntryOff + 4);

  let outBuf = buf;
  let strippedCertBytes = 0;
  if (certFileOff > 0 && certSize > 0 && certFileOff + certSize === buf.length) {
    outBuf = buf.subarray(0, certFileOff);
    strippedCertBytes = certSize;
  }

  return { status: "patched", buffer: outBuf, strippedCertBytes };
}

function patchSkydiveExecutable(exePath, { check = false } = {}) {
  if (!fs.existsSync(exePath)) {
    return { status: "not-found", strippedCertBytes: 0 };
  }
  const orig = fs.readFileSync(exePath);
  const res = patchSkydiveBuffer(orig);
  if (res.status === "patched" && !check) {
    const tmpPath = `${exePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, res.buffer);
    fs.renameSync(tmpPath, exePath);
  }
  return res;
}

function main() {
  const args = process.argv.slice(2);
  const platform = args.find((arg) =>
    ["mac-arm64", "mac-x64", "win", "unix"].includes(arg),
  );
  const isCheck = args.includes("--check");

  if (platform && platform !== "win") {
    console.log("  [skip] Windows portable-core patch not applicable");
    return;
  }

  const packagePath = path.join(SRC_DIR, "win", "_asar", "package.json");
  if (!fs.existsSync(packagePath)) {
    if (platform === "win") {
      console.error(`  [x] Windows package metadata not found: ${relPath(packagePath)}`);
      process.exit(1);
    }
    console.log("  [skip] Windows package metadata not present");
    return;
  }

  const metadata = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  const result = patchMetadata(metadata);

  if (result.status === "not-needed") {
    console.log(`  [skip] ${relPath(packagePath)}: MSIX portable flags not present`);
  } else if (result.status === "already") {
    console.log(`  [ok] ${relPath(packagePath)}: portable core & Skydive direct-spawn already set`);
  } else if (isCheck) {
    for (const c of result.changes) {
      console.log(
        `  [?] ${relPath(packagePath)}: would set ${c.key} ${JSON.stringify(c.original)} -> ${JSON.stringify(c.target)}`,
      );
    }
  } else {
    fs.writeFileSync(packagePath, `${JSON.stringify(result.metadata, null, 2)}\n`);
    for (const c of result.changes) {
      console.log(
        `  [ok] ${relPath(packagePath)}: ${c.key} ${JSON.stringify(c.original)} -> ${JSON.stringify(c.target)}`,
      );
    }
  }

  // Also check/patch extracted Skydive.exe in the MSIX extract cache when available.
  // build-from-upstream.js additionally applies this to the copied output bundle.
  const skydiveExe = path.join(
    os.tmpdir(),
    "codex-sync",
    "win-extract",
    "app",
    "resources",
    "skydive",
    "Skydive.exe",
  );
  const skyRes = patchSkydiveExecutable(skydiveExe, { check: isCheck });
  if (skyRes.status === "already") {
    console.log("  [ok] Skydive.exe: uiAccess already disabled for unpackaged launch");
  } else if (skyRes.status === "patched") {
    console.log(
      isCheck
        ? "  [?] Skydive.exe: would disable uiAccess in embedded manifest for unpackaged launch"
        : `  [ok] Skydive.exe: disabled uiAccess for unpackaged launch (stripped ${skyRes.strippedCertBytes}B signature)`,
    );
  }
}

if (require.main === module) main();

module.exports = {
  CONTAINED_CORE_FLAG,
  SKYDIVE_ALIAS_FLAG,
  patchMetadata,
  patchSkydiveBuffer,
  patchSkydiveExecutable,
};
