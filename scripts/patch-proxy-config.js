#!/usr/bin/env node
/**
 * Post-build patch: read [proxy] from Codex config.toml and apply it app-wide.
 *
 * Supported config:
 *   [proxy]
 *   enabled = true
 *   server = "http://127.0.0.1:7890" # also supports socks5:// and socks5h://
 *   bypass = "localhost,127.0.0.1,<local>"
 *
 * Optional env override:
 *   CODEX_PROXY_CONFIG_PATH=C:\path\to\config.toml
 *
 * The injected code runs at the start of package.json#main, before
 * app.whenReady(), so Electron command-line proxy switches are applied
 * early. It also exports HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY
 * for Node and child processes that inherit process.env.
 */
const fs = require("fs");
const path = require("path");

const { SRC_DIR, relPath } = require("./patch-util");

const MARKER = "Codex proxy config patch";

const INJECTED = String.raw`
/* Codex proxy config patch */
(function(){
  function stripQuotes(v){
    v=String(v==null?"":v).trim();
    if((v.startsWith('"')&&v.endsWith('"'))||(v.startsWith("'")&&v.endsWith("'"))) return v.slice(1,-1);
    return v;
  }
  function parseBool(v){
    v=stripQuotes(v).toLowerCase();
    return v==="true"||v==="1"||v==="yes"||v==="on";
  }
  function stripTomlComment(raw){
    var quote=null, escaped=false;
    for(var i=0;i<raw.length;i++){
      var ch=raw[i];
      if(escaped){ escaped=false; continue; }
      if(ch==="\\"&&quote){ escaped=true; continue; }
      if((ch==="\""||ch==="\'")&&!quote){ quote=ch; continue; }
      if(ch===quote){ quote=null; continue; }
      if(ch==="#"&&!quote) return raw.slice(0,i);
    }
    return raw;
  }
  function parseProxyToml(text){
    var inProxy=false,out={};
    for(var raw of String(text||"").split(/\r?\n/)){
      var line=stripTomlComment(raw).trim();
      if(!line) continue;
      var sec=line.match(/^\[([^\]]+)\]$/);
      if(sec){inProxy=sec[1].trim()==="proxy";continue}
      if(!inProxy) continue;
      var m=line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
      if(!m) continue;
      out[m[1]]=stripQuotes(m[2].replace(/,\s*$/,""));
    }
    return out;
  }
  function codexHome(){
    if(process.env.CODEX_HOME&&process.env.CODEX_HOME.trim()) return process.env.CODEX_HOME.trim();
    var os=require("node:os"), path=require("node:path");
    return path.join(os.homedir(),".codex");
  }
  function electronProxyServer(server){
    // Chromium resolves SOCKS5 hostnames remotely but does not accept socks5h.
    return String(server).replace(/^socks5h:\/\//i,"socks5://");
  }
  function loadProxyConfig(){
    var fs=require("node:fs"), path=require("node:path");
    var cfgPath=(process.env.CODEX_PROXY_CONFIG_PATH&&process.env.CODEX_PROXY_CONFIG_PATH.trim())||path.join(codexHome(),"config.toml");
    if(!fs.existsSync(cfgPath)) return null;
    var cfg=parseProxyToml(fs.readFileSync(cfgPath,"utf8"));
    if(!parseBool(cfg.enabled)) return null;
    var server=cfg.server||cfg.proxy||cfg.url||cfg.all_proxy||cfg.https_proxy||cfg.http_proxy;
    if(!server) return null;
    server=String(server).trim();
    return {
      server:server,
      electronServer:electronProxyServer(server),
      bypass:String(cfg.bypass||cfg.no_proxy||cfg.noProxy||"").trim()
    };
  }
  function hasKeyCI(obj, name){
    var target=name.toLowerCase();
    for(var k of Object.keys(obj)){
      if(k.toLowerCase()===target&&obj[k]!=null&&obj[k]!=="") return true;
    }
    return false;
  }
  function collectProxyEnv(cfg){
    var out={};
    if(cfg&&cfg.server){
      out.HTTP_PROXY=process.env.HTTP_PROXY||cfg.server;
      out.HTTPS_PROXY=process.env.HTTPS_PROXY||cfg.server;
      out.ALL_PROXY=process.env.ALL_PROXY||cfg.server;
      out.http_proxy=process.env.http_proxy||cfg.server;
      out.https_proxy=process.env.https_proxy||cfg.server;
      out.all_proxy=process.env.all_proxy||cfg.server;
      out.ws_proxy=process.env.ws_proxy||cfg.server;
      out.wss_proxy=process.env.wss_proxy||cfg.server;
      if(cfg.bypass){
        out.NO_PROXY=process.env.NO_PROXY||cfg.bypass;
        out.no_proxy=process.env.no_proxy||cfg.bypass;
      }
      return out;
    }
    var keys=["HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","NO_PROXY","http_proxy","https_proxy","all_proxy","no_proxy","ws_proxy","wss_proxy"];
    for(var k of keys){
      if(process.env[k]) out[k]=process.env[k];
    }
    return out;
  }
  function mergeChildEnv(envObj, cfg){
    if(!envObj||typeof envObj!=="object") return envObj;
    var isSkydive=Boolean(envObj.SKYDIVE_SETTINGS_SOCKET);
    if(!cfg&&!isSkydive) return envObj;
    var proxyEnv=collectProxyEnv(cfg);
    var copy=Object.assign({},envObj);
    for(var k of Object.keys(proxyEnv)){
      if(copy[k]==null||copy[k]==="") copy[k]=proxyEnv[k];
    }
    if(isSkydive&&process.platform==="win32"){
      var winKeys=["PATH","ComSpec","PATHEXT","WINDIR","SystemDrive","NUMBER_OF_PROCESSORS","PROCESSOR_ARCHITECTURE"];
      for(var wk of winKeys){
        if(!hasKeyCI(copy,wk)&&process.env[wk]) copy[wk]=process.env[wk];
      }
    }
    return copy;
  }
  function patchChildProcess(cfg){
    try{
      var cp=require("node:child_process");
      if(cp.__codexProxyPatched) return;
      cp.__codexProxyPatched=true;
      var origSpawn=cp.spawn;
      if(typeof origSpawn==="function"){
        cp.spawn=function(cmd,args,opts){
          if(Array.isArray(args)){
            if(opts&&typeof opts==="object"&&opts.env){
              var nextOpts=Object.assign({},opts,{env:mergeChildEnv(opts.env,cfg)});
              return origSpawn.call(this,cmd,args,nextOpts);
            }
          }else if(args&&typeof args==="object"&&args.env){
            var nextArgs=Object.assign({},args,{env:mergeChildEnv(args.env,cfg)});
            return origSpawn.call(this,cmd,nextArgs);
          }
          return origSpawn.apply(this,arguments);
        };
      }
    }catch(e){ console.warn("[Codex Proxy] child_process hook failed:",e); }
  }
  try{
    var cfg=loadProxyConfig();
    patchChildProcess(cfg);
    if(!cfg) return;
    process.env.HTTP_PROXY=process.env.HTTP_PROXY||cfg.server;
    process.env.HTTPS_PROXY=process.env.HTTPS_PROXY||cfg.server;
    process.env.ALL_PROXY=process.env.ALL_PROXY||cfg.server;
    process.env.http_proxy=process.env.http_proxy||cfg.server;
    process.env.https_proxy=process.env.https_proxy||cfg.server;
    process.env.all_proxy=process.env.all_proxy||cfg.server;
    process.env.ws_proxy=process.env.ws_proxy||cfg.server;
    process.env.wss_proxy=process.env.wss_proxy||cfg.server;
    if(cfg.bypass){
      process.env.NO_PROXY=process.env.NO_PROXY||cfg.bypass;
      process.env.no_proxy=process.env.no_proxy||cfg.bypass;
    }
    var electron=require("electron");
    electron.app.commandLine.appendSwitch("proxy-server",cfg.electronServer);
    if(cfg.bypass) electron.app.commandLine.appendSwitch("proxy-bypass-list",cfg.bypass);
    electron.app.once("ready",function(){
      try{
        electron.session.defaultSession.setProxy({
          proxyRules: cfg.electronServer,
          proxyBypassRules: cfg.bypass
        }).catch(function(e){ console.warn("[Codex Proxy] setProxy failed:",e); });
      }catch(e){ console.warn("[Codex Proxy] session proxy failed:",e); }
    });
    console.log("[Codex Proxy] enabled:",cfg.server,cfg.bypass?("bypass="+cfg.bypass):"");
  }catch(e){ console.warn("[Codex Proxy] config failed:",e); }
})();
`.trim();

function selectedPlatforms(platform) {
  if (platform === "unix") return ["mac-arm64", "mac-x64"];
  if (platform) return [platform];
  return ["mac-arm64", "mac-x64", "win"];
}

function resolvePackageEntrypoint(rootDir) {
  const packagePath = path.join(rootDir, "package.json");
  if (!fs.existsSync(packagePath)) return null;

  const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  if (typeof pkg.main !== "string" || pkg.main.trim().length === 0) {
    throw new Error(`${relPath(packagePath)} has no main entrypoint`);
  }

  const entrypoint = path.resolve(rootDir, pkg.main.trim());
  const relative = path.relative(rootDir, entrypoint);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`${relPath(packagePath)} main escapes its package: ${pkg.main}`);
  }
  if (!fs.existsSync(entrypoint)) {
    throw new Error(`${relPath(packagePath)} main not found: ${pkg.main}`);
  }
  return entrypoint;
}

function locateEntrypoints(platform) {
  const targets = [];
  const seen = new Set();

  for (const plat of selectedPlatforms(platform)) {
    const platformDir = path.join(SRC_DIR, plat);
    if (!fs.existsSync(platformDir)) continue;

    for (const rootDir of [
      path.join(platformDir, "_asar"),
      platformDir,
    ]) {
      const entrypoint = resolvePackageEntrypoint(rootDir);
      if (!entrypoint) continue;
      const real = path.resolve(entrypoint);
      if (!seen.has(real)) {
        seen.add(real);
        targets.push({ platform: plat, path: entrypoint });
      }
      break;
    }
  }

  if (targets.length === 0) {
    const entrypoint = resolvePackageEntrypoint(SRC_DIR);
    if (entrypoint) targets.push({ platform: "legacy", path: entrypoint });
  }
  return targets;
}

function patchSource(source, allowPrepend = false) {
  if (source.includes(MARKER)) {
    const start = source.indexOf("/* " + MARKER + " */");
    const end = source.indexOf("})();", start);

    // If we see the marker but can't find a well-formed injected block,
    // treat this as a mismatch so callers can log/handle the anomaly.
    if (start === -1 || end === -1) {
      return { code: source, status: "no-match" };
    }

    const blockEnd = end + "})();".length;
    const current = source.slice(start, blockEnd);

    if (current === INJECTED) {
      return { code: source, status: "already" };
    }

    return {
      code: `${source.slice(0, start)}${INJECTED}${source.slice(blockEnd)}`,
      status: "updated",
    };
  }

  // package.json#main is always a CommonJS Electron entrypoint. Prepending is
  // more stable than matching minified or hashed bootstrap implementation code.
  if (allowPrepend) {
    return {
      code: `${INJECTED}\n${source}`,
      status: "patched",
    };
  }

  const electronRequire = /require\((["'`])electron\1\)/.exec(source);
  if (electronRequire) {
    const semicolon = source.indexOf(";", electronRequire.index);
    if (semicolon !== -1) {
      const insertAt = semicolon + 1;
      return {
        code: `${source.slice(0, insertAt)}${INJECTED}\n${source.slice(insertAt)}`,
        status: "patched",
      };
    }
  }

  const legacyNeedle = "var a=`desktop.intelLaunchWarning.message`";
  const legacyIdx = source.indexOf(legacyNeedle);
  if (legacyIdx === -1) {
    return { code: source, status: "no-match" };
  }

  return {
    code: `${source.slice(0, legacyIdx)}${INJECTED}\n${source.slice(legacyIdx)}`,
    status: "patched",
  };
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((a) =>
    ["mac-arm64", "mac-x64", "win", "unix"].includes(a),
  );

  const targets = locateEntrypoints(platform);
  if (targets.length === 0) {
    console.error("[x] Electron package entrypoint not found; proxy patch not applied");
    process.exit(1);
  }

  let patchedCount = 0;
  let failedCount = 0;
  for (const target of targets) {
    console.log(`\n-- [${target.platform}] ${relPath(target.path)}`);
    const source = fs.readFileSync(target.path, "utf8");
    const result = patchSource(source, true);

    if (result.status === "already") {
      console.log("   [ok] Proxy config patch already injected");
      continue;
    }
    if (result.status === "no-match") {
      console.log("   [x] entrypoint injection failed");
      failedCount++;
      continue;
    }

    patchedCount++;
    if (isCheck) {
      console.log("   [?] Would inject proxy config bootstrap");
      continue;
    }

    fs.writeFileSync(target.path, result.code, "utf8");
    console.log(result.status === "updated"
      ? "   [ok] Proxy config bootstrap updated"
      : "   [ok] Proxy config bootstrap injected");
  }

  if (isCheck && patchedCount > 0) {
    console.log(`\n=> Total: ${patchedCount} patchable entrypoint file(s)`);
  }
  if (failedCount > 0) process.exit(1);
}

if (require.main === module) main();

module.exports = {
  INJECTED,
  locateEntrypoints,
  patchSource,
  resolvePackageEntrypoint,
};
