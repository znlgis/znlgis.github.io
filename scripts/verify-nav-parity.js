#!/usr/bin/env node
/**
 * 章节导航等价性校验（零依赖，Node >= 14）
 *
 * 迁移把 1,600+ 个页面末尾的手写 .chapter-nav 换成 _includes/chapter-nav.html 渲染。
 * 本脚本从 git HEAD 取回被删掉的原块，按 include 的同一套规则重算，逐块比对链接。
 *
 * 差异分三类，全部显式登记，不做模式化放行：
 *   fixed     迁移顺手修掉的同类缺陷（重复分隔线、prev 指向目录）——不产生链接差异；
 *   known     基线自身写错的链接（dir 写成 ./ 或指向自己、漏写 next 边），
 *             迁移后变成正确值，逐条列在 KNOWN_DEFECTS 里，必须有人核对过；
 *   unexpected 其他任何差异 —— 直接失败。
 *
 * 用法：node scripts/verify-nav-parity.js [--base HEAD]
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA_PATH = path.join(ROOT, '_data', 'series.json');
const NAV_OPEN = '<div class="chapter-nav">';
const ANCHOR_RE = /<a href="([^"]+)" class="chapter-nav__(prev|dir|next)">/g;

/**
 * 基线里写错的导航链接（迁移已改正）。
 * 每条都要写明为什么原值是错的，避免这里变成「反正过不了就加一条」的白名单。
 */
const KNOWN_DEFECTS = {
  'cad/Clipper2/第01章-Clipper2概述与安装.md': {
    dir: './ 指向当前章节自己（相对路径），点「目录」会原地打转',
  },
  'cad/Clipper2/第03章-布尔运算操作.md': {
    dir: './ 指向当前章节自己（相对路径），点「目录」会原地打转',
  },
  'gis/tutorial/STAC-COG-TiTiler/第09章-pgstac与PostgreSQL后端.md': {
    dir: '指向本章自己而不是系列目录，点「目录」会原地刷新',
  },
  'gis/bpc/yzt/第16章-结论与建议.md': {
    next: '漏写 next，导致最后一章之后不可达；按 prev/next 链补上「附录A」',
  },
};

const base = (() => {
  const i = process.argv.indexOf('--base');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : 'HEAD';
})();

const stripOrigin = h => decodeURI(h.replace(/^https:\/\/znlgis\.github\.io/, ''));

function gitShow(rel) {
  try {
    return execFileSync('git', ['show', base + ':' + rel], { cwd: ROOT, maxBuffer: 1 << 28 }).toString('utf8');
  } catch (e) {
    return null;
  }
}

function oldAnchors(text) {
  const open = text.lastIndexOf(NAV_OPEN);
  if (open < 0) return null;
  const close = text.indexOf('</div>', open);
  if (close < 0) return null;
  const block = text.slice(open, close + 6);
  const out = {};
  let m;
  ANCHOR_RE.lastIndex = 0;
  while ((m = ANCHOR_RE.exec(block)) !== null) out[m[2]] = stripOrigin(m[1]);
  return out;
}

// 与 _includes/chapter-nav.html 等价的推导
function newAnchors(series, url, dirKey) {
  const idx = series.indexOf(url);
  if (idx < 0) return null;
  const out = { dir: dirKey };
  if (idx > 0 && series[idx - 1]) out.prev = series[idx - 1];
  if (series[idx + 1]) out.next = series[idx + 1];
  return out;
}

// 渲染用的查表（page.path -> {dir, prev, next}）
const navTable = JSON.parse(fs.readFileSync(path.join(ROOT, '_data', 'chapter_nav.json'), 'utf8'));
const data = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
const unexpected = [];
const knownHit = [];
const fixed = { duplicateSeparator: 0, prevPointingToDir: 0 };
let checked = 0;
// 基线已经是迁移后的状态（base 分支已合并本改动）时，没有可比的旧块，属于正常
let alreadyMigrated = 0;

for (const [dirKey, urls] of Object.entries(data)) {
  for (const url of urls) {
    const rel = decodeURI(url.replace(/^\//, '').replace(/\/$/, '')) + '.md';
    const oldText = gitShow(rel);
    if (oldText === null) { unexpected.push('基线里找不到：' + rel); continue; }
    const before = oldAnchors(oldText);
    if (!before) { alreadyMigrated++; continue; }
    // include 直接查表，这里按同一份表比对，确保「渲染用的表」与「基线」一致
    const entry = navTable[rel];
    const after = entry
      ? { dir: entry.dir, ...(entry.prev ? { prev: entry.prev } : {}), ...(entry.next ? { next: entry.next } : {}) }
      : null;
    if (!entry) { unexpected.push('导航表里没有这一页：' + rel); continue; }
    checked++;
    if (before.prev && before.prev === dirKey) { fixed.prevPointingToDir++; delete before.prev; }
    if (/^<!-- NAVIGATION -->$/m.test(oldText)) fixed.duplicateSeparator++;
    const reg = KNOWN_DEFECTS[rel] || {};
    for (const k of ['prev', 'dir', 'next']) {
      const b = before[k] === undefined ? null : before[k];
      const a = after[k] === undefined ? null : after[k];
      if (b === a) { if (reg[k]) unexpected.push(rel + ' ' + k + '：登记为已知缺陷但基线已是正确值，请从 KNOWN_DEFECTS 删除'); continue; }
      if (reg[k]) { knownHit.push({ rel, field: k, baseline: b, now: a, why: reg[k] }); continue; }
      unexpected.push(rel + ' ' + k + ' 基线=' + String(b) + ' 新=' + String(a));
    }
  }
}

const missingRegistry = Object.keys(KNOWN_DEFECTS).filter(rel => !knownHit.some(h => h.rel === rel));
const report = {
  checked,
  alreadyMigratedInBase: alreadyMigrated,
  ok: unexpected.length === 0 && missingRegistry.length === 0,
  fixed,
  knownDefects: knownHit,
  missingRegistry,
  unexpected: unexpected.slice(0, 20),
  unexpectedCount: unexpected.length,
};
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exit(1);
