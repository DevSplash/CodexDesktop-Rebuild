#!/usr/bin/env node
/**
 * Post-build patch: when Reserve is available, keep the compact effort slider
 * and let its effort control open the normal model list. That list keeps every
 * ordinary model and adds a separate gpt-reserve row. Upstream instead
 * replaces the picker with one Reserve row and sends that hidden selector for
 * every selection.
 *
 * Also keeps the gpt-reserve quota row visible under the remaining-usage menu
 * even when the current session model is an ordinary model. Upstream filters
 * additional rate limits to the selected model only.
 *
 * The bundle is minified and variable names change between releases, so this
 * patch intentionally matches the surrounding expression shape instead of
 * relying on a particular generated name.
 *
 * Usage:
 *   node scripts/patch-luna-reserve.js [mac-arm64|mac-x64|win]
 *   node scripts/patch-luna-reserve.js --check
 */
const fs = require("fs");
const path = require("path");
const { parse } = require("acorn");
const { relPath, SRC_DIR, listJavaScriptFiles } = require("./patch-util");

const IDENT = "[A-Za-z_$][A-Za-z0-9_$]*";
const MARKER = "/* Codex Luna Reserve picker patch */";
const CORE_MARKER = "/* Codex Luna Reserve core patch */";
const USAGE_MARKER = "/* Codex Luna Reserve usage patch */";
// Keep these names deliberately descriptive and stable. They are shared by
// the model-settings hook and the request/default-model paths in app-initial.
const CORE_SELECTION = "__codexLunaReserveSelectionByHost";
const CORE_MANUAL_SELECTION = "__codexLunaReserveManualSelectionByHost";
const PLATFORMS = ["mac-arm64", "mac-x64", "win", "unix"];
const BACKTICK = String.fromCharCode(96);
// 26.1103 exports the reserve wire id and reads it back as `G.qz` instead of
// inlining the `gpt-reserve` literal. Member expressions have to be tried
// before a bare identifier, or the identifier alternative consumes `G`.
const MEMBER_EXPR = `${IDENT}(?:\\.${IDENT})+`;
const ATOM_EXPR = `(?:${MEMBER_EXPR}|${IDENT})`;
const SELECTOR_EXPR =
  `(?:${MEMBER_EXPR}|${IDENT}|${BACKTICK}[^${BACKTICK}]*${BACKTICK}|"[^"]*"|'[^']*')`;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\[\]\\]/g, "\\$&");
}

function hasMoonGlyph(text) {
  return text.includes("🌙") || /\\u\{1f319\}|\\ud83c\\udf19/i.test(text);
}

function replaceMatch(source, match, replacement) {
  return source.slice(0, match.index) + replacement + source.slice(match.index + match[0].length);
}

function execAfter(source, regex, start) {
  const match = regex.exec(source.slice(start));
  if (!match) return null;
  match.index += start;
  return match;
}

function currentGateRegex() {
  return new RegExp(
    `(${IDENT})=(${IDENT})&&\\((${IDENT})\\|\\|(${IDENT})===(${SELECTOR_EXPR})\\)`,
    "g",
  );
}

function hasPickerContext(source) {
  return source.includes("modelsForPicker") || source.includes("additionalAvailableModels");
}

function hasReservePickerCandidate(source) {
  if (source.includes(MARKER) || source.includes("modelsForPicker")) return true;
  if (!source.includes("additionalAvailableModels")) return false;
  // Use the same context-checked lookups as the patchers. A bare shape test
  // also matched unrelated code such as `Pn=T&&(On||Ge===`home`)` in
  // composer-content (26.1021), which then failed as "no supported patch shape".
  return findCurrentGate(source) != null || findLegacyCollapse(source) != null;
}

function nearbyHasPicker(source, selector) {
  if (source.includes("modelsForPicker")) return true;
  // A member selector such as `G.qz` is only the reserve gate when the picker
  // catalog is here. `additionalAvailableModels` alone also sits next to
  // unrelated `a===b.c` expressions.
  if (String(selector).includes(".")) return false;
  return source.includes("additionalAvailableModels");
}

function findCurrentGate(source) {
  const gateRe = currentGateRegex();
  let gate;
  while ((gate = gateRe.exec(source))) {
    const nearby = source.slice(gate.index, gate.index + 60000);
    if (nearbyHasPicker(nearby, gate[5])) return gate;
  }
  return null;
}

function legacyCollapseRegex() {
  return new RegExp(
    `(${IDENT})&&\\((${IDENT})=(${IDENT})==null\\?\\[\\]:\\[\\{\\.\\.\\.(${IDENT}),model:(${IDENT})\\}\\]\\)`,
    "g",
  );
}

function reserveListInsertion(listVar, reserveRowVar, reserveSelector) {
  // Keep the catalog row that supplied the Reserve display metadata. Insert the
  // wire-model copy immediately after that row so the two stay adjacent. Tag the
  // synthetic row directly so downstream menu modules never need to reference
  // caller-module bindings such as `G.qz` across Rspack module boundaries.
  return `${listVar}=(${listVar}??[]).filter(e=>e.model!==${reserveSelector}),${reserveRowVar}!=null&&${listVar}.splice(${listVar}.includes(${reserveRowVar})?${listVar}.indexOf(${reserveRowVar})+1:${listVar}.length,0,{...${reserveRowVar},model:${reserveSelector},__codexLunaReserve:!0})`;
}

function findLegacyCollapse(source) {
  const collapseRe = legacyCollapseRegex();
  let collapse;
  while ((collapse = collapseRe.exec(source))) {
    if (collapse[3] !== collapse[4]) continue;
    const nearby = source.slice(Math.max(0, collapse.index - 4000), collapse.index + 50000);
    if (hasPickerContext(nearby)) return collapse;
  }
  return null;
}

function patchCurrent(source) {
  const gate = findCurrentGate(source);
  if (!gate) return null;

  const [, forceVar, restrictedVar, reserveActiveVar, selectedVar, reserveSelector] = gate;

  let code = source;
  const changes = [];

  const gateMatch = new RegExp(
    `${escapeRegExp(forceVar)}=${escapeRegExp(restrictedVar)}&&\\(${escapeRegExp(
      reserveActiveVar,
    )}\\|\\|${escapeRegExp(selectedVar)}===${escapeRegExp(reserveSelector)}\\)`,
  ).exec(code);
  if (!gateMatch) return { detected: true, ok: false, reason: "force gate disappeared" };
  code = replaceMatch(
    code,
    gateMatch,
    `${forceVar}=${restrictedVar}&&${selectedVar}===${reserveSelector}`,
  );
  changes.push("stop forcing reserve mode when Reserve is merely available");

  const reserveIdsRe = new RegExp(
    `(${IDENT})=${escapeRegExp(forceVar)}\\?\\[(${ATOM_EXPR}),(${ATOM_EXPR})\\]:\\[\\]`,
    "g",
  );
  const reserveIds = reserveIdsRe.exec(code.slice(gate.index));
  if (!reserveIds) {
    return { detected: true, ok: false, reason: "reserve id list not found" };
  }
  const reserveIdsAbsolute = {
    index: gate.index + reserveIds.index,
    0: reserveIds[0],
    1: reserveIds[1],
    2: reserveIds[2],
    3: reserveIds[3],
  };
  code = replaceMatch(
    code,
    reserveIdsAbsolute,
    `${reserveIds[1]}=(${forceVar}||${reserveActiveVar})?[${reserveIds[2]},${reserveIds[3]}]:[]`,
  );
  changes.push("keep reserve entries in the model query while Reserve is active");

  // `forceVar` is the selected-Reserve state after the gate rewrite. The
  // availability flag only controls whether the Reserve row is present; it
  // must not switch the active model's reasoning options by itself.
  const modeExpr = forceVar;

  const collapseRe = new RegExp(
    `(${IDENT})=${escapeRegExp(restrictedVar)}\\?(${IDENT})\\?\\.filter\\((${IDENT})\\):\\2;${escapeRegExp(
      reserveActiveVar,
    )}&&\\(\\1=(?:null==)?(${IDENT})(?:==null)?\\?\\[\\]:\\[\\4\\]\\)`,
    "g",
  );
  const collapse = collapseRe.exec(code.slice(gate.index));
  if (!collapse) {
    return { detected: true, ok: false, reason: "reserve-only model list not found" };
  }
  const collapseAbsolute = {
    index: gate.index + collapse.index,
    0: collapse[0],
    1: collapse[1],
    2: collapse[2],
    3: collapse[3],
    4: collapse[4],
  };
  const listVar = collapse[1];
  const catalogVar = collapse[2];
  const filterVar = collapse[3];
  const reserveRowVar = collapse[4];
  // The upstream assignment below is the actual collapse point: it replaces
  // the normal catalog with `[reserveRow]`. Keep that catalog and append the
  // row instead, so provider-backed entries retain their original metadata.
  code = replaceMatch(
    code,
    collapseAbsolute,
    `${listVar}=${restrictedVar}?${catalogVar}?.filter(${filterVar}):${catalogVar};${reserveActiveVar}&&(${reserveListInsertion(listVar, reserveRowVar, reserveSelector)})`,
  );
  changes.push("preserve normal models and append the reserve row");

  // The upstream `Te` value is the display model used while the hidden
  // Reserve selector is active. Give the synthetic row its own wire model so
  // the ordinary Luna entry remains selectable and keeps its own settings.
  const selectedDisplayRe = new RegExp(
    `(${IDENT})=${escapeRegExp(forceVar)}\\?${escapeRegExp(
      reserveRowVar,
    )}\\?\\.model\\?\\?(${IDENT}):(${IDENT})`,
  );
  const selectedDisplay = selectedDisplayRe.exec(code.slice(gate.index));
  if (!selectedDisplay) {
    return { detected: true, ok: false, reason: "selected display model expression not found" };
  }
  const selectedDisplayAbsolute = {
    index: gate.index + selectedDisplay.index,
    0: selectedDisplay[0],
  };
  code = replaceMatch(
    code,
    selectedDisplayAbsolute,
    `${selectedDisplay[1]}=${forceVar}&&${selectedDisplay[3]}===${reserveSelector}?${reserveSelector}:${forceVar}?${reserveRowVar}?.model??${selectedDisplay[2]}:${selectedDisplay[3]}`,
  );
  changes.push("keep the synthetic Reserve row distinct from normal Luna");

  const reserveOnlyBranchRe = new RegExp(
    `${escapeRegExp(reserveActiveVar)}\\?(${IDENT})=(${IDENT})\\.map\\((${IDENT})\\):`,
    "g",
  );
  const reserveOnlyBranch = reserveOnlyBranchRe.exec(code.slice(gate.index));
  let branchAbsolute = reserveOnlyBranch
    ? { index: gate.index + reserveOnlyBranch.index, 0: reserveOnlyBranch[0] }
    : null;
  if (!branchAbsolute) {
    // 26.1209.41427+ emits an `if(reserveActive){...list=rows.map(fn)}else ` block
    // instead of a ternary expression.
    const blockStartRe = new RegExp(`if\\(${escapeRegExp(reserveActiveVar)}\\)\\{`, "g");
    let blockStart;
    while ((blockStart = blockStartRe.exec(code.slice(gate.index)))) {
      const absStart = gate.index + blockStart.index;
      let pos = absStart + blockStart[0].length;
      let depth = 1;
      let quote = null;
      while (pos < code.length && depth > 0) {
        const ch = code[pos];
        if (quote) {
          if (ch === "\\") pos++;
          else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'" || ch === BACKTICK) {
          quote = ch;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
        }
        pos++;
      }
      if (depth !== 0) continue;
      const tail = code.slice(pos, pos + 12);
      const elseMatch = /^else(?:\s+|(?=[a-zA-Z_$]))/.exec(tail);
      if (!elseMatch) continue;
      const body = code.slice(absStart, pos);
      if (body.includes(".map(") && body.includes("powerSettingIndex")) {
        const fullEnd = pos + elseMatch[0].length;
        branchAbsolute = { index: absStart, 0: code.slice(absStart, fullEnd) };
        break;
      }
    }
  }
  if (!branchAbsolute) {
    return { detected: true, ok: false, reason: "reserve-only option branch not found" };
  }
  // This branch replaces the reasoning slider with one stop per catalog row.
  // Upstream only did that after collapsing the catalog to the Reserve model.
  // The expanded catalog must keep the normal per-model slider instead.
  code = replaceMatch(code, branchAbsolute, "");
  changes.push("keep the normal reasoning slider for Reserve and ordinary models");

  const translateRe = new RegExp(
    `function\\s+(${IDENT})\\(e\\)\\{return\\s*${escapeRegExp(
      reserveActiveVar,
    )}\\s*&&\\s*e===(${ATOM_EXPR})\\?(${ATOM_EXPR}):e\\}`,
    "g",
  );
  const translate = execAfter(code, translateRe, gate.index);
  if (!translate) {
    return { detected: true, ok: false, reason: "reserve model translation function not found" };
  }
  const translateReplacement = `function ${translate[1]}(e){return e}`;
  code = replaceMatch(code, translate, translateReplacement);
  changes.push("pass the synthetic Reserve wire model without remapping normal Luna");

  // The same flag also controls labels, service-tier controls, and the
  // experiment path. Those controls must follow the selected model (q), not
  // merely the availability of the reserve fallback (pe).
  const modeReplacements = [
    {
      re: new RegExp(`skipExperimentExposure:${escapeRegExp(reserveActiveVar)}\\|\\|`, "g"),
      replacement: `skipExperimentExposure:(${modeExpr})||`,
      label: "scope reserve-only picker behavior to the selected model",
    },
    {
      re: new RegExp(
        `!(${IDENT})&&((?:${IDENT}==null&&)?)!${escapeRegExp(reserveActiveVar)}&&(${IDENT})!=null&&|!${escapeRegExp(reserveActiveVar)}&&null!=(${IDENT})&&(?!${IDENT}\\.availableOptions)`,
        "g",
      ),
      replacement: (_match, left, priorCheck, right, nullId) =>
        nullId
          ? `!(${modeExpr})&&null!=${nullId}&&`
          : `!${left}&&${priorCheck}!(${modeExpr})&&${right}!=null&&`,
      label: "restore service-tier indication for non-reserve selections",
    },
    {
      re: new RegExp(
        // 26.1021 dropped the middle `!x&&` term. 26.1103 writes the null
        // check as `null!=oa` instead of `oa!=null`.
        `!${escapeRegExp(reserveActiveVar)}&&(?:!(${IDENT})&&)?(null!=)?(${IDENT})(!=null)?&&(${IDENT})\\.availableOptions\\.length>1`,
        "g",
      ),
      replacement: (_match, left, nullPrefix, middle, nullCheck, right) =>
        `!(${modeExpr})&&${left ? `!${left}&&` : ""}${nullPrefix ?? ""}${middle}${nullCheck ?? ""}&&${right}.availableOptions.length>1`,
      label: "restore service-tier choices for non-reserve selections",
    },
    {
      re: new RegExp(
        `openLabel:((?:${IDENT}\\?\\?\\()?[^?]{0,180}?)(?:&&!${escapeRegExp(reserveActiveVar)}\\?|\\|\\|${escapeRegExp(reserveActiveVar)}\\?)`,
        "g",
      ),
      replacement: (match, prefix) =>
        match.includes(`||${reserveActiveVar}?`)
          ? `openLabel:${prefix}||(${modeExpr})?`
          : `openLabel:${prefix}&&!(${modeExpr})?`,
      label: "restore the normal effort label for non-reserve selections",
    },
    {
      re: new RegExp(`selectedLabel:((?:${IDENT}\\?\\?\\()?)${escapeRegExp(reserveActiveVar)}\\?`, "g"),
      replacement: (_match, prefix) => `selectedLabel:${prefix}(${modeExpr})?`,
      label: "show the selected model label instead of always showing Luna",
    },
    {
      re: new RegExp(
        // 26.1013 writes the extra guard as `ident==null&&`. 26.1103 writes
        // the closed-trigger moon as `!n7&&null==oo&&reserve?`.
        `!(${IDENT})&&((?:(?:${IDENT}==null|null==${IDENT})&&)?)(${escapeRegExp(reserveActiveVar)})\\?`,
        "g",
      ),
      replacement: (_match, left, priorCheck) => `!${left}&&${priorCheck}(${modeExpr})?`,
      label: "show the Luna marker only when Luna is selected",
    },
    {
      // 26.1120 hoists the displayName ternary into a local before the JSX cache check.
      re: new RegExp(
        `displayName:${escapeRegExp(reserveActiveVar)}\\?(${IDENT})\\?\\.displayName:|((?:let\\s+|[;,])${IDENT}=)${escapeRegExp(reserveActiveVar)}\\?(${IDENT})\\?\\.displayName:(${IDENT}\\?\\.displayName)`,
        "g",
      ),
      replacement: (_match, inlineDisplay, declPrefix, hoistedReserve, hoistedNormal) =>
        inlineDisplay
          ? `displayName:(${modeExpr})?${inlineDisplay}?.displayName:`
          : `${declPrefix}(${modeExpr})?${hoistedReserve}?.displayName:${hoistedNormal}`,
      label: "use the selected model name in the compact trigger",
    },
  ];

  for (const { re, replacement, label } of modeReplacements) {
    const match = execAfter(code, re, gate.index);
    if (!match) {
      // 26.1103 draws the moon inside selectedLabel, which the previous
      // replacement already limits to the selected Reserve model.
      if (label === "show the Luna marker only when Luna is selected" &&
          code.includes(`selectedLabel:(${modeExpr})?`) && hasMoonGlyph(code)) {
        changes.push("keep the Reserve icon on the selected Reserve label");
        continue;
      }
      return { detected: true, ok: false, reason: `mode-specific expression not found: ${label}` };
    }
    code = replaceMatch(
      code,
      match,
      typeof replacement === "function" ? replacement(...match) : replacement,
    );
    changes.push(label);
  }

  // The Reserve upsell is the compact slider's footer. Both views stay mounted,
  // and the model list is an absolutely positioned track, so a visible footer
  // paints over that list. Hide it only while the list is open. The React
  // compiler caches this element by footer identity; the view has to be part
  // of that cache key or switching views reuses the previous element.
  const menuFooterRe = new RegExp(
    `let (${IDENT});t\\[(\\d+)\\]===(${IDENT})\\?\\1=t\\[(\\d+)\\]:\\(\\1=\\3==null\\?null:\\(0,(${IDENT})\\.jsx\\)\\(${escapeRegExp(
      BACKTICK,
    )}div${escapeRegExp(BACKTICK)},\\{className:(${IDENT})\\.MenuFooter,children:\\3\\}\\),t\\[\\2\\]=\\3,t\\[\\4\\]=\\1\\)`,
  );
  const menuFooter = menuFooterRe.exec(code);
  if (menuFooter) {
    const footerFunctionStart = code.lastIndexOf("function ", menuFooter.index);
    const footerFunctionPrefix = code.slice(footerFunctionStart, menuFooter.index);
    const menuView = new RegExp(`(?:^|[,{])menuView:(${IDENT})(?=[,}])`).exec(footerFunctionPrefix);
    const advancedView = menuView
      ? new RegExp(
          `[;,](${IDENT})=${escapeRegExp(menuView[1])}===${escapeRegExp(BACKTICK)}advanced${escapeRegExp(BACKTICK)}`,
        ).exec(footerFunctionPrefix)
      : null;
    if (!advancedView) {
      return { detected: true, ok: false, reason: "model picker advanced-view state not found" };
    }
    const [, footerResult, footerSlot, footerValue, footerCacheSlot, footerRuntime, footerStyle] = menuFooter;
    const advancedVar = advancedView[1];
    code = replaceMatch(
      code,
      menuFooter,
      `let ${footerResult};t[${footerSlot}]?.[0]===${footerValue}&&t[${footerSlot}]?.[1]===${advancedVar}?${footerResult}=t[${footerCacheSlot}]:(${footerResult}=${footerValue}==null||${advancedVar}?null:(0,${footerRuntime}.jsx)(${BACKTICK}div${BACKTICK},{className:${footerStyle}.MenuFooter,children:${footerValue}}),t[${footerSlot}]=[${footerValue},${advancedVar}],t[${footerCacheSlot}]=${footerResult})`,
    );
    changes.push("hide the Reserve upsell footer while the normal model list is open");
  } else {
    // 26.1103 renders the upsell as a component while Reserve is active and
    // caches it without the menu view. Hide it on the advanced (model list)
    // view and store that view in the existing cache slot.
    const componentFooterRe = new RegExp(
      `(${IDENT})\\[(\\d+)\\]!==${escapeRegExp(reserveActiveVar)}\\|\\|\\1\\[(\\d+)\\]!==(${IDENT})\\?\\((${IDENT})=${escapeRegExp(reserveActiveVar)}\\?\\(0,(${IDENT})\\.jsx\\)\\((${ATOM_EXPR}),\\{hostId:\\4\\}\\):void 0,\\1\\[\\2\\]=${escapeRegExp(reserveActiveVar)},\\1\\[\\3\\]=\\4,\\1\\[(\\d+)\\]=\\5\\):\\5=\\1\\[\\8\\]`,
    );
    const componentFooter = componentFooterRe.exec(code);
    if (componentFooter) {
      const view = new RegExp(`menuFooter:${componentFooter[5]},menuView:(${IDENT})`).exec(
        code.slice(componentFooter.index, componentFooter.index + 8000),
      );
      if (!view) {
        return { detected: true, ok: false, reason: "model picker advanced-view state not found" };
      }
      const [, cache, activeSlot, hostSlot, host, result, runtime, component, valueSlot] = componentFooter;
      const viewVar = view[1];
      code = replaceMatch(
        code,
        componentFooter,
        `${cache}[${activeSlot}]!==${reserveActiveVar}||${cache}[${hostSlot}]!==${host}||${cache}[${valueSlot}]?.[1]!==${viewVar}?(${result}=${reserveActiveVar}&&${viewVar}!==${BACKTICK}advanced${BACKTICK}?(0,${runtime}.jsx)(${component},{hostId:${host}}):void 0,${cache}[${activeSlot}]=${reserveActiveVar},${cache}[${hostSlot}]=${host},${cache}[${valueSlot}]=[${result},${viewVar}]):${result}=${cache}[${valueSlot}][0]`,
      );
      changes.push("hide the Reserve upsell footer while the normal model list is open");
    } else {
      // 26.1209.41427+ inlines the upsell footer directly in the props object
      // adjacent to `menuView:<viewVar>`.
      const inlineFooterRe = new RegExp(
        `menuFooter:${escapeRegExp(reserveActiveVar)}\\?\\(0,(${IDENT})\\.jsx\\)\\((${ATOM_EXPR}),\\{hostId:(${IDENT})\\}\\):void 0,menuView:(${IDENT})`,
      );
      const inlineFooter = inlineFooterRe.exec(code);
      if (!inlineFooter) {
        return { detected: true, ok: false, reason: "model picker footer layout hook not found" };
      }
      const [, runtime, component, host, viewVar] = inlineFooter;
      code = replaceMatch(
        code,
        inlineFooter,
        `menuFooter:${reserveActiveVar}&&${viewVar}!==${BACKTICK}advanced${BACKTICK}?(0,${runtime}.jsx)(${component},{hostId:${host}}):void 0,menuView:${viewVar}`,
      );
      changes.push("hide the Reserve upsell footer while the normal model list is open");
    }
  }

  // Opening the menu stays on the compact slider. The effort control is what
  // enters the model list. Upstream disables that control whenever the upsell
  // footer exists, which is exactly the Reserve-available state.
  const effortToggleRe = new RegExp(
    `(let\\s+|[;,])(${IDENT})=(${IDENT})\\|\\|(?:null!=)?(${IDENT})(?:!=null)?(?=[,;])`,
    "g",
  );
  const effortToggles = [];
  let effortToggle;
  while ((effortToggle = effortToggleRe.exec(code))) {
    const nearby = code.slice(effortToggle.index, effortToggle.index + 5000);
    if (!nearby.includes(`modelSelectionDisabled:${effortToggle[2]}`) ||
        !nearby.includes(`menuFooter:${effortToggle[4]}`)) {
      continue;
    }
    effortToggles.push(effortToggle);
  }
  for (const toggle of [...effortToggles].reverse()) {
    code = replaceMatch(code, toggle, `${toggle[1]}${toggle[2]}=${toggle[3]}`);
  }

  // Inline JSX builds (both older Vite and 26.1120+ Rspack) write
  // `modelSelectionDisabled: disabled || null != footer` (or `footer != null`)
  // directly on the compact/popover menu props.
  const inlineToggleRe = new RegExp(
    `modelSelectionDisabled:(${IDENT})\\|\\|(?:null!=)?(${IDENT})(?:!=null)?(?=[,}])`,
    "g",
  );
  const inlineToggles = [];
  let inlineToggle;
  while ((inlineToggle = inlineToggleRe.exec(code))) {
    const nearby = code.slice(Math.max(0, inlineToggle.index - 700), inlineToggle.index + 200);
    if (!nearby.includes(`menuFooter:${inlineToggle[2]}`)) continue;
    inlineToggles.push(inlineToggle);
  }

  if (effortToggles.length === 0 && inlineToggles.length === 0) {
    return {
      detected: true,
      ok: false,
      reason: "model picker effort-toggle disable hook not found",
    };
  }

  for (const toggle of [...inlineToggles].reverse()) {
    code = replaceMatch(code, toggle, `modelSelectionDisabled:${toggle[1]}`);
  }
  changes.push("keep the effort control able to open the model list while Reserve is available");

  const moonRe = new RegExp(
    `\\(0,${IDENT}\\.jsx\\)\\(${escapeRegExp(BACKTICK)}span${escapeRegExp(
      BACKTICK,
    )},\\{\"aria-hidden\":${escapeRegExp(BACKTICK)}true${escapeRegExp(BACKTICK)},children:(${IDENT})\\}\\)`,
  );
  const moon = execAfter(code, moonRe, gate.index);
  const optionLabelRe = new RegExp(
    `label:(\\(0,(${IDENT})\\.jsx\\)\\((${ATOM_EXPR}),\\{model:(${IDENT})\\.model,displayName:\\4\\.displayName(?:,[^}]{0,120})?,stripGptPrefix:!0\\}\\))`,
    "g",
  );
  const optionLabels = [];
  let optionLabelMatch;
  while ((optionLabelMatch = optionLabelRe.exec(code))) optionLabels.push(optionLabelMatch);
  if (optionLabels.length !== 1 || (!moon && !hasMoonGlyph(code))) {
    return { detected: true, ok: false, reason: "reserve model option label hook not found" };
  }
  const optionLabel = optionLabels[0];
  const [, originalLabelJsx, labelRuntime, , labelModel] = optionLabel;
  // `optionLabel` lives in a separate Rspack module (`ModelPickerMenu`) from
  // `gate` (`ModelPicker`), where minified names like `G` can be shadowed by
  // local props (`{side:G}=e`, undefined at runtime). Never inject `reserveSelector`
  // or `moon[1]` identifiers from the outer module here.
  const moonChild = `(0,${labelRuntime}.jsx)(${BACKTICK}span${BACKTICK},{\"aria-hidden\":${BACKTICK}true${BACKTICK},children:${BACKTICK}🌙${BACKTICK}})`;
  const isReserveOption = `(${labelModel}.__codexLunaReserve===!0||${labelModel}.model===${BACKTICK}gpt-reserve${BACKTICK})`;
  const jsxMulti = source.includes(`${labelRuntime}.jsxs`) ? "jsxs" : "jsx";
  const reserveLabel = `label:${isReserveOption}?(0,${labelRuntime}.${jsxMulti})(${BACKTICK}span${BACKTICK},{className:${BACKTICK}flex min-w-0 items-center gap-1${BACKTICK},children:[${moonChild},${originalLabelJsx}]}):${originalLabelJsx}`;
  code = replaceMatch(code, optionLabel, reserveLabel);
  changes.push("mark the Reserve list row with the Reserve icon");

  // Refresh the memoized trigger objects when the selected model changes the
  // reserve-mode flag. Te usually changes at the same time, but tracking q is
  // required when a catalog row maps to the same display model.
  for (const needle of [`selectedLabel:(${modeExpr})?`, `displayName:(${modeExpr})?`, `=(${modeExpr})?`]) {
    const needleIndex = code.indexOf(needle);
    if (needleIndex < 0) continue;
    const start = Math.max(gate.index, needleIndex - 1200);
    const segment = code.slice(start, needleIndex);
    const dependencyRe = new RegExp(`(${IDENT})\\[(\\d+)\\]!==${escapeRegExp(reserveActiveVar)}`, "g");
    let dependency;
    let candidate;
    while ((candidate = dependencyRe.exec(segment))) dependency = candidate;
    if (!dependency) continue;
    const absolute = { index: start + dependency.index, 0: dependency[0] };
    code = replaceMatch(code, absolute, dependency[0].replace(reserveActiveVar, forceVar));

    const dependencyIndex = dependency[0].match(/\[(\d+)\]/)?.[1];
    if (dependencyIndex == null) continue;
    const assignmentRe = new RegExp(
      `${escapeRegExp(dependency[1])}\\[${dependencyIndex}\\]=${escapeRegExp(reserveActiveVar)}`,
    );
    const assignment = execAfter(code, assignmentRe, absolute.index);
    if (assignment) {
      code = replaceMatch(code, assignment, `${dependency[1]}[${dependencyIndex}]=${forceVar}`);
    }
  }

  // The picker callback receives the selected model. Older bundles call
  // selectModelAndReasoningEffort and then record `{model:e}` from a
  // two-argument function that returns immediately. 26.1002+ passes a third
  // argument and records the model in a closure before that call. Both must
  // record the same value the call submits.
  const mapperName = translate[1];
  const mapperStart = code.indexOf(`function ${mapperName}(`, gate.index);
  const callbackWindowStart = Math.max(0, gate.index - 800);
  const callbackWindowEnd = mapperStart > callbackWindowStart ? mapperStart : gate.index + 4000;
  const callbackWindow = code.slice(callbackWindowStart, callbackWindowEnd);
  const callbackCallOffset = callbackWindow.lastIndexOf("selectModelAndReasoningEffort");
  const beforeCall = callbackCallOffset >= 0 ? callbackWindow.slice(0, callbackCallOffset) : "";
  const callbackFnRe = new RegExp(
    `(?:${IDENT}=)?function\\((${IDENT})(?:,${IDENT}){1,3}\\)\\{|(?:${IDENT}=)?\\((${IDENT})(?:,${IDENT}){1,3}\\)=>\\{`,
    "g",
  );
  let callbackFn;
  let callbackFnMatch;
  while ((callbackFn = callbackFnRe.exec(beforeCall))) callbackFnMatch = callbackFn;
  const callbackArg = callbackFnMatch?.[1] ?? callbackFnMatch?.[2];
  let modelObject = null;
  if (callbackArg && callbackFnMatch && callbackCallOffset >= 0) {
    const aroundStart = callbackFnMatch.index;
    const aroundEnd = Math.min(callbackWindow.length, callbackCallOffset + 450);
    const around = callbackWindow.slice(aroundStart, aroundEnd);
    const modelObjectRe = new RegExp(`\\{model:${escapeRegExp(callbackArg)}\\}`, "g");
    let candidate;
    while ((candidate = modelObjectRe.exec(around))) modelObject = candidate;
    if (modelObject) modelObject.index += aroundStart;
  }
  if (callbackCallOffset < 0 || !callbackArg || !modelObject) {
    return { detected: true, ok: false, reason: "reserve model callback mapping not found" };
  }
  const modelObjectAbsolute = {
    index: callbackWindowStart + modelObject.index,
    0: modelObject[0],
  };
  code = replaceMatch(code, modelObjectAbsolute, `{model:${mapperName}(${callbackArg})}`);
  changes.push("map an explicitly selected reserve row to the hidden selector");

  return { detected: true, ok: true, code, changes, kind: "current" };
}

function patchLegacy(source) {
  const collapse = findLegacyCollapse(source);
  if (!collapse) return null;

  const reserveActiveVar = collapse[1];
  const listVar = collapse[2];
  const reserveRowVar = collapse[3];
  const internalReserveVar = collapse[5];
  const prefix = source.slice(Math.max(0, collapse.index - 4000), collapse.index);
  const assignmentRe = new RegExp(
    `${escapeRegExp(listVar)}=(${IDENT});${escapeRegExp(reserveActiveVar)}&&\\(`,
    "g",
  );
  let assignment;
  let candidate;
  while ((candidate = assignmentRe.exec(prefix))) assignment = candidate;
  const catalogVar = assignment ? assignment[1] : listVar;

  let code = source;
  const changes = [];
  const replacement =
    `${reserveActiveVar}&&(${listVar}=[...(${catalogVar}??[]).filter(e=>e!==${reserveRowVar}&&e.model!==${internalReserveVar}),...(${reserveRowVar}==null?[]:[{...${reserveRowVar},model:${internalReserveVar}}])])`;
  code = replaceMatch(code, collapse, replacement);
  changes.push("preserve normal models and append the legacy reserve row");

  const selectedModelRe = /e===([A-Za-z_$][A-Za-z0-9_$]*)\?t!=null/;
  const selectedModel = selectedModelRe.exec(source.slice(collapse.index, collapse.index + 50000));
  const selectedVar = selectedModel?.[1];
  if (!selectedVar) {
    return { detected: true, ok: false, reason: "legacy selected model variable not found" };
  }
  const modeExpr = `${reserveActiveVar}&&${selectedVar}===${internalReserveVar}`;

  const optionBranchRe = new RegExp(
    `if\\(${escapeRegExp(reserveActiveVar)}\\)(${IDENT})=(${IDENT})\\.map\\((${IDENT})\\);`,
    "g",
  );
  const optionBranch = execAfter(code, optionBranchRe, collapse.index);
  if (!optionBranch) {
    return { detected: true, ok: false, reason: "legacy reserve-only option branch not found" };
  }
  code = replaceMatch(
    code,
    optionBranch,
    `if(${modeExpr})${optionBranch[1]}=${optionBranch[2]}.map(${optionBranch[3]});`,
  );
  changes.push("scope the legacy reserve option renderer to the selected Reserve row");
  const modeReplacements = [
    {
      re: new RegExp(`skipExperimentExposure:${escapeRegExp(reserveActiveVar)}\\|\\|`, "g"),
      replacement: `skipExperimentExposure:(${modeExpr})||`,
      label: "scope legacy reserve-only behavior to the selected model",
    },
    {
      re: new RegExp(`!(${IDENT})&&!${escapeRegExp(reserveActiveVar)}&&`, "g"),
      replacement: (_match, left) => `!${left}&&!(${modeExpr})&&`,
      label: "restore legacy service-tier indication for non-reserve selections",
    },
    {
      re: new RegExp(`!${escapeRegExp(reserveActiveVar)}&&!(${IDENT})&&`, "g"),
      replacement: (_match, left) => `!(${modeExpr})&&!${left}&&`,
      label: "restore legacy service-tier choices for non-reserve selections",
    },
    {
      re: new RegExp(`openLabel:([^,]+)&&!${escapeRegExp(reserveActiveVar)}\\?`, "g"),
      replacement: (_match, prefix) => `openLabel:${prefix}&&!(${modeExpr})?`,
      label: "restore the legacy effort label for non-reserve selections",
    },
    {
      re: new RegExp(`selectedLabel:${escapeRegExp(reserveActiveVar)}\\?`, "g"),
      replacement: `selectedLabel:(${modeExpr})?`,
      label: "show the legacy selected model label",
    },
    {
      re: new RegExp(`!(${IDENT})&&${escapeRegExp(reserveActiveVar)}\\?`, "g"),
      replacement: (_match, left) => `!${left}&&(${modeExpr})?`,
      label: "show the legacy Luna marker only when selected",
    },
    {
      re: new RegExp(`displayName:${escapeRegExp(reserveActiveVar)}\\?(${IDENT})\\?\\.displayName:`, "g"),
      replacement: (_match, reserveDisplay) =>
        `displayName:(${modeExpr})?${reserveDisplay}?.displayName:`,
      label: "use the legacy selected model name in the trigger",
    },
  ];
  for (const { re, replacement, label } of modeReplacements) {
    const match = execAfter(code, re, collapse.index);
    if (!match) {
      return { detected: true, ok: false, reason: `legacy mode expression not found: ${label}` };
    }
    code = replaceMatch(
      code,
      match,
      typeof replacement === "function" ? replacement(...match) : replacement,
    );
    changes.push(label);
  }

  return { detected: true, ok: true, code, changes, kind: "legacy" };
}

function findCoreAtom(source) {
  const atomRe = new RegExp(
    `(${IDENT})=(${IDENT})\\((${IDENT}),e=>\\[\\]\\),(${IDENT})=(${IDENT})\\(\\3,`,
    "g",
  );
  let match;
  while ((match = atomRe.exec(source))) {
    const nearby = source.slice(match.index, match.index + 2200);
    if (nearby.includes("isLunaReserveActive")) {
      // Keep the minified atom APIs and their root symbol alongside the
      // match. They changed names in 26.917, while their expression shape
      // stayed stable.
      match.atomFactory = match[2];
      match.atomRoot = match[3];
      match.lifecycleVar = match[4];
      match.familyFactory = match[5];
      return match;
    }
  }
  return null;
}

function hasCoreMarkers(source) {
  return source.includes("waitForModelFallback") &&
    source.includes("isLunaReserveActive") &&
    source.includes("originalAdvancedModelSettings") &&
    source.includes("setModelAndReasoningEffortForNextTurn");
}

const DESTRUCTURED_CORE_FORCE_RE =
  `(\\{model:(${IDENT}),reasoningEffort:${IDENT}[^}]*\\}=[^;]{1,220},${IDENT}=)(${IDENT})\\?(${SELECTOR_EXPR}):\\2(?=;)`;

function hasCoreCandidate(source) {
  if (source.includes(CORE_MARKER)) return true;
  if (!hasCoreMarkers(source)) return false;
  // Older bundles spell the wire id inline. 26.1103 reads the exported
  // constant (`_.qz`) inside an if-block; 26.1120 destructures modelSettings
  // and applies `resolvedModel = isLunaReserveActive ? _.qz : model`.
  return source.includes("gpt-reserve") ||
    new RegExp(`if\\(${IDENT}\\)\\{let ${IDENT};${IDENT}\\[\\d+\\]!==${IDENT}\\?\\(${IDENT}=\\{\\.\\.\\.${IDENT},model:`).test(source) ||
    new RegExp(DESTRUCTURED_CORE_FORCE_RE).test(source);
}

function patchCompactCore(source) {
  // The model-settings hook no longer lives beside the atom table. It still
  // overwrites the saved model with the reserve constant whenever Reserve is
  // active, and it rewrites an explicit Reserve choice back to the fallback.
  const forceRe = new RegExp(
    `if\\((${IDENT})\\)\\{let (${IDENT});(${IDENT})\\[(\\d+)\\]!==(${IDENT})\\?\\(\\2=\\{\\.\\.\\.\\5,model:(${SELECTOR_EXPR})\\},\\3\\[\\4\\]=\\5,\\3\\[(\\d+)\\]=\\2\\):\\2=\\3\\[\\7\\],\\5=\\2\\}`,
    "g",
  );
  const forces = [];
  let force;
  while ((force = forceRe.exec(source))) forces.push(force);

  let activeVar = null;
  let reserveSelector = null;
  let code = null;

  if (forces.length === 1) {
    activeVar = forces[0][1];
    reserveSelector = forces[0][6];
    code = source.slice(0, forces[0].index) + source.slice(forces[0].index + forces[0][0].length);
  } else if (forces.length === 0) {
    const destructuredRe = new RegExp(DESTRUCTURED_CORE_FORCE_RE, "g");
    const destructured = [];
    let dMatch;
    while ((dMatch = destructuredRe.exec(source))) {
      if (source.includes(`isLunaReserveActive:${dMatch[3]}`)) destructured.push(dMatch);
    }
    if (destructured.length !== 1) return null;
    const target = destructured[0];
    activeVar = target[3];
    reserveSelector = target[4];
    code = replaceMatch(source, target, `${target[1]}${target[2]}`);
  } else {
    return null;
  }
  const remapRe = new RegExp(
    `${escapeRegExp(activeVar)}&&(${IDENT})===${escapeRegExp(reserveSelector)}\\?(?:[^:;()]{1,120}|\\([^;()]{1,120}\\))+:\\1`,
    "g",
  );
  let remapped = 0;
  code = code.replace(remapRe, (_match, selected) => {
    remapped++;
    return selected;
  });
  if (remapped < 1) return null;
  return {
    status: "patched",
    code: `${CORE_MARKER}\n${code}`,
    changes: [
      "keep the saved model while Reserve is available",
      "keep an explicit Reserve choice on the gpt-reserve wire model",
    ],
    kind: "core",
  };
}

function patchCore(source) {
  if (source.includes(CORE_MARKER)) {
    return { status: "already", code: source, changes: [], kind: "core" };
  }
  if (!hasCoreCandidate(source)) return null;
  if (!source.includes("gpt-reserve")) {
    const compact = patchCompactCore(source);
    if (compact) return compact;
    return { status: "error", code: source, reason: "Reserve lifecycle atom family not found" };
  }

  let code = source;
  const changes = [];
  // The original-model atom already exists for lifecycle restoration. Keep
  // separate per-host atoms so an explicit Reserve choice can be told apart
  // from availability. Availability itself must not replace the saved model.
  if (!new RegExp(`\\bvar\\s+${CORE_SELECTION}\\b`).test(code)) {
    code = `var ${CORE_SELECTION},${CORE_MANUAL_SELECTION};\n${code}`;
  } else if (!new RegExp(`\\bvar\\s+${CORE_MANUAL_SELECTION}\\b`).test(code)) {
    code = `var ${CORE_MANUAL_SELECTION};\n${code}`;
  }
  const atom = findCoreAtom(code);
  if (!atom) {
    return { status: "error", code: source, reason: "Reserve lifecycle atom family not found" };
  }
  code = replaceMatch(
    code,
    atom,
    `${atom[1]}=${atom.atomFactory}(${atom.atomRoot},e=>[]),${CORE_SELECTION}=${atom.atomFactory}(${atom.atomRoot},e=>new Set),${CORE_MANUAL_SELECTION}=${atom.atomFactory}(${atom.atomRoot},e=>new Set),${atom.lifecycleVar}=${atom.familyFactory}(${atom.atomRoot},`,
  );
  changes.push("track Reserve and manual model selection separately from availability");

  const forceRe = new RegExp(
    `if\\((${IDENT})\\)\\{let (${IDENT});n\\[\\d+\\]===(${IDENT})\\?\\2=n\\[\\d+\\]:\\(\\2=\\{\\.\\.\\.\\3,model:(${SELECTOR_EXPR})\\},n\\[\\d+\\]=\\3,n\\[\\d+\\]=\\2\\),\\3=\\2\\}`,
    "g",
  );
  let force;
  while ((force = forceRe.exec(code))) {
    const functionStart = code.lastIndexOf("function ", force.index);
    const nearby = code.slice(functionStart, force.index + 1600);
    if (nearby.includes("waitForModelFallback") && nearby.includes("originalAdvancedModelSettings")) {
      break;
    }
  }
  if (!force) {
    return { status: "error", code: source, reason: "Reserve model state override not found" };
  }
  const reserveConst = force[4];

  const functionStart = code.lastIndexOf("function ", force.index);
  const functionPrefix = code.slice(functionStart, force.index);
  const activeDecl = new RegExp(`\\{isLunaReserveActive:(${IDENT})\\}=(${IDENT})`).exec(
    functionPrefix,
  );
  const hookDecl = activeDecl
    ? new RegExp(`\\}=(${IDENT})\\(${escapeRegExp(atom.lifecycleVar)},`).exec(code)
    : null;
  const conversationDecl = new RegExp(`(${IDENT})=e===void 0\\?null:e`).exec(functionPrefix);
  const storeDecl = new RegExp(
    `,(${IDENT})=(${IDENT})\\(${escapeRegExp(atom.atomRoot)}\\),`,
  ).exec(functionPrefix);
  const reserveAtomDecl = /isLunaReserveActive:[A-Za-z_$][A-Za-z0-9_$]*\(([A-Za-z_$][A-Za-z0-9_$]*),[^)]*\),originalAdvancedModelSettings/.exec(
    code,
  );
  const fallbackDecl = new RegExp(
    `let (${IDENT})=${activeDecl?.[2] ?? ""}\\.originalAdvancedModelSettings\\?\\.model\\?\\?\\(${activeDecl?.[2] ?? ""}\\.modelSettings\\.model===${escapeRegExp(
      BACKTICK,
    )}gpt-reserve${escapeRegExp(BACKTICK)}\\?${activeDecl?.[2] ?? ""}\\.defaultAdvancedModel:${activeDecl?.[2] ?? ""}\\.modelSettings\\.model\\)`,
  ).exec(code.slice(force.index));
  if (!activeDecl || !hookDecl || !conversationDecl || !storeDecl || !reserveAtomDecl || !fallbackDecl) {
    return { status: "error", code: source, reason: "Reserve model hook variables not found" };
  }
  const activeVar = activeDecl[1];
  const dataVar = activeDecl[2];
  const conversationVar = conversationDecl[1];
  const storeVar = storeDecl[1];
  const fallbackVar = fallbackDecl[1];
  const reserveAtom = reserveAtomDecl[1];
  // Conversation key used by the selection atoms below. Declare it here because
  // the availability-driven model override is removed: restored/new sessions must
  // keep the saved or default model. In-memory manual flags do not survive a
  // restart, so any conditional override keyed only on isLunaReserveActive would
  // select Reserve again on every launch.
  const selectionKey = `${CORE_SELECTION}Key`;
  code = replaceMatch(
    code,
    force,
    `let ${selectionKey}=${conversationVar}??${BACKTICK}__default__${BACKTICK};`,
  );
  changes.push("keep the saved model for restored and new sessions while Reserve is available");

  // Selecting either the synthetic Reserve row or a normal model updates the
  // atom immediately; the underlying lifecycle code can still restore the
  // original model when the fallback window ends.
  const selectionUpdate =
    `(${storeVar}.set(${CORE_SELECTION},${dataVar}.hostId,t=>{let n=new Set(t??[]);return e===${reserveConst}?n.add(${selectionKey}):(n.delete(${selectionKey}),n)}),${storeVar}.set(${CORE_MANUAL_SELECTION},${dataVar}.hostId,t=>{let n=new Set(t??[]);return ${activeVar}?n.add(${selectionKey}):(n.delete(${selectionKey}),n)}))`;
  const callbackRe = new RegExp(
    `(${IDENT})=async\\(e,t,n\\)=>\\{(${IDENT})\\(${storeVar},${conversationVar},e\\);let i=${activeVar}&&e===${escapeRegExp(
      BACKTICK,
    )}gpt-reserve${escapeRegExp(BACKTICK)}\\?${fallbackVar}:e`,
  );
  const callback = callbackRe.exec(code.slice(functionStart));
  if (!callback) {
    return { status: "error", code: source, reason: "Reserve model selection callback not found" };
  }
  const callbackAbsolute = { index: functionStart + callback.index, 0: callback[0] };
  code = replaceMatch(
    code,
    callbackAbsolute,
    `${callback[0].replace(
      `${callback[2]}(${storeVar},${conversationVar},e);`,
      `${callback[2]}(${storeVar},${conversationVar},e);${selectionUpdate};`,
    ).replace(`let i=${activeVar}&&e===${escapeRegExp(BACKTICK)}gpt-reserve${escapeRegExp(BACKTICK)}?${fallbackVar}:e`, `let i=e`)}`,
  );
  changes.push("record explicit normal and Reserve model selections");

  const nextTurnRe = new RegExp(
    `(${IDENT})=\\(e,t,n\\)=>${dataVar}\\.setModelAndReasoningEffortForNextTurn\\(${activeVar}&&e===${escapeRegExp(
      BACKTICK,
    )}gpt-reserve${escapeRegExp(BACKTICK)}\\?${fallbackVar}:e,t,n\\)`,
  );
  const nextTurn = nextTurnRe.exec(code.slice(functionStart));
  if (!nextTurn) {
    return { status: "error", code: source, reason: "Reserve next-turn callback not found" };
  }
  const nextTurnAbsolute = { index: functionStart + nextTurn.index, 0: nextTurn[0] };
  code = replaceMatch(
    code,
    nextTurnAbsolute,
    `${nextTurn[1]}=(e,t,n)=>(${selectionUpdate},${dataVar}.setModelAndReasoningEffortForNextTurn(e,t,n))`,
  );
  changes.push("keep explicit Reserve selections on the gpt-reserve wire model");

  const restoreRe = new RegExp(`let (${IDENT})=a\\(${escapeRegExp(reserveAtom)},t\\);if\\(i&&!\\1\\)\\{`);
  const restore = restoreRe.exec(code);
  if (restore) {
    code = replaceMatch(
      code,
      restore,
      `let ${restore[1]}=a(${reserveAtom},t);if(!${restore[1]}){e.set(${CORE_SELECTION},t,new Set);e.set(${CORE_MANUAL_SELECTION},t,new Set)}if(i&&!${restore[1]}){`,
    );
    changes.push("clear Reserve and manual selection state when the fallback window ends");
  } else {
    // 26.1021 removed the imperative restore watcher: the model-settings hook
    // now derives the restored model from originalAdvancedModelSettings when
    // Reserve is inactive. The selection atoms above are bookkeeping only (no
    // reader), so there is nothing to clear. Only fail if a watcher-like read
    // of the Reserve atom still exists in a shape we do not recognize.
    const watcherLikeRe = new RegExp(
      `let (${IDENT})=${IDENT}\\(${escapeRegExp(reserveAtom)},t\\);if\\(`,
    );
    if (watcherLikeRe.test(code)) {
      return { status: "error", code: source, reason: "Reserve lifecycle restore watcher not found" };
    }
    changes.push("no Reserve lifecycle restore watcher upstream (26.1021+); selection state needs no reset");
  }

  const defaultModelRe = new RegExp(
    `\\(r===${escapeRegExp(BACKTICK)}tpp${escapeRegExp(BACKTICK)}\\|\\|r===${escapeRegExp(
      BACKTICK,
    )}flora${escapeRegExp(BACKTICK)}\\)&&n\\(${escapeRegExp(reserveAtom)},${escapeRegExp(BACKTICK)}local${escapeRegExp(
      BACKTICK,
    )}\\)\\?${escapeRegExp(reserveConst)}:e==null\\?n\\((${IDENT}),r\\)\\.slug:n\\((${IDENT}),e\\)\\.slug`,
    "g",
  );
  let defaultModelCount = 0;
  code = code.replace(defaultModelRe, (_match, emptyThreadModelLookup, conversationModelLookup) => {
    defaultModelCount++;
    // Same resolution as when Reserve limit-fallback has not been triggered:
    // empty composer → workspace default; restored thread → saved conversation model.
    return `e==null?n(${emptyThreadModelLookup},r).slug:n(${conversationModelLookup},e).slug`;
  });
  if (defaultModelCount > 0) {
    changes.push(
      `resolve ${defaultModelCount} restored-session and new-session model lookup(s) without forcing Reserve`,
    );
  } else {
    // 26.1021+: the inline `?gpt-reserve:` lookup became a model-version atom.
    // When `tpp` + Reserve is active it swaps the catalog and the selected
    // model to the Luna Reserve version (`lunaReserveModelVersion`). Disable
    // that same condition so lookups resolve as if Reserve was not triggered.
    const versionGateRe = new RegExp(
      `(${IDENT})=!(${IDENT})&&(${IDENT})===${escapeRegExp(BACKTICK)}tpp${escapeRegExp(
        BACKTICK,
      )}&&(${IDENT})\\(${escapeRegExp(reserveAtom)},${escapeRegExp(BACKTICK)}local${escapeRegExp(BACKTICK)}\\)`,
      "g",
    );
    let versionGate;
    while ((versionGate = versionGateRe.exec(code))) {
      const nearby = code.slice(versionGate.index, versionGate.index + 1500);
      if (nearby.includes("lunaReserveModelVersion")) break;
    }
    if (!versionGate) {
      return { status: "error", code: source, reason: "Reserve default-model override not found" };
    }
    code = replaceMatch(code, versionGate, `${versionGate[1]}=!1`);
    changes.push("resolve restored-session and new-session models without switching to the Reserve model version");
  }

  const submitRe = new RegExp(
    `model:(${IDENT})===${escapeRegExp(BACKTICK)}tpp${escapeRegExp(BACKTICK)}&&(${IDENT})\\.get\\(${escapeRegExp(reserveAtom)},${escapeRegExp(
      BACKTICK,
    )}local${escapeRegExp(BACKTICK)}\\)\\?${escapeRegExp(BACKTICK)}gpt-reserve${escapeRegExp(
      BACKTICK,
    )}:(${IDENT})\\.slug`,
  );
  const submit = submitRe.exec(code);
  if (!submit) {
    // Newer builds pass the resolved model through a request object and then
    // record it for retries. Neither path has the old inline Reserve override.
    const requestModelRe = new RegExp(
      // 26.1021 inserted `persistModelSelection:` between the two fields.
      `model:${IDENT},(?:persistModelSelection:${IDENT},)?requestedDefaultModel:${IDENT},onClientThreadIdChange:`,
    );
    const recordedModelRe = new RegExp(
      `model:${IDENT},requestProductExperience:[^}]{0,200},resumeAttemptCount:0,serverConversationId:`,
    );
    const oldRefactoredPath = code.includes("async function dFr") &&
      code.includes("model:h,resumeAttemptCount");
    if (!oldRefactoredPath && !(requestModelRe.test(code) && recordedModelRe.test(code))) {
      return { status: "error", code: source, reason: "Reserve submit override not found" };
    }
    changes.push("use the lifecycle-selected model in the refactored submission path");
  } else {
    // Do not force gpt-reserve merely because Reserve is available. Send whatever
    // model the session already resolved (saved, default, explicit Reserve, or
    // lifecycle fallback).
    code = replaceMatch(code, submit, `model:${submit[3]}.slug`);
    changes.push("send the saved model instead of forcing Reserve when a session starts");
  }

  return {
    status: "patched",
    code: `${CORE_MARKER}\n${code}`,
    changes,
    kind: "core",
  };
}

function migratePatchedCurrent(source) {
  if (!source.includes(MARKER)) return null;

  let code = source;
  const changes = [];
  const appendRe = new RegExp(
    `(${IDENT})=\\[\\.\\.\\.\\(\\1\\?\\?\\[\\]\\)\\.filter\\(e=>e!==(${IDENT})\\),\\.\\.\\.\\(\\2==null\\?\\[\\]:\\[\\2\\]\\)\\]`,
  );
  const append = appendRe.exec(code);
  if (!append) return null;
  const listVar = append[1];
  const reserveRowVar = append[2];
  const reserveSelector = `${BACKTICK}gpt-reserve${BACKTICK}`;
  code = replaceMatch(
    code,
    append,
    reserveListInsertion(listVar, reserveRowVar, reserveSelector),
  );
  changes.push("migrate the old Reserve row to a distinct synthetic wire model");

  const displayRe = new RegExp(
    `(${IDENT})=(${IDENT})\\?${escapeRegExp(reserveRowVar)}\\?\\.model\\?\\?(${IDENT}):(${IDENT})`,
  );
  const display = displayRe.exec(code);
  if (!display) return { status: "error", code: source, reason: "old Reserve display expression not found" };
  code = replaceMatch(
    code,
    display,
    `${display[1]}=${display[2]}&&${display[4]}===${reserveSelector}?${reserveSelector}:${display[2]}?${reserveRowVar}?.model??${display[3]}:${display[4]}`,
  );
  changes.push("migrate the old selected-model display expression");

  // Match the complete old helper separately because the optional chaining
  // token is easier to express without relying on a broad dot wildcard.
  const oldTranslateRe = new RegExp(
    `function\\s+(${IDENT})\\(e\\)\\{return(${IDENT})&&e===${escapeRegExp(
      reserveRowVar,
    )}\\?\\.model\\?(${IDENT}):e\\}`,
  );
  const oldTranslate = oldTranslateRe.exec(code);
  if (!oldTranslate) {
    return { status: "error", code: source, reason: "old Reserve translation helper not found" };
  }
  code = replaceMatch(code, oldTranslate, `function ${oldTranslate[1]}(e){return e}`);
  changes.push("migrate the old model translation helper");

  return { status: "patched", code, changes, kind: "current-migration" };
}


function hasUsageCandidate(source) {
  return (
    source.includes(USAGE_MARKER) ||
    (source.includes("additional_rate_limits") &&
      source.includes("activeLimitName") &&
      source.includes("selectedModel") &&
      (source.includes("limitName==null") || /null==[A-Za-z_$][\w$]*\.limitName/.test(source)))
  );
}

function findUsageFilter(source) {
  // Upstream builds the remaining-usage list from core + additional_rate_limits,
  // then keeps only the core row and the additional limit that matches the
  // selected model (or active limit name). Match the filter shape rather than
  // the minified helper name so gpt-reserve stays listed while an ordinary
  // model is selected.
  const filterRe = new RegExp(
    `return (${IDENT})\\?(${IDENT})\\.filter\\((${IDENT})=>\\3\\.limitName==null\\|\\|(${IDENT})\\(\\3\\.limitName\\)===\\1\\):\\2\\.filter\\(\\3=>\\3\\.limitName==null\\)`,
  );
  const match = filterRe.exec(source);
  if (!match) return null;
  const nearby = source.slice(Math.max(0, match.index - 500), match.index + match[0].length + 200);
  if (!nearby.includes("activeLimitName") || !nearby.includes("selectedModel")) return null;
  if (!nearby.includes("additional_rate_limits") && !source.includes("additional_rate_limits")) {
    // The builder that pushes additional_rate_limits lives just above this helper.
    const ahead = source.slice(Math.max(0, match.index - 1200), match.index);
    if (!ahead.includes("additional_rate_limits")) return null;
  }
  return match;
}

function findNormalizedUsageFilter(source) {
  // 26.1103 normalizes the limit name before comparing, and writes the empty
  // check as `null==item.limitName`.
  const filterRe = new RegExp(
    `return (${IDENT})\\?(${IDENT})\\.filter\\((${IDENT})=>null==\\3\\.limitName\\|\\|(${IDENT})\\(\\3\\.limitName\\)===\\1\\):\\2\\.filter\\(\\3=>null==\\3\\.limitName\\)`,
  );
  const match = filterRe.exec(source);
  if (!match) return null;
  const nearby = source.slice(Math.max(0, match.index - 400), match.index + match[0].length + 200);
  if (!nearby.includes("activeLimitName") || !nearby.includes("selectedModel")) return null;
  if (!source.includes("additional_rate_limits")) return null;
  match.normalized = true;
  return match;
}

function patchUsage(source) {
  if (source.includes(USAGE_MARKER)) {
    return { status: "already", code: source, changes: [], kind: "usage" };
  }
  if (!hasUsageCandidate(source)) return null;

  const filter = findUsageFilter(source) || findNormalizedUsageFilter(source);
  if (!filter) {
    return { status: "error", code: source, reason: "remaining-usage rate-limit filter not found" };
  }
  if (filter.normalized) {
    const activeVar = filter[1];
    const listVar = filter[2];
    const itemVar = filter[3];
    const normalizeVar = filter[4];
    const reserveLiteral = `${BACKTICK}gpt-reserve${BACKTICK}`;
    const keepReserve = `||${normalizeVar}(${itemVar}.limitName)===${reserveLiteral}`;
    const replacement =
      `return ${activeVar}?${listVar}.filter(${itemVar}=>null==${itemVar}.limitName||${normalizeVar}(${itemVar}.limitName)===${activeVar}${keepReserve}):${listVar}.filter(${itemVar}=>null==${itemVar}.limitName${keepReserve})`;
    const code = replaceMatch(source, filter, replacement);
    return {
      status: "patched",
      code: `${USAGE_MARKER}\n${code}`,
      changes: [
        "keep the gpt-reserve remaining-usage row visible while an ordinary model is selected",
      ],
      kind: "usage",
    };
  }

  const activeVar = filter[1];
  const listVar = filter[2];
  const itemVar = filter[3];
  const normalizeVar = filter[4];
  const reserveLiteral = `${BACKTICK}gpt-reserve${BACKTICK}`;
  const keepReserve = `||${normalizeVar}(${itemVar}.limitName)===${reserveLiteral}`;
  const replacement =
    `return ${activeVar}?${listVar}.filter(${itemVar}=>${itemVar}.limitName==null||${normalizeVar}(${itemVar}.limitName)===${activeVar}${keepReserve}):${listVar}.filter(${itemVar}=>${itemVar}.limitName==null${keepReserve})`;

  const code = replaceMatch(source, filter, replacement);
  return {
    status: "patched",
    code: `${USAGE_MARKER}\n${code}`,
    changes: [
      "keep the gpt-reserve remaining-usage row visible while an ordinary model is selected",
    ],
    kind: "usage",
  };
}

function patchSource(source) {
  if (source.includes(MARKER)) {
    return migratePatchedCurrent(source) ?? { status: "already", code: source, changes: [] };
  }

  const current = patchCurrent(source);
  if (current) {
    if (!current.ok) return { status: "error", reason: current.reason, code: source };
    return {
      status: "patched",
      code: `${MARKER}\n${current.code}`,
      changes: current.changes,
      kind: current.kind,
    };
  }

  const legacy = patchLegacy(source);
  if (legacy) {
    if (!legacy.ok) return { status: "error", reason: legacy.reason, code: source };
    return {
      status: "patched",
      code: `${MARKER}\n${legacy.code}`,
      changes: legacy.changes,
      kind: legacy.kind,
    };
  }

  return { status: "none", code: source, changes: [] };
}

function resolvePlatforms(platform) {
  if (platform === "unix") return ["mac-arm64", "mac-x64"];
  if (platform) return [platform];
  return ["mac-arm64", "mac-x64", "win"];
}

function assetSources(platform) {
  const platforms = resolvePlatforms(platform);
  const files = [];
  for (const plat of platforms) {
    const assetsDir = path.join(SRC_DIR, plat, "_asar", "webview", "assets");
    if (!fs.existsSync(assetsDir)) continue;
    // Rspack emits the picker, the model-settings hook, and the quota rows
    // under assets/async. A top-level readdir no longer sees them.
    for (const filePath of listJavaScriptFiles(assetsDir)) {
      files.push({
        platform: plat,
        path: filePath,
        source: fs.readFileSync(filePath, "utf8"),
      });
    }
  }
  return files;
}

function findTargets(platform, preloadedFiles = null) {
  return (preloadedFiles ?? assetSources(platform))
    .filter((file) => hasReservePickerCandidate(file.source))
    .map((file) => ({ kind: "picker", platform: file.platform, path: file.path, source: file.source }));
}

function findCoreTargets(platform, preloadedFiles = null) {
  return (preloadedFiles ?? assetSources(platform))
    .filter((file) => hasCoreCandidate(file.source))
    .map((file) => ({ kind: "core", platform: file.platform, path: file.path, source: file.source }));
}

function findUsageTargets(platform, preloadedFiles = null) {
  return (preloadedFiles ?? assetSources(platform))
    .filter((file) => hasUsageCandidate(file.source))
    .map((file) => ({ kind: "usage", platform: file.platform, path: file.path, source: file.source }));
}

const ALLOWED_SYNTHETIC_PROPS = new Set([
  "jsx", "jsxs", "filter", "splice", "includes", "indexOf", "length",
  "set", "add", "delete", "get", "trim", "model", "displayName", "limitName",
]);

function collectModuleAstFacts(modAst, modSource) {
  const memberPairs = new Set();
  const identNames = new Set();
  function walkAst(node, parent) {
    if (!node || typeof node !== "object") return;
    if (node.type === "MemberExpression" && !node.computed &&
        node.object?.type === "Identifier" && node.property?.type === "Identifier") {
      memberPairs.add(`${node.object.name}.${node.property.name}`);
    }
    if (node.type === "Identifier") {
      const isPropKey =
        (parent?.type === "MemberExpression" && !parent.computed && parent.property === node) ||
        (parent?.type === "Property" && !parent.computed && parent.key === node);
      if (!isPropKey) identNames.add(node.name);
    }
    for (const val of Object.values(node)) {
      if (Array.isArray(val)) {
        for (const item of val) if (item && typeof item.type === "string") walkAst(item, node);
      } else if (val && typeof val.type === "string") {
        walkAst(val, node);
      }
    }
  }
  walkAst(modAst, null);
  return { memberPairs, identNames, source: modSource };
}

function verifyPatchedSyntaxAndScopes(beforeSource, afterSource) {
  const afterAst = parse(afterSource, { ecmaVersion: "latest", sourceType: "module" });
  if (!afterSource.includes("__webpack_modules__")) return;
  const beforeAst = parse(beforeSource, { ecmaVersion: "latest", sourceType: "module" });

  const getTable = (ast) =>
    ast.body
      .flatMap((n) => (n.type === "ExportNamedDeclaration" ? n.declaration?.declarations ?? [] : []))
      .find((n) => n.id?.name === "__webpack_modules__")?.init;

  const beforeTable = getTable(beforeAst);
  const afterTable = getTable(afterAst);
  if (beforeTable?.type !== "ObjectExpression" || afterTable?.type !== "ObjectExpression") return;

  const beforeById = new Map(
    beforeTable.properties.map((p) => [p.key.name ?? p.key.value, p]),
  );

  for (const afterProp of afterTable.properties) {
    const modId = afterProp.key.name ?? afterProp.key.value;
    const beforeProp = beforeById.get(modId);
    if (!beforeProp) continue;
    const beforeModSrc = beforeSource.slice(beforeProp.start, beforeProp.end);
    const afterModSrc = afterSource.slice(afterProp.start, afterProp.end);
    if (beforeModSrc === afterModSrc) continue;

    const beforeFacts = collectModuleAstFacts(beforeProp.value, beforeModSrc);
    const afterFacts = collectModuleAstFacts(afterProp.value, afterModSrc);

    for (const pair of afterFacts.memberPairs) {
      if (beforeFacts.memberPairs.has(pair)) continue;
      const [obj, prop] = pair.split(".");
      if (obj.startsWith("__codex") || prop.startsWith("__codex")) continue;
      if (beforeFacts.identNames.has(obj) && ALLOWED_SYNTHETIC_PROPS.has(prop)) continue;
      throw new Error(`Cross-module or unverified member access "${pair}" introduced in Rspack module "${modId}"`);
    }

    for (const name of afterFacts.identNames) {
      if (beforeFacts.identNames.has(name)) continue;
      if (name.startsWith("__codex") || name === "Set" || name === "e" || name === "t" || name === "n") continue;
      throw new Error(`Cross-module identifier "${name}" introduced in Rspack module "${modId}"`);
    }
  }
}

function applyPatchKind(kind, source) {
  if (kind === "core") return patchCore(source);
  if (kind === "usage") return patchUsage(source);
  return patchSource(source);
}

function hasCandidateKind(kind, source) {
  if (kind === "picker") return hasReservePickerCandidate(source);
  if (kind === "usage") return hasUsageCandidate(source);
  return hasCoreCandidate(source);
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((arg) => PLATFORMS.includes(arg));
  const files = assetSources(platform);

  if (files.length === 0) {
    if (platform) {
      console.error(`  [x] No webview/assets JS files found for ${platform}`);
      process.exit(1);
    }
    console.log("  [skip] No Luna Reserve bundle found");
    return;
  }

  const pickerTargets = findTargets(platform, files);
  const coreTargets = findCoreTargets(platform, files);
  const usageTargets = findUsageTargets(platform, files);
  const targets = [...pickerTargets, ...coreTargets, ...usageTargets];

  let failed = 0;
  const activePlatforms = [...new Set(files.map((f) => f.platform))];
  for (const plat of activePlatforms) {
    const pCount = pickerTargets.filter((t) => t.platform === plat).length;
    const cCount = coreTargets.filter((t) => t.platform === plat).length;
    const uCount = usageTargets.filter((t) => t.platform === plat).length;
    if (pCount === 0 || cCount === 0 || uCount === 0) {
      console.error(
        `  [x] [${plat}] Incomplete Luna Reserve targets (picker=${pCount}, core=${cCount}, usage=${uCount})`,
      );
      failed++;
    }
  }

  if (targets.length === 0) {
    console.error(`  [x] No Luna Reserve candidate bundles found across ${files.length} asset files`);
    process.exit(1);
  }

  // One Electron asset can match picker, core, and usage at once. Chain kinds
  // per file, validate syntax, and write atomically only when all files succeed.
  const byPath = new Map();
  for (const target of targets) {
    const group = byPath.get(target.path) ?? [];
    group.push(target);
    byPath.set(target.path, group);
  }

  const pendingWrites = [];
  for (const [filePath, group] of byPath) {
    let source = group[0].source;
    let fileChanged = false;
    const platformLabel = group[0].platform;

    console.log(`  [${platformLabel}] ${relPath(filePath)}`);

    for (const target of group) {
      const result = applyPatchKind(target.kind, source);
      if (result.status === "none") {
        if (hasCandidateKind(target.kind, source)) {
          console.error(
            `    [x] contains Reserve ${target.kind} logic but no supported patch shape`,
          );
          failed++;
        }
        continue;
      }
      if (result.status === "already") {
        console.log(`    [ok] Luna Reserve ${target.kind} patch already applied`);
        source = result.code;
        continue;
      }
      if (result.status === "error") {
        console.error(`    [x] ${result.reason}`);
        failed++;
        continue;
      }

      for (const change of result.changes) console.log(`    * ${change}`);
      source = result.code;
      fileChanged = true;
    }

    if (!fileChanged) continue;
    try {
      verifyPatchedSyntaxAndScopes(group[0].source, source);
    } catch (err) {
      console.error(`    [x] patched output failed AST/scope check: ${err.message}`);
      failed++;
      continue;
    }

    if (isCheck) {
      console.log("    [?] dry-run; syntax verified, no file written");
    } else {
      pendingWrites.push({ path: filePath, code: source });
    }
  }

  if (failed > 0) process.exit(1);

  for (const write of pendingWrites) {
    const tmpPath = `${write.path}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, write.code, "utf8");
    fs.renameSync(tmpPath, write.path);
  }
  console.log(`  [ok] ${pendingWrites.length} bundle(s) patched`);
}

if (require.main === module) main();

module.exports = {
  verifyPatchedSyntaxAndScopes,
  MARKER,
  CORE_MARKER,
  USAGE_MARKER,
  patchSource,
  patchCurrent,
  patchLegacy,
  patchCore,
  patchUsage,
  hasReservePickerCandidate,
  hasCoreCandidate,
  hasUsageCandidate,
};
