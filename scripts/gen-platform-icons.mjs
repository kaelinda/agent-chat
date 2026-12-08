// 从 @lobehub/icons（MIT）提取各 AI 平台的单色图标，生成 public/platform-icons.js。
// 项目运行时保持零依赖：图标在构建期渲染成静态 SVG 字符串，前端只读全局变量。
//
// 用法：npm run gen:icons
// 依赖只在开发期需要（devDependencies），产物已提交，部署不需要 node_modules。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/@lobehub/icons/package.json'), 'utf8'));

// 项目 platform 取值 → lobe-icons 目录名。chatgpt 用 OpenAI 的标记。
// instinct / other 库中没有对应图标，交给前端走首字母兜底，不硬凑。
const MAP = {
  openclaw: 'OpenClaw',
  claude_code: 'ClaudeCode',
  claude: 'Claude',
  grok: 'Grok',
  chatgpt: 'OpenAI',
  codex: 'Codex',
  muse: 'Muse',
  workbuddy: 'WorkBuddy',
  qwen: 'Qwen',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
  cursor: 'Cursor',
  copilot: 'Copilot',
  manus: 'Manus',
  doubao: 'Doubao',
  kimi: 'Kimi',
  trae: 'Trae',
};

// 只保留渲染需要的属性；尺寸交给 CSS 控制，title 由外层容器的 title 属性承担。
const KEEP_ROOT = ['viewBox', 'fill', 'fill-rule'];
const KEEP_PATH = ['d', 'fill-rule', 'clip-rule', 'opacity'];

/** 取出 <tag ...> 上的指定属性。 */
function attrsOf(tag, keep) {
  const out = [];
  for (const name of keep) {
    const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
    if (m) out.push(`${name}="${m[1]}"`);
  }
  return out.join(' ');
}

/**
 * 把 SSR 输出压成最小 SVG。
 * - 去掉 <title>（外层已有 title，避免悬停提示重复）
 * - 去掉 <defs>/clipPath：实测只有 OpenClaw 用到，且裁剪区是整张画布（M0 0h24v24H0z），等于没裁
 * - 去掉 width/height/style：尺寸由 CSS 决定
 */
function minify(html) {
  const viewBox = html.match(/viewBox="([^"]+)"/)?.[1];
  if (!viewBox) throw new Error('渲染结果缺少 viewBox');

  const body = html
    .replace(/<title>[\s\S]*?<\/title>/g, '')
    .replace(/<defs>[\s\S]*?<\/defs>/g, '')
    .replace(/clip-path="url\(#[^"]*\)"/g, '')
    .replace(/<g[^>]*>/g, '')
    .replace(/<\/g>/g, '');

  const paths = [...body.matchAll(/<path([^>]*)>/g)].map(([, tag]) => {
    const a = attrsOf(tag, KEEP_PATH);
    if (!/\sd="/.test(` ${a}`)) throw new Error('path 缺少 d');
    return `<path ${a}/>`;
  });
  if (!paths.length) throw new Error('渲染结果没有 path');

  // fill 统一交给 CSS 的 currentColor，根上只留 viewBox 与 fill-rule
  const rootAttrs = attrsOf(html.slice(0, html.indexOf('>')), KEEP_ROOT.filter((k) => k !== 'fill'));
  return `<svg ${rootAttrs} fill="currentColor" aria-hidden="true">${paths.join('')}</svg>`;
}

const icons = {};
for (const [key, dir] of Object.entries(MAP)) {
  const file = path.join(ROOT, 'node_modules/@lobehub/icons/es', dir, 'components/Mono.mjs');
  if (!fs.existsSync(file)) throw new Error(`找不到图标：${dir}（@lobehub/icons 版本可能变了）`);
  const mod = await import(pathToFileURL(file).href);
  icons[key] = minify(renderToStaticMarkup(createElement(mod.default, { size: 24 })));
}

const out = `/* 自动生成，请勿手改 —— 改映射或升级图标库后运行 npm run gen:icons
   来源：@lobehub/icons@${PKG.version}（${PKG.license}），单色标记，运行时零依赖。 */
window.PLAT_ICONS = ${JSON.stringify(icons, null, 2)};
`;

const target = path.join(ROOT, 'public/platform-icons.js');
fs.writeFileSync(target, out);
console.log(`已生成 ${path.relative(ROOT, target)}：${Object.keys(icons).length} 个图标，${(out.length / 1024).toFixed(1)} KB`);
