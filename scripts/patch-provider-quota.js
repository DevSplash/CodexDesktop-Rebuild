#!/usr/bin/env node
/**
 * Scope the desktop composer's OpenAI quota gates to the effective provider.
 * requires_openai_auth selects credentials, not the provider receiving requests.
 * Keep account quota state intact; only explicit custom endpoints ignore it.
 */
const fs = require("fs");
const path = require("path");
const { parse } = require("acorn");
const { SRC_DIR, relPath, listJavaScriptFiles } = require("./patch-util");

const MARKER = "/* Codex custom provider quota patch */";
const CUSTOM = "__codexUsesCustomProvider";
const PROVIDER = "__codexQuotaProvider";
const THREAD_PROVIDER = "__codexQuotaThreadProvider";
const PROVIDER_CONFIG = "__codexQuotaProviderConfig";
const THREAD_PROVIDER_ATOM = "__codexQuotaThreadProviderAtom";
const PLATFORMS = ["mac-arm64", "mac-x64", "win", "unix"];

function walk(node, visit, root = node, ownScope = false) {
  if (!node || typeof node !== "object" || !node.type) return;
  if (ownScope && node !== root && /Function/.test(node.type)) return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) walk(child, visit, root, ownScope);
    } else if (value?.type) {
      walk(value, visit, root, ownScope);
    }
  }
}

function nodes(root, predicate, ownScope = false) {
  const found = [];
  walk(root, node => { if (predicate(node)) found.push(node); }, root, ownScope);
  return found;
}

function unwrap(node) {
  return node?.type === "ChainExpression" ? node.expression : node;
}

function value(node) {
  if (node?.type === "Literal") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

function property(node) {
  const member = unwrap(node);
  if (member?.type !== "MemberExpression" && member?.type !== "Property") return null;
  const key = member.property ?? member.key;
  return !member.computed && key.type === "Identifier" ? key.name : value(key);
}

function parseModule(source) {
  return parse(source, { ecmaVersion: "latest", sourceType: "module" });
}

function binding(node) {
  if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
    return { name: node.id.name, init: node.init, node };
  }
  if (node.type === "AssignmentExpression" && node.left.type === "Identifier") {
    return { name: node.left.name, init: node.right, node };
  }
  return null;
}

function importFor(ast, localName) {
  for (const declaration of ast.body) {
    if (declaration.type !== "ImportDeclaration") continue;
    const specifier = declaration.specifiers.find(s => s.local.name === localName);
    if (specifier?.type === "ImportSpecifier") {
      return { source: declaration.source.value, name: specifier.imported.name };
    }
  }
  return null;
}

function exportFor(ast, localName) {
  for (const declaration of ast.body) {
    if (declaration.type !== "ExportNamedDeclaration") continue;
    const specifier = declaration.specifiers.find(s => s.local.name === localName);
    if (specifier) return specifier.exported.name;
  }
  return null;
}

function getQuotaMetadata(source) {
  const ast = parseModule(source);
  const hardBlockAtoms = nodes(ast, node => {
    const item = binding(node);
    if (item?.init?.type !== "CallExpression") return false;
    return item.init.arguments.some(arg => arg.type === "ArrowFunctionExpression" &&
      property(arg.body) === "hardBlocked" &&
      unwrap(arg.body).object.type === "CallExpression");
  }).map(node => binding(node).name);
  // Upstream's ordinary-model presets already resolve thread provider before
  // config.model_provider. Reuse that exact thread-summary atom, not its name,
  // the provider's display name, an auth flag, or a particular model slug.
  const providerReads = nodes(ast, node => node.type === "LogicalExpression" &&
    node.operator === "??" && node.left.type === "CallExpression" &&
    node.left.arguments.length === 2 && property(node.right) === "model_provider");
  if (hardBlockAtoms.length !== 1 || providerReads.length !== 1) {
    throw new Error("OpenAI quota atom or effective thread-provider lookup is ambiguous/missing");
  }
  const hardBlockExport = exportFor(ast, hardBlockAtoms[0]);
  const providerAtom = providerReads[0].left.arguments[0];
  let threadProviderImport = providerAtom?.type === "Identifier"
    ? importFor(ast, providerAtom.name) : null;
  // 26.1013 defines that thread-provider atom in this module and exports it.
  // Older bundles import it. Both names are the binding the composer already uses.
  if (!threadProviderImport && providerAtom?.type === "Identifier") {
    const exported = exportFor(ast, providerAtom.name);
    if (exported) threadProviderImport = { source: null, name: exported };
  }
  if (!hardBlockExport || !threadProviderImport) {
    throw new Error("OpenAI quota/thread-provider module bindings not found");
  }
  return { hardBlockExport, threadProviderImport };
}

function importedLocal(ast, source, exportedName) {
  for (const declaration of ast.body) {
    if (declaration.type !== "ImportDeclaration" || declaration.source.value !== source) continue;
    const specifier = declaration.specifiers.find(s => s.imported?.name === exportedName);
    if (specifier) return specifier.local.name;
  }
  return null;
}

function quotaAtoms(ast, source) {
  return new Set(nodes(ast, node => {
    const item = binding(node);
    if (item?.init?.type !== "CallExpression") return false;
    return item.init.arguments.some(arg => {
      if (arg.type !== "ArrowFunctionExpression") return false;
      const text = source.slice(arg.start, arg.end);
      return ["authMethod", "authenticatedAccountId", "rate_limit", "allowed",
        "windowMinutes", "resetsAt"].every(key => text.includes(key));
    });
  }).map(node => binding(node).name));
}

// 26.1021 moved the account-quota atom out of the composer bundle; the
// composer imports it from a sibling chunk. Report such atoms by export name.
function exportedQuotaAtoms(source) {
  const ast = parseModule(source);
  return [...quotaAtoms(ast, source)].map(name => exportFor(ast, name)).filter(Boolean);
}

function exportedCombinedQuotaAtoms(source, hardBlockSource, hardBlockExport) {
  const ast = parseModule(source);
  const localHardBlock = importedLocal(ast, hardBlockSource, hardBlockExport);
  if (!localHardBlock) return [];
  const localQuotas = quotaAtoms(ast, source);
  if (!localQuotas.size) return [];
  return nodes(ast, node => {
    const item = binding(node);
    if (item?.init?.type !== "CallExpression") return false;
    return item.init.arguments.some(arg => arg.type === "ArrowFunctionExpression" &&
      nodes(arg, child => child.type === "Identifier" && child.name === localHardBlock).length > 0 &&
      nodes(arg, child => child.type === "Identifier" && localQuotas.has(child.name)).length > 0);
  }).map(node => exportFor(ast, binding(node).name)).filter(Boolean);
}

function unique(items, label) {
  if (items.length !== 1) throw new Error(`${label} is ambiguous/missing (${items.length})`);
  return items[0];
}

function extractAtomReadCall(init, source) {
  if (init?.type !== "CallExpression") return null;
  if (init.arguments.length === 2) {
    return {
      atomNode: init.arguments[0],
      argNode: init.arguments[1],
      emit(atomExpr, argExpr) {
        return `(${source.slice(init.callee.start, init.callee.end)})(${atomExpr},${argExpr})`;
      },
    };
  }
  // 26.1209.41427+ splits atom-family selection from subscription:
  // `(0, a.L7)((0, i.WT)(atom, arg))`.
  if (
    init.arguments.length === 1 &&
    init.arguments[0]?.type === "CallExpression" &&
    init.arguments[0].arguments.length === 2
  ) {
    const inner = init.arguments[0];
    return {
      atomNode: inner.arguments[0],
      argNode: inner.arguments[1],
      emit(atomExpr, argExpr) {
        const outerCallee = source.slice(init.callee.start, init.callee.end);
        const innerCallee = source.slice(inner.callee.start, inner.callee.end);
        return `(${outerCallee})((${innerCallee})(${atomExpr},${argExpr}))`;
      },
    };
  }
  return null;
}

// This function is embedded into the frontend and must remain self-contained.
// A custom provider ID does not imply a custom endpoint: without base_url,
// ChatGPT authentication still defaults to chatgpt.com/backend-api/codex.
function hasExternalBaseUrl(provider) {
  if (typeof provider?.base_url !== "string" || !provider.base_url.trim()) return false;
  try {
    const endpoint = new URL(provider.base_url);
    if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") return false;
    const host = endpoint.hostname.toLowerCase().replace(/\.$/, "");
    if (!host) return false;
    return !["chatgpt.com", "chat.openai.com"].some(domain =>
      host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function patchSource(source, metadata, initialImport) {
  try {
    const updating = source.includes(MARKER);
    const ast = parseModule(source);
    const referenceKey = node => node?.type === "Identifier" ? node.name
      : node?.type === "MemberExpression" ? `${source.slice(node.object.start, node.object.end)}[${JSON.stringify(property(node))}]` : null;
    const hardBlockAtom = metadata.rspackReferences?.[0] ??
      importedLocal(ast, initialImport, metadata.hardBlockExport);
    let combinedQuotaAtom = metadata.rspackReferences?.[3] ?? null;
    for (const { source: from, name } of metadata.combinedQuotaImports ?? []) {
      const local = importedLocal(ast, from, name);
      if (local) combinedQuotaAtom = local;
    }
    let threadProviderAtom = metadata.rspackReferences?.[1] ??
      importedLocal(ast, metadata.threadProviderImport.source, metadata.threadProviderImport.name);
    // 26.1021's composer no longer imports the thread-provider atom, although
    // the module that exports it is still imported. Add it to that import.
    let providerImportEdit = null;
    if ((hardBlockAtom || combinedQuotaAtom) && !threadProviderAtom) {
      const declaration = ast.body.find(node => node.type === "ImportDeclaration" &&
        node.source.value === metadata.threadProviderImport.source &&
        node.specifiers.length > 0 && node.specifiers.every(s => s.type === "ImportSpecifier"));
      if (declaration && !source.includes(THREAD_PROVIDER_ATOM)) {
        const last = declaration.specifiers[declaration.specifiers.length - 1];
        threadProviderAtom = THREAD_PROVIDER_ATOM;
        providerImportEdit = {
          start: last.end,
          end: last.end,
          text: `,${metadata.threadProviderImport.name} as ${THREAD_PROVIDER_ATOM}`,
        };
      }
    }
    if ((!hardBlockAtom && !combinedQuotaAtom) || !threadProviderAtom) {
      throw new Error("Composer quota/provider imports not found");
    }
    if (!updating && [CUSTOM, PROVIDER, THREAD_PROVIDER, PROVIDER_CONFIG]
      .some(name => source.includes(name))) {
      throw new Error("Custom-provider patch binding already exists without its marker");
    }
    const nativeQuotaAtoms = quotaAtoms(ast, source);
    if (metadata.rspackReferences?.[2]) nativeQuotaAtoms.add(metadata.rspackReferences[2]);
    for (const { source: from, name } of metadata.quotaImports ?? []) {
      const local = importedLocal(ast, from, name);
      if (local) nativeQuotaAtoms.add(local);
    }
    const composer = unique(ast.body.filter(node => node.type === "FunctionDeclaration" &&
      nodes(node, child => property(child) === "submitDisabled", true).length > 0 &&
      nodes(node, child => property(child) === "resolvedConfig").length > 0),
    "Provider-aware composer");
    const ownNodes = nodes(composer, () => true, true);
    const memberReads = nodes(composer, node => unwrap(node)?.type === "MemberExpression");
    const declarations = ownNodes.filter(node => node.type === "VariableDeclarator");

    const configNames = new Set(memberReads.filter(node => property(node) === "resolvedConfig")
      .map(node => unwrap(node).object.name));
    const pendingNames = new Set(memberReads.filter(node => property(node) === "isConfigDataPending")
      .map(node => unwrap(node).object.name));
    const configMatches = [];
    for (const node of declarations) {
      if (node.init?.type !== "CallExpression") continue;
      if (node.id.type === "Identifier" && configNames.has(node.id.name) && pendingNames.has(node.id.name)) {
        configMatches.push({ decl: node, name: node.id.name });
      } else if (node.id.type === "ObjectPattern") {
        for (const prop of node.id.properties) {
          if (prop.type === "Property" && prop.value?.type === "Identifier" &&
              configNames.has(prop.value.name) && pendingNames.has(prop.value.name)) {
            configMatches.push({ decl: node, name: prop.value.name });
          }
        }
      }
    }
    const { decl: config, name: configVarName } = unique(configMatches, "Resolved composer config");
    const target = config.init.arguments[0];
    const targets = target?.type === "ObjectExpression" ? [target] : ownNodes
      .map(binding).filter(item => item?.name === target?.name && item.init?.type === "ObjectExpression")
      .map(item => item.init);
    const targetObject = unique(targets, "Composer config target");
    const conversation = targetObject.properties.find(prop => property(prop) === "conversationId")?.value;
    const host = targetObject.properties.find(prop => property(prop) === "hostId")?.value;
    if (conversation?.type !== "Identifier" || host?.type !== "Identifier") {
      throw new Error("Composer config target lacks conversation/host identifiers");
    }
    function resolveAlias(name) {
      const seen = new Set();
      while (!seen.has(name)) {
        seen.add(name);
        const alias = declarations.find(node => node.id.name === name && node.init?.type === "Identifier");
        if (!alias) break;
        name = alias.init.name;
      }
      return name;
    }
    const scopes = [...new Set(ownNodes.filter(node => property(node) === "kind" &&
      property(unwrap(node).object) === "value")
      .map(node => unwrap(unwrap(node).object).object.name))];
    const scope = unique(scopes, "Composer scope");

    // 26.1120+ subscribes to a single combined quota-reasons selector atom in
    // the composer and appends its string directly into submitDisabledReasons.
    const combinedGates = combinedQuotaAtom
      ? declarations
          .map(node => ({ node, call: extractAtomReadCall(node.init, source) }))
          .filter(({ call }) => call && referenceKey(call.atomNode) === combinedQuotaAtom)
      : [];

    let statement = null;
    let emitThreadProviderRead = null;
    const readEdits = [];

    if (combinedGates.length > 0) {
      const { node: combinedGate, call: combinedCall } = unique(
        combinedGates,
        "Combined quota-reasons gate",
      );
      if (resolveAlias(host.name) !== resolveAlias(combinedCall.argNode.name)) {
        throw new Error("Composer config and quota hosts differ");
      }
      emitThreadProviderRead = combinedCall.emit;
      const gateName = combinedGate.id.name;
      const gateReads = ownNodes.filter(node =>
        node.type === "Identifier" && node.name === gateName && node.start > combinedGate.end);
      if (gateReads.length === 0) {
        throw new Error(`No composer reads of combined quota gate ${gateName}`);
      }
      statement = unique(
        composer.body.body.filter(node => node.start <= gateReads[0].start && gateReads[0].end <= node.end),
        "Combined submit-reason statement",
      );
      if (gateReads.some(read => read.start < statement.start || read.end > statement.end)) {
        throw new Error(`Combined quota gate ${gateName} is read across multiple statements`);
      }
      if (!source.slice(statement.start, statement.end).includes(".filter(Boolean)")) {
        throw new Error("Combined submit-reason statement lacks .filter(Boolean)");
      }
      if (nodes(statement, node => node.type === "AssignmentExpression" && node.left === gateReads.find(r => r === node.left), true).length > 0) {
        throw new Error(`Combined quota gate ${gateName} is unexpectedly reassigned`);
      }
      for (const read of gateReads) {
        if (updating) {
          unique(nodes(statement, node => node.type === "LogicalExpression" &&
            node.operator === "&&" && node.left.type === "UnaryExpression" &&
            node.left.operator === "!" && node.left.argument.name === CUSTOM &&
            node.right === read, true), `Existing guard for ${gateName}`);
        } else {
          readEdits.push({ start: read.start, end: read.end, text: `(!${CUSTOM}&&${gateName})` });
        }
      }
    } else {
      const submitProps = ownNodes.filter(node => node.type === "Property" &&
        property(node) === "submitDisabled" && node.value.type === "Identifier" &&
        declarations.some(decl => decl.id.name === node.value.name && decl.init));
      // 26.1103..26.1111 stores each gate as `gate&&"reason-string"` and joins
      // them into submitDisabledReasons. Collect those reads without depending
      // on the labels: upstream renames them ("reserve-limit" vs "usage-limit").
      let disabled = null;
      let reasonReads = null;
      if (submitProps.length === 1) {
        disabled = unique(declarations.filter(node => node.id.name === submitProps[0].value.name && node.init),
          "Submit-disabled expression");
      } else if (submitProps.length === 0) {
        reasonReads = new Map();
        for (const node of ownNodes) {
          if (node.type !== "LogicalExpression" || node.operator !== "&&" ||
            node.right.type !== "Literal" || typeof node.right.value !== "string") continue;
          const left = node.left;
          const guarded = left.type === "LogicalExpression" && left.operator === "&&" &&
            left.left.type === "UnaryExpression" && left.left.operator === "!" &&
            left.left.argument?.name === CUSTOM && left.right.type === "Identifier";
          if (left.type !== "Identifier" && !guarded) continue;
          const name = guarded ? left.right.name : left.name;
          reasonReads.set(name, [...reasonReads.get(name) ?? [], node]);
        }
      } else {
        throw new Error(`Submit-disabled property is ambiguous/missing (${submitProps.length})`);
      }
      const referenced = disabled
        ? new Set(nodes(disabled.init, node => node.type === "Identifier").map(node => node.name))
        : new Set(reasonReads.keys());
      const { node: hardBlock, call: hardBlockCall } = unique(
        declarations
          .filter(node => referenced.has(node.id.name))
          .map(node => ({ node, call: extractAtomReadCall(node.init, source) }))
          .filter(({ call }) => call && referenceKey(call.atomNode) === hardBlockAtom),
        "Host quota gate",
      );
      const directAccountGate = declarations.filter(node => referenced.has(node.id.name) && node.init &&
        nodes(node.init, child => child.type === "CallExpression" && child.arguments.length === 1 &&
          nativeQuotaAtoms.has(referenceKey(child.arguments[0]))).length > 0);
      // 26.1013 reads the same account-quota atom through a host check:
      // X(host === "local" && quotaAtom). Keep the direct call when it exists.
      const indirectAccountGate = declarations.filter(node => referenced.has(node.id.name) && node.init &&
        nodes(node.init, child => nativeQuotaAtoms.has(referenceKey(child))).length > 0);
      const baseBlock = unique(directAccountGate.length ? directAccountGate : indirectAccountGate,
        "Account quota gate");
      if (resolveAlias(host.name) !== resolveAlias(hardBlockCall.argNode.name)) {
        throw new Error("Composer config and quota hosts differ");
      }
      emitThreadProviderRead = hardBlockCall.emit;
      const gateRoots = disabled
        ? [hardBlock, baseBlock].map(gate => ({ gate, root: disabled.init }))
        : [hardBlock, baseBlock].map(gate => ({
            gate,
            root: unique(reasonReads.get(gate.id.name) ?? [], `Submit reason for ${gate.id.name}`),
          }));
      const firstRead = disabled ? null
        : gateRoots.map(item => item.root).sort((a, b) => a.start - b.start)[0];
      statement = disabled
        ? unique(composer.body.body.filter(node => node.type === "VariableDeclaration" &&
            node.declarations.includes(disabled)), "Submit-disabled declaration")
        : unique(composer.body.body.filter(node => node.start <= firstRead.start &&
            firstRead.end <= node.end), "Submit-reason declaration");
      for (const { gate, root } of gateRoots) {
        const read = unique(nodes(root, node => node.type === "Identifier" &&
          node.name === gate.id.name), `Submit read of ${gate.id.name}`);
        if (updating) {
          unique(nodes(root, node => node.type === "LogicalExpression" &&
            node.operator === "&&" && node.left.type === "UnaryExpression" &&
            node.left.operator === "!" && node.left.argument.name === CUSTOM &&
            node.right === read), `Existing guard for ${gate.id.name}`);
        } else {
          readEdits.push({ start: read.start, end: read.end, text: `(!${CUSTOM}&&${gate.id.name})` });
        }
      }
    }

    if (config.end > statement.start) throw new Error("Composer config is resolved after submission gating");
    // Verify that the module-scope threadProviderAtom reference is not shadowed
    // by any local variable or parameter declared inside the composer component
    // (for example, `let t, n` shadowing Rspack's `n` require parameter).
    const composerLocals = new Set();
    for (const p of composer.params ?? []) {
      if (p.type === "Identifier") composerLocals.add(p.name);
    }
    for (const node of ownNodes) {
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") {
        composerLocals.add(node.id.name);
      } else if (node.type === "ObjectPattern") {
        for (const prop of node.properties) {
          if (prop.value?.type === "Identifier") composerLocals.add(prop.value.name);
        }
      } else if (node.type === "FunctionDeclaration" && node !== composer && node.id?.type === "Identifier") {
        composerLocals.add(node.id.name);
      }
    }
    const atomExprAst = parseModule(`(${threadProviderAtom});`).body[0].expression;
    let atomRootNode = atomExprAst;
    while (atomRootNode?.type === "MemberExpression" || atomRootNode?.type === "CallExpression") {
      atomRootNode = atomRootNode.type === "MemberExpression" ? atomRootNode.object : atomRootNode.callee;
    }
    if (atomRootNode?.type === "Identifier" && composerLocals.has(atomRootNode.name)) {
      throw new Error(
        `Thread-provider reference "${threadProviderAtom}" is shadowed by local "${atomRootNode.name}" inside composer`,
      );
    }
    const guard = `${MARKER}\nconst ${THREAD_PROVIDER}=${emitThreadProviderRead(threadProviderAtom, conversation.name)},` +
      `${PROVIDER}=${THREAD_PROVIDER}??(${configVarName}.isConfigDataPending?null:${configVarName}.resolvedConfig?.model_provider),` +
      `${PROVIDER_CONFIG}=${configVarName}.isConfigDataPending?null:${configVarName}.resolvedConfig?.model_providers?.[${PROVIDER}],` +
      `${CUSTOM}=(${scope}.value.kind===\`local\`||${scope}.value.kind===\`new\`&&!${scope}.value.cloudThreadPrototype)` +
      `&&typeof ${PROVIDER}===\`string\`&&${PROVIDER}.trim().length>0&&${PROVIDER}!==\`openai\`` +
      `&&(${hasExternalBaseUrl.toString()})(${PROVIDER_CONFIG});`;
    const edits = [...(providerImportEdit ? [providerImportEdit] : []), ...readEdits];
    if (updating) {
      // Upgrade the previous provider-ID-only guard as well as fresh sources.
      // Keep the existing hook and quota-gate reads in their original positions.
      const oldGuard = unique(composer.body.body.filter(node => node.type === "VariableDeclaration" &&
        node.declarations.some(decl => decl.id.name === CUSTOM)), "Existing provider guard");
      const oldNames = oldGuard.declarations.map(decl => decl.id.name).join(",");
      if (oldGuard.kind !== "const" || ![
        [THREAD_PROVIDER, PROVIDER, CUSTOM].join(","),
        [THREAD_PROVIDER, PROVIDER, PROVIDER_CONFIG, CUSTOM].join(","),
      ].includes(oldNames) || oldGuard.end > statement.start ||
        source.slice(oldGuard.end, statement.start).trim()) {
        throw new Error("Existing provider guard structure changed");
      }
      const markerStart = source.lastIndexOf(MARKER, oldGuard.start);
      if (markerStart < 0 || source.slice(markerStart + MARKER.length, oldGuard.start).trim()) {
        throw new Error("Existing provider guard marker is misplaced");
      }
      edits.push({ start: markerStart, end: oldGuard.end, text: guard });
    } else {
      edits.push({ start: statement.start, end: statement.start, text: guard });
    }
    let code = source;
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
    }
    parseModule(code);
    if (code === source) return { status: "already", code: source };
    return { status: "patched", code, changes: [
      "resolve the effective provider from the saved thread, then the current host/workspace config",
      "ignore OpenAI submission quota gates only for explicit non-ChatGPT custom endpoints",
    ] };
  } catch (error) {
    return { status: "error", code: source, reason: error.message };
  }
}

function resolvePlatforms(platform) {
  if (platform === "unix") return ["mac-arm64", "mac-x64"];
  if (platform) return [platform];
  return ["mac-arm64", "mac-x64", "win"];
}

function writeAtomic(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

function main() {
  const args = process.argv.slice(2);
  const platform = args.find(arg => PLATFORMS.includes(arg));
  const check = args.includes("--check");
  const directories = resolvePlatforms(platform)
    .map(plat => ({ platform: plat, path: path.join(SRC_DIR, plat, "_asar", "webview", "assets") }))
    .filter(dir => fs.existsSync(dir.path));
  const legacy = path.join(SRC_DIR, "webview", "assets");
  if (!directories.length && fs.existsSync(legacy)) directories.push({ platform: "legacy", path: legacy });
  let patched = 0;
  let failed = 0;
  for (const directory of directories) {
    try {
      const files = listJavaScriptFiles(directory.path).map(filePath => ({
        name: path.relative(directory.path, filePath).split(path.sep).join("/"),
        source: fs.readFileSync(filePath, "utf8"),
      }));
      if (files.some(file => /\bexport\s+(?:const|let|var)\s+__webpack_modules__\s*=/.test(file.source))) {
        const { patchRspackFiles } = require("./patch-provider-quota-rspack");
        const result = patchRspackFiles(files, { patchSource, quotaAtoms });
        for (const change of result.changes) console.log(`    * ${change}`);
        for (const { file, code } of result.outputs) {
          const filePath = path.join(directory.path, ...file.name.split("/"));
          console.log(`  [${directory.platform}] ${relPath(filePath)}`);
          if (check) console.log("    [?] dry-run; no file written");
          else { writeAtomic(filePath, code); patched++; }
        }
        console.log(`    [ok] ${result.copies} Rspack composer copies ${result.outputs.length ? "matched" : "already patched"}`);
        continue;
      }
      const candidates = [];
      const diagnostics = [];
      for (const file of files.filter(file => file.source.includes("hardBlocked") &&
        file.source.includes("model_provider") && file.source.includes("additional_rate_limits"))) {
        try { candidates.push({ file, metadata: getQuotaMetadata(file.source) }); }
        catch (error) { diagnostics.push(`${file.name}: ${error.message}`); }
      }
      if (!candidates.length) throw new Error(`OpenAI quota metadata not found; ${diagnostics.join("; ")}`);
      const { file: initial, metadata } = unique(candidates, "OpenAI quota metadata bundle");
      if (!metadata.threadProviderImport.source) {
        metadata.threadProviderImport.source = `./${initial.name}`;
      }
      const primary = unique(files.filter(file => file.name !== initial.name &&
        file.source.includes("submitDisabled") &&
        file.source.includes("resolvedConfig") && file.source.includes("isConfigDataPending") &&
        (file.source.includes(`./${initial.name}`) || file.source.includes("submitDisabledReasons"))),
      "Composer bundle");
      metadata.quotaImports = [];
      metadata.combinedQuotaImports = [];
      for (const file of files) {
        if (file.name === primary.name || !primary.source.includes(`"./${file.name}"`)) continue;
        if (!["authenticatedAccountId", "windowMinutes", "resetsAt"].every(key => file.source.includes(key))) continue;
        for (const name of exportedQuotaAtoms(file.source)) {
          metadata.quotaImports.push({ source: `./${file.name}`, name });
        }
        for (const name of exportedCombinedQuotaAtoms(file.source, `./${initial.name}`, metadata.hardBlockExport)) {
          metadata.combinedQuotaImports.push({ source: `./${file.name}`, name });
        }
      }
      const result = patchSource(primary.source, metadata, `./${initial.name}`);
      if (result.status === "error") throw new Error(result.reason);
      const filePath = path.join(directory.path, primary.name);
      console.log(`  [${directory.platform}] ${relPath(filePath)}`);
      if (result.status === "already") {
        console.log("    [ok] Custom-provider quota patch already applied");
      } else {
        for (const change of result.changes) console.log(`    * ${change}`);
        if (!check) { writeAtomic(filePath, result.code); patched++; }
        else console.log("    [?] dry-run; no file written");
      }
    } catch (error) {
      console.error(`  [x] ${directory.platform}: ${error.message}`);
      failed++;
    }
  }
  if (!directories.length) {
    if (platform) {
      console.error(`  [x] No extracted frontend bundles found under ${platform}/_asar/webview/assets`);
      process.exitCode = 1;
    } else {
      console.log("  [skip] No extracted frontend bundles found");
    }
  } else if (failed) {
    console.error(`  [x] ${failed} platform(s) failed`);
  } else {
    console.log(`  [ok] ${patched} bundle(s) patched`);
  }
  if (failed) process.exitCode = 1;
}

if (require.main === module) main();
module.exports = { MARKER, getQuotaMetadata, patchSource, quotaAtoms };
