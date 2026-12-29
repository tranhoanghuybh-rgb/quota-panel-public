const CONTROL_KW = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'with', 'do', 'else', 'try',
  'finally', 'return', 'function', 'class', 'export', 'import', 'default',
  'case', 'throw', 'new', 'typeof', 'void', 'delete', 'await', 'yield', 'super',
]);

const NON_CODE_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`|(?<=(?:^|[=(\[,:;!&|?+\-*%^~<>\n]|\breturn|\bcase)\s*)\/(?:\\.|\[(?:\\.|[^\]\n])*\]|[^/\\\n])+\/[dgimsuvy]*/gm;

const FN_DECL_RE = /(?:\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*)?(?:async\s+)?\bfunction\b(?:\s*\*)?(?:\s+([A-Za-z_$][\w$]*))?\s*\(/g;
const NAMED_ARROW_RE = /\b([A-Za-z_$][\w$]*)\s*(?<![=!<>])[:=](?!=)\s*(?:async\s+)?(?=\(|[A-Za-z_$][\w$]*\s*=>)/g;
const METHOD_RE = /(?:^|[;\n{,])\s*(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?(?:\*\s*)?([A-Za-z_$][\w$]*)\s*\(/g;

export function stripJsNonCode(src) {
  return src.replace(NON_CODE_RE, m => m.replace(/[^\n]/g, ' '));
}

function buildLineStarts(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts, idx) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= idx) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function skipWs(str, pos) {
  while (pos < str.length && /\s/.test(str[pos])) pos += 1;
  return pos;
}

function skipBalancedParens(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i += 1) {
    if (str[i] === '(') depth += 1;
    else if (str[i] === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function findArrowParamStart(clean, arrowIdx) {
  let p = arrowIdx - 1;
  while (p >= 0 && /\s/.test(clean[p])) p -= 1;
  if (p < 0) return arrowIdx;
  if (clean[p] === ')') {
    let depth = 0;
    for (; p >= 0; p -= 1) {
      if (clean[p] === ')') depth += 1;
      else if (clean[p] === '(') {
        depth -= 1;
        if (depth === 0) return p;
      }
    }
    return 0;
  }
  while (p > 0 && /[\w$]/.test(clean[p - 1])) p -= 1;
  return p;
}

function registerBody(bodies, clean, starts, name, startIdx, bodyIdx) {
  if (bodyIdx >= 0 && clean[bodyIdx] === '{' && !bodies.has(bodyIdx)) {
    bodies.set(bodyIdx, { name, startLine: lineAt(starts, startIdx) });
  }
}

function collectNamedArrows(bodies, clean, starts) {
  for (const m of clean.matchAll(NAMED_ARROW_RE)) {
    let pos = m.index + m[0].length;
    if (clean[pos] === '(') {
      pos = skipBalancedParens(clean, pos);
      if (pos < 0) continue;
    } else {
      const id = clean.slice(pos).match(/^[A-Za-z_$][\w$]*/);
      if (!id) continue;
      pos += id[0].length;
    }
    pos = skipWs(clean, pos);
    if (clean.slice(pos, pos + 2) !== '=>') continue;
    registerBody(bodies, clean, starts, m[1], m.index, skipWs(clean, pos + 2));
  }
}

function collectFunctionBodies(clean, starts) {
  const bodies = new Map();
  for (const m of clean.matchAll(FN_DECL_RE)) {
    const afterParen = skipBalancedParens(clean, m.index + m[0].length - 1);
    if (afterParen < 0) continue;
    registerBody(bodies, clean, starts, m[2] || m[1] || '<anonymous>', m.index, skipWs(clean, afterParen));
  }
  collectNamedArrows(bodies, clean, starts);
  for (const m of clean.matchAll(METHOD_RE)) {
    if (CONTROL_KW.has(m[1])) continue;
    const afterParen = skipBalancedParens(clean, m.index + m[0].length - 1);
    if (afterParen < 0) continue;
    registerBody(bodies, clean, starts, m[1], m.index + m[0].indexOf(m[1]), skipWs(clean, afterParen));
  }
  for (const m of clean.matchAll(/=>\s*\{/g)) {
    const bodyIdx = m.index + m[0].length - 1;
    if (bodies.has(bodyIdx)) continue;
    registerBody(bodies, clean, starts, '<arrow>', findArrowParamStart(clean, m.index), bodyIdx);
  }
  return bodies;
}

export function measureFunctions(src) {
  const clean = stripJsNonCode(src);
  const starts = buildLineStarts(clean);
  const bodies = collectFunctionBodies(clean, starts);
  const stack = [];
  const results = [];
  let depth = 0;
  let lineNo = 1;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '\n') {
      lineNo += 1;
    } else if (ch === '{') {
      if (bodies.has(i)) stack.push({ ...bodies.get(i), closeDepth: depth });
      depth += 1;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      while (stack.length > 0 && stack[stack.length - 1].closeDepth === depth) {
        const fn = stack.pop();
        results.push({ name: fn.name, startLine: fn.startLine, length: lineNo - fn.startLine + 1 });
      }
    }
  }
  return results;
}
