#!/usr/bin/env node
/**
 * 系列数据生成 + 章节导航迁移（零依赖，Node >= 14）
 *
 * 章节页末尾的「上一章 / 目录 / 下一章」原先在 1,600+ 个文件里各抄一遍，顺序靠人记。
 * 历史 bug 全在这里：导航重复、上一章指向目录、首章带 prev、有一批页面没有导航、
 * 分隔线时有时无（有的页面渲染出两根 <hr>）。章节顺序本可自动推导，不该再抄一遍。
 *
 * 本脚本把导航状态收敛到唯一来源 _data/series.json：
 *   1. 成员资格取自现有导航块（事实），不从目录规则推导，避免凭空给页面加导航；
 *   2. 顺序优先取现有 prev/next 链接串成的一条链（作者意图），链不完整才退回章节号排序；
 *   3. md 里的手写导航块连同分隔线与标记注释一并删除，改由 _includes/chapter-nav.html 渲染。
 *
 * 用法：
 *   node scripts/series-data.js bootstrap --dry-run
 *   node scripts/series-data.js bootstrap
 *   node scripts/series-data.js check          # CI：有漂移则退出码 1
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA_PATH = path.join(ROOT, '_data', 'series.json');
const NAV_PATH = path.join(ROOT, '_data', 'chapter_nav.json');
const SKIP_DIRS = new Set(['.git', '_site', 'node_modules', 'vendor', '.bundle', '.idea', 'scripts', 'docs']);
const SKIP_FILES = new Set(['CONTRIBUTING.md', 'README.md', '404.md', 'about.md']);
const CHAPTER_RE = /^(?:第(\d+)章|(\d+)[-_.．])/;
const NAV_OPEN = '<div class="chapter-nav">';

const readText = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const writeText = (f, t) => fs.writeFileSync(path.join(ROOT, f), t, 'utf8');
const dirOf = p => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const urlOf = p => '/' + p.replace(/\.md$/, '/');
const baseOf = p => p.slice(p.lastIndexOf('/') + 1);
const chapterNumber = p => {
  const m = baseOf(p).match(CHAPTER_RE);
  return m ? Number(m[1] || m[2]) : null;
};

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      walk(path.join(dir, entry.name), out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const rel = path.relative(ROOT, path.join(dir, entry.name)).replace(/\\/g, '/');
      if (!SKIP_FILES.has(rel)) out.push(rel);
    }
  }
  return out;
}

const ANCHOR_RE = /<a href="([^"]+)" class="chapter-nav__(prev|dir|next)">/g;
function parseAnchors(block) {
  const out = {};
  let m;
  ANCHOR_RE.lastIndex = 0;
  while ((m = ANCHOR_RE.exec(block)) !== null) out[m[2]] = decodeURI(m[1].replace(/^https:\/\/znlgis\.github\.io/, ''));
  return out;
}

/**
 * 从文件末尾剥掉导航尾巴。只吃这几类行，遇到正文立刻停：
 *   空行 / 纯 --- 分隔线 / <!-- NAVIGATION --> 与 <!-- /NAVIGATION --> 标记 / 导航块本身
 */
function stripNavTail(text) {
  const openIdx = text.lastIndexOf(NAV_OPEN);
  if (openIdx < 0) return null;
  const closeIdx = text.indexOf('</div>', openIdx);
  if (closeIdx < 0) return null;
  const block = text.slice(openIdx, closeIdx + 6);
  if (!block.includes('chapter-nav__')) return null;

  // 块之后只允许空行与标记注释，否则它不是文末导航，原样不动
  const after = text.slice(closeIdx + 6);
  if (after.replace(/<!-- \/?NAVIGATION -->/g, '').trim() !== '') return null;

  // 往前吃掉分隔线、标记注释与空行：按原始字符滑窗，绝不重写正文区
  let cut = openIdx;
  let sawHr = 0;
  for (;;) {
    const m = text.slice(0, cut).match(/(?:\r?\n(?:[ \t]*\r?\n|[ \t]*---[ \t]*(?=\r?\n)|[ \t]*<!-- \/?NAVIGATION -->[ \t]*(?=\r?\n)))*$/);
    const removed = m ? m[0].length : 0;
    if (!removed) break;
    const chunk = text.slice(cut - removed, cut);
    sawHr += (chunk.match(/^[ \t]*---[ \t]*$/gm) || []).length;
    cut -= removed;
  }

  // 文件尾统一保留一个换行，正文一个字节都不碰
  const keptRaw = text.slice(0, cut);
  const kept = keptRaw.replace(/(?:\r?\n)+$/, '');
  const eol = keptRaw.includes('\r\n') ? '\r\n' : '\n';
  return {
    text: kept + eol,
    removedLines: (text.slice(cut).match(/\n/g) || []).length + (keptRaw.length - kept.length ? 0 : 0),
    anchors: parseAnchors(block),
    extraHr: Math.max(0, sawHr - 1),
    sawHr,
  };
}

/**
 * 用现有 prev/next 链接约束出一个顺序（拓扑排序）。
 *
 * 每个链接都是一条「先于」约束：prev < 当前、当前 < next。作者意图因此被完整保留，
 * 而断链（比如「第16章」忘了写 next，导致附录A 接不上）不会让整组退化成文件名序。
 * 并列时按章节号、再按文件名排，保证结果稳定可复现。
 */
function chainOrder(list, dirKey) {
  const urls = new Map(list.map(m => [urlOf(m.rel), m.rel]));
  const nodes = new Map(list.map(m => [m.rel, { edges: new Set(), indeg: 0 }]));
  const addEdge = (from, to) => {
    if (!from || !to || from === to) return;
    if (!nodes.has(from) || !nodes.has(to)) return;
    const e = nodes.get(from);
    if (e.edges.has(to)) return;
    e.edges.add(to);
    nodes.get(to).indeg++;
  };
  for (const m of list) {
    const self = m.rel;
    const prev = m.anchors.prev && urls.has(m.anchors.prev) ? urls.get(m.anchors.prev) : null;
    const next = m.anchors.next && urls.has(m.anchors.next) ? urls.get(m.anchors.next) : null;
    if (prev && prev !== dirKey) addEdge(prev, self);
    if (next && next !== dirKey) addEdge(self, next);
  }
  const rank = rel => {
    const n = chapterNumber(rel);
    return n === null ? Number.MAX_SAFE_INTEGER : n;
  };
  const byPriority = (a, b) => {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    return a < b ? -1 : a > b ? 1 : 0;
  };
  const ready = list.map(m => m.rel).filter(r => nodes.get(r).indeg === 0).sort(byPriority);
  const out = [];
  const done = new Set();
  while (ready.length) {
    const cur = ready.shift();
    out.push(cur);
    done.add(cur);
    for (const nxt of nodes.get(cur).edges) {
      const node = nodes.get(nxt);
      node.indeg--;
      if (node.indeg === 0) { ready.push(nxt); ready.sort(byPriority); }
    }
  }
  // 环（数据错误）兜底：把剩下的按已知优先级补齐，绝不丢页
  if (out.length !== list.length) {
    for (const rel of list.map(m => m.rel).sort(byPriority)) if (!done.has(rel)) out.push(rel);
    return out;
  }
  return out;
}

function filenameOrder(list) {
  return list.slice().sort((a, b) => {
    const na = chapterNumber(a.rel), nb = chapterNumber(b.rel);
    if (na === null && nb === null) return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
    if (na === null) return 1;
    if (nb === null) return -1;
    return na - nb;
  }).map(m => m.rel);
}

/**
 * 读取已有数据（唯一权威的成员来源）。
 * 迁移完成后正文里已经没有导航块了，成员资格不可能再靠扫正文得到。
 */
function readData() {
  try {
    return JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  } catch (e) {
    return {};
  }
}

/** 从 git 基线里读回迁移前的手写导航（仅一次性播种用） */
function readBaselineNav(ref) {
  const out = new Map();
  let list;
  try {
    // core.quotePath=false + -z：否则中文路径会被 ls-tree 转义成 \345\274\200 之类，git show 取不到
    list = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', '--name-only', ref], { cwd: ROOT, maxBuffer: 1 << 28 }).toString('utf8');
  } catch (e) {
    return out;
  }
  for (const rel of list.split('\0')) {
    if (!rel || !rel.endsWith('.md')) continue;
    let text;
    try {
      text = execFileSync('git', ['show', ref + ':' + rel], { cwd: ROOT, maxBuffer: 1 << 28 }).toString('utf8');
    } catch (e) { continue; }
    if (!text.includes(NAV_OPEN)) continue;
    const stripped = stripNavTail(text);
    if (stripped) out.set(rel, stripped);
  }
  return out;
}

function bootstrap({ dryRun, base }) {
  const files = walk(ROOT, []);
  const members = [];
  const notAtTail = [];
  for (const rel of files) {
    const text = readText(rel);
    if (!text.includes(NAV_OPEN)) continue;
    const stripped = stripNavTail(text);
    if (!stripped) { notAtTail.push(rel); continue; }
    members.push({ rel, text, ...stripped });
  }

  // 成员来源：已有 _data/series.json（权威） + 正文里还留着的手写导航（迁移中）
  //         + --base 指定基线里的手写导航（一次性播种）
  const existing = readData();
  const baseline = base ? readBaselineNav(base) : new Map();
  const memberRels = new Set(members.map(m => m.rel));
  for (const [rel, stripped] of baseline) {
    if (memberRels.has(rel)) continue;
    memberRels.add(rel);
    members.push({ rel, text: null, anchors: stripped.anchors });
  }

  // 目录 -> 成员列表。顺序来源优先级：已有数据 > 基线导航链 > 文件名
  const memberByRel = new Map(members.map(m => [m.rel, m]));
  const byDir = new Map();
  const pushMember = (dir, rel) => {
    const arr = byDir.get(dir) || [];
    if (!arr.some(x => x.rel === rel)) arr.push(memberByRel.get(rel) || { rel, writable: false, anchors: {} });
    byDir.set(dir, arr);
  };
  for (const [dirKey, urls] of Object.entries(existing)) {
    for (const u of urls) pushMember(dirKey.replace(/^\//, '').replace(/\/$/, ''), decodeURI(u.replace(/^\//, '').replace(/\/$/, '')) + '.md');
  }
  for (const m of members) pushMember(dirOf(m.rel), m.rel);

  const series = {};
  const anomalies = [];
  const orderSource = { kept: 0, chain: 0, filename: 0 };
  const orderMismatch = [];
  let removedLines = 0;
  let extraHr = 0;
  let prevIsDir = 0;

  for (const [dir, list] of byDir) {
    const dirKey = '/' + (dir ? dir + '/' : '');
    const alreadyOrdered = Boolean(existing[dirKey]);
    for (const m of list) {
      // 「上一章」指向目录本身是历史 bug：把它当作没有上一章，链就能接上
      if (m.anchors && m.anchors.prev && m.anchors.prev === dirKey) {
        prevIsDir++;
        anomalies.push({ rel: m.rel, kind: 'prev-points-to-dir-fixed' });
        delete m.anchors.prev;
      }
    }
    // 已有数据里的顺序是权威的（可能含人工排布，如前言在前、年份倒序），不再重排
    let order;
    if (alreadyOrdered) {
      order = existing[dirKey].map(u => decodeURI(u.replace(/^\//, '').replace(/\/$/, '')) + '.md');
      orderSource.kept++;
      for (const m of list) {
        if (!order.includes(m.rel)) order.push(m.rel);
      }
    } else {
      const chain = chainOrder(list, dirKey);
      const filenames = filenameOrder(list);
      order = chain;
      if (chain) { orderSource.chain++; } else { orderSource.filename++; order = filenames; anomalies.push({ dir: dirKey, kind: 'nav-chain-broken' }); }
      if (chain && chain.join('|') !== filenames.join('|')) {
        orderMismatch.push({ dir: dirKey, chain: chain.slice(0, 3), filename: filenames.slice(0, 3) });
      }
    }
    series[dirKey] = order.filter(rel => files.includes(rel)).map(urlOf);
    for (const m of list) {
      removedLines += m.removedLines || 0;
      extraHr += m.extraHr || 0;
      // 保险丝：只有真正从磁盘读到正文、且剥完后仍含标题的，才允许回写。
      // 迁移完成后正文里没有导航块了，这里天然不会触发，也不会把文件写空。
      const safe = typeof m.text === 'string' && m.text.length > 0 && m.text.includes('\n# ');
      if (dryRun || !safe) continue;
      writeText(m.rel, m.text);
    }
  }

  if (!dryRun) {
    const sorted = {};
    for (const k of Object.keys(series).sort()) sorted[k] = series[k];
    fs.writeFileSync(DATA_PATH, JSON.stringify(sorted, null, 2) + '\n', 'utf8');

    // 渲染用的查表：以 page.path 为键直接取 prev/dir/next。
    // 不用 page.url 当键——Jekyll 渲染时 page.url 是百分号编码的（/gis/.../%E7%AC%AC02...），
    // 数据里是原始中文，两者永远不相等，导航会静默消失（真实踩过的坑）。
    const nav = {};
    for (const [dirKey, urls] of Object.entries(sorted)) {
      urls.forEach((url, i) => {
        const rel = decodeURI(url.replace(/^\//, '').replace(/\/$/, '')) + '.md';
        nav[rel] = {
          dir: dirKey,
          prev: i > 0 ? urls[i - 1] : null,
          next: i < urls.length - 1 ? urls[i + 1] : null,
        };
      });
    }
    fs.writeFileSync(NAV_PATH, JSON.stringify(nav, null, 2) + '\n', 'utf8');
  }

  return {
    mode: dryRun ? 'dry-run' : 'write',
    mdScanned: files.length,
    navFiles: members.length,
    seriesDirs: Object.keys(series).length,
    removedLines,
    orderSource,
    orderMismatchCount: orderMismatch.length,
    orderMismatchSample: orderMismatch.slice(0, 6),
    prevPointsToDir: prevIsDir,
    duplicateHrRemoved: extraHr,
    notAtTailCount: notAtTail.length,
    notAtTail: notAtTail.slice(0, 5),
    anomalyCount: anomalies.filter(a => a.kind === 'nav-chain-broken').length,
    brokenChainDirs: anomalies.filter(a => a.kind === 'nav-chain-broken').map(a => a.dir).slice(0, 10),
  };
}

function check() {
  if (!fs.existsSync(DATA_PATH)) return { ok: false, problemCount: 1, problems: ['_data/series.json 缺失'] };
  const data = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  const files = new Set(walk(ROOT, []));
  const problems = [];
  const claimed = new Set();
  for (const [key, urls] of Object.entries(data)) {
    if (!Array.isArray(urls) || !urls.length) { problems.push(key + '：章节为空'); continue; }
    const rels = urls.map(u => decodeURI(u.replace(/^\//, '').replace(/\/$/, '')) + '.md');
    // 年份开头的文章（2025-xxx）按时间倒序排，不是章节号，不套递增规则
    const isChronological = rels.map(chapterNumber).some(n => n !== null && n >= 1900);
    let prev = -1;
    for (const rel of rels) {
      if (!files.has(rel)) problems.push('数据登记了不存在的文件：' + rel);
      if (claimed.has(rel)) problems.push('章节重复登记：' + rel);
      claimed.add(rel);
      const n = chapterNumber(rel);
      if (n === null || isChronological) continue;
      if (n < prev) problems.push('章节顺序回退：' + rel);
      prev = n;
    }
  }
  for (const rel of files) {
    if (readText(rel).includes(NAV_OPEN)) problems.push('残留手写导航：' + rel);
  }
  return { ok: !problems.length, series: Object.keys(data).length, chapters: claimed.size, problemCount: problems.length, problems: problems.slice(0, 20) };
}

const cmd = process.argv[2];
if (cmd === 'bootstrap') {
  const baseIdx = process.argv.indexOf('--base');
  const base = baseIdx >= 0 && process.argv[baseIdx + 1] ? process.argv[baseIdx + 1] : null;
  console.log(JSON.stringify(bootstrap({ dryRun: process.argv.includes('--dry-run'), base }), null, 2));
} else if (cmd === 'check') {
  const r = check();
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
} else {
  console.error('用法：node scripts/series-data.js <bootstrap|check> [--dry-run]');
  process.exit(2);
}
