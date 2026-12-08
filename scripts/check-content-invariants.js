#!/usr/bin/env node
/**
 * 内容不变式检查（零依赖，Node >= 14）
 *
 * 把历史上真实修过的几类 bug 固化成永久检查：
 *   1. 正文里的裸 {{ … }}：Jekyll 会当 Liquid 执行，历史上两次因此构建失败；
 *   2. 系列索引页的「共 N 章」与磁盘章节数不符：章数会漂；
 *   3. 索引页链到了不属于本系列的页面，或同一章节重复出现。
 *
 * 代码围栏内与 {% raw %}…{% endraw %} 内按渲染语义不算模板，跳过。
 *
 * 用法：node scripts/check-content-invariants.js     （有问题时退出码 1）
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['.git', '_site', 'node_modules', 'vendor', '.bundle', '.idea', 'scripts', 'docs']);
const EXCLUDE_TOP = new Set(['_layouts', '_includes', '_data', 'assets']);

const problems = [];
const add = (file, msg) => problems.push(file + ': ' + msg);

/**
 * 允许出现裸 Liquid 的位置（键为「相对路径:行号」）。
 * 只登记确实要由 Jekyll 求值的地方；正文里想展示 {{ }} 字面量必须走 raw 或行内代码，
 * 否则读者看到的是模板执行结果而不是示例。
 */
const LIQUID_BY_DESIGN = new Set([
  'about.md:39',   // 教程系列总数：{{ total_series }}
  'about.md:42',   // 分组标题：{{ section.icon }} / {{ section.title }}
  'about.md:44',   // 系列条目：{{ item.title }} / {{ item.url }}
  'about.md:102',  // 计数复述
]);

function walk(dir, acc) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    if (dir === ROOT && EXCLUDE_TOP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (entry.name.endsWith('.md')) acc.push(path.relative(ROOT, full).split(path.sep).join('/'));
  }
  return acc;
}

/** 去掉 fenced code 与 {% raw %} 区段，只留会被 Jekyll 当模板渲染的文本 */
function templateVisible(text) {
  const out = [];
  let inFence = false;
  let fenceMarker = '';
  let inRaw = false;
  for (const line of text.split(/\r?\n/)) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!inFence && fence) { inFence = true; fenceMarker = fence[1][0]; out.push(''); continue; }
    if (inFence) {
      if (fence && fence[1][0] === fenceMarker) { inFence = false; fenceMarker = ''; }
      out.push('');
      continue;
    }
    if (!inRaw && /\{%-?\s*raw\s*-?%\}/.test(line)) { inRaw = true; out.push(''); continue; }
    if (inRaw) {
      if (/\{%-?\s*endraw\s*-?%\}/.test(line)) inRaw = false;
      out.push('');
      continue;
    }
    out.push(line);
  }
  return out;
}

const files = walk(ROOT, []);
let seriesByDir = {};
try { seriesByDir = JSON.parse(fs.readFileSync(path.join(ROOT, '_data', 'series.json'), 'utf8')); } catch (e) { }

for (const rel of files) {
  const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const visible = templateVisible(raw);

  visible.forEach((line, i) => {
    if (!/\{\{/.test(line)) return;
    const key = rel + ':' + (i + 1);
    if (LIQUID_BY_DESIGN.has(key)) return;
    add(rel, '第 ' + (i + 1) + ' 行出现裸 {{，Jekyll 会当 Liquid 执行；请用 {% raw %} 包裹或改写为行内代码');
  });

  const isIndex = rel === 'index.md' || rel.endsWith('/index.md');
  if (!isIndex) continue;
  const dir = path.posix.dirname(rel);
  const dirKey = '/' + (dir === '.' ? '' : dir + '/');
  const urls = seriesByDir[dirKey];
  if (!urls) continue;

  // 「共 N 章」数的是章，不含前言/附录，所以只统计文件名匹配章节号的页面
  const chapterTotal = urls.filter(u => /(?:^|\/)(?:第\d+章|\d+[-_.．])/.test(decodeURI(u).replace(/\/$/, '') + '.md')).length;
  const counter = raw.match(/共\s*(\d+)\s*章/);
  if (counter && Number(counter[1]) !== chapterTotal) {
    add(rel, '「共 ' + counter[1] + ' 章」与磁盘上的 ' + chapterTotal + ' 章不一致');
  }

  // 重复只在一个连续的列表块内算错：索引页会在「推荐阅读路线」里再引一遍相同章节，
  // 正文也会反复引用同一附录，这些都是设计。真正会出问题的是同一份清单里列出两次。
  const linked = new Set();
  let block = [];
  const flush = () => {
    const seen = new Set();
    for (const u of block) {
      if (seen.has(u)) add(rel, '同一列表内章节链接重复：' + u);
      seen.add(u);
    }
    block = [];
  };
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*[-*]\s+/.test(line)) {
      // 只把「整条就是一个链接（可带破折号注解）」的列表项当作章节条目；
      // 正文里「引用前请按[附录D]核对」这类行内引用不算清单项。
      const bare = /^\s*[-*]\s+\[[^\]]+\]\(https:\/\/znlgis\.github\.io([^)\s]*)\)\s*(?:—|——|：).*$/.test(line)
        || /^\s*[-*]\s+\[[^\]]+\]\(https:\/\/znlgis\.github\.io([^)\s]*)\)\s*$/.test(line);
      if (bare) {
        for (const m of line.matchAll(/\]\((https:\/\/znlgis\.github\.io([^)\s]*))\)/g)) {
          const u = decodeURI(m[2]);
          if (!u.startsWith(dirKey) || u === dirKey || !u.endsWith('/')) continue;
          block.push(u);
          linked.add(u);
        }
      }
      continue;
    }
    flush();
    for (const m of line.matchAll(/\]\((https:\/\/znlgis\.github\.io([^)\s]*))\)/g)) {
      const u = decodeURI(m[2]);
      if (!u.startsWith(dirKey) || u === dirKey || !u.endsWith('/')) continue;
      linked.add(u);
    }
  }
  flush();

  const known = new Set(urls);
  for (const u of linked) if (!known.has(u)) add(rel, '索引页链到了不属于本系列的章节：' + u);
}

// ---- 渲染接线：导航数据与 include 必须真的被布局引用，否则数据再对也渲染不出东西 ----
// （这正是「数据与正文都干净、线上却没有导航」的失效方式：布局没接上）
const layoutPath = path.join(ROOT, '_layouts', 'default.html');
const includePath = path.join(ROOT, '_includes', 'chapter-nav.html');
if (!fs.existsSync(includePath)) {
  add('_includes/chapter-nav.html', '章节导航 include 不存在');
} else {
  const include = fs.readFileSync(includePath, 'utf8');
  if (!include.includes('site.data.chapter_nav')) add('_includes/chapter-nav.html', '导航 include 没有读取 site.data.chapter_nav');
  // 用 page.url 当键会静默失效（渲染时是百分号编码），必须以 page.path 查表
  if (/site\.data\.chapter_nav\[\s*page\.url\s*\]/.test(include)) add('_includes/chapter-nav.html', '导航 include 用 page.url 查表：渲染时是百分号编码，会静默失效');
  if (!include.includes('chapter-nav__prev')) add('_includes/chapter-nav.html', '导航 include 没有渲染 prev/next 链接');
}
if (!fs.existsSync(layoutPath)) {
  add('_layouts/default.html', '默认布局不存在');
} else {
  const layout = fs.readFileSync(layoutPath, 'utf8');
  if (!/\{%-?\s*include\s+chapter-nav\.html\s*-?%\}/.test(layout)) {
    add('_layouts/default.html', '默认布局没有引入 chapter-nav.html：导航数据再正确也不会渲染');
  }
}

if (!problems.length) {
  console.log('内容不变式检查通过：' + files.length + ' 个 Markdown 文件');
  process.exit(0);
}
console.error('内容不变式检查失败：' + problems.length + ' 处问题\n');
for (const line of problems.slice(0, 40)) console.error('  ' + line);
if (problems.length > 40) console.error('\n  ... 还有 ' + (problems.length - 40) + ' 处未显示');
process.exit(1);
