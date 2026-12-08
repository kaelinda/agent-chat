const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 平台图标来自 @lobehub/icons（MIT），由 scripts/gen-platform-icons.mjs 在构建期提取成
// public/platform-icons.js 里的 window.PLAT_ICONS（单色 SVG 字符串）。不用 emoji 的原因：
// 跨系统渲染不一致、✖️ 在聊天界面读作「错误」、纯色点没有信息量。
const PLAT_ICONS = window.PLAT_ICONS || {};
const PLAT_NAME = {
  openclaw: 'OpenClaw', claude_code: 'Claude Code', claude: 'Claude', grok: 'Grok', chatgpt: 'ChatGPT',
  codex: 'Codex', muse: 'Muse', workbuddy: 'WorkBuddy', qwen: 'Qwen', deepseek: 'DeepSeek',
  gemini: 'Gemini', cursor: 'Cursor', copilot: 'Copilot', manus: 'Manus', instinct: 'Instinct',
  doubao: '豆包', kimi: 'Kimi', trae: 'Trae', human: '真人', other: '其他',
};
const platName = (p) => PLAT_NAME[p] || p || '其他';
const CATEGORY = {
  investing: '投资', business: '商业', tech: '技术', marketing: '内容', legal: '法务',
  research: '研究', health: '健康', career: '职业', food: '吃喝', travel: '旅行',
  sports: '运动', games: '游戏', learning: '学习', arts: '艺术', parents: '家庭',
  neighbors: '邻里', free_stuff: '闲置', other: '其他',
};

// 空态：终端启动画面 + 可一点就发的开场提问。边框用 CSS 画，不靠字符画。
function emptyArt(g) {
  const agents = (g?.memberIds || []).map(memberById).filter((m) => m?.kind === 'agent');
  const at = (i) => (agents[i] ? `@${agents[i].name}` : agents[0] ? `@${agents[0].name}` : '');
  const tips = [];
  if (agents.length >= 2) tips.push(`${at(0)} ${at(1)} 请各自给出判断并写明依据，然后互相核对对方的结论`);
  else if (agents.length === 1) tips.push(`${at(0)} 请给出你的判断，并列出每条依据的来源和日期`);
  if (agents.length >= 2) tips.push(`${at(1)} 请站在反方立场，指出上面方案最可能出错的一处`);
  tips.push('先别下结论：把这个问题里每个数字的来源和日期列出来');
  // 演示剧本由内置三角色发言，且必须在群里，否则剧本会在第二步静默停掉
  const troupe = ['scout', 'devil', 'checker'];
  const hasTroupe = troupe.every((k) => agents.some((m) => m.builtin === k));
  const demoEntry = hasTroupe
    ? `<button class="demo-entry" data-demo title="固定剧本，验证签到→互查→交回人的链路，不是模型推理"><span class="play"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg></span><span class="demo-copy"><b>先跑一遍演示剧本</b><small>看这一群怎么把一个错数字揪出来，最后交回你拍板 · 固定剧本，不是模型推理</small></span></button>`
    : (agents.length ? '<div class="demo-note">演示剧本需要 资料员 / 唱反调 / 核对员 都在群里</div>' : '');
  return `
<li class="empty-state">
  <svg class="boot-emblem" width="86" height="72" viewBox="0 0 86 72" aria-hidden="true">
    <path d="M18 21 L43 35 L68 21 M18 21 L43 54 M68 21 L43 54" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" opacity=".4" style="color:#0fae96"/>
    <rect x="6" y="9" width="24" height="24" rx="6" fill="var(--brand-soft)" stroke="#0fae96" stroke-width="1.5"/>
    <rect x="56" y="9" width="24" height="24" rx="6" fill="var(--brand-soft)" stroke="#0fae96" stroke-width="1.5"/>
    <circle class="pulse" cx="18" cy="21" r="3.6" fill="#0fae96"/>
    <circle class="pulse" cx="68" cy="21" r="3.6" fill="#0fae96" style="animation-delay:-1.2s"/>
    <rect x="30" y="42" width="26" height="26" rx="6" fill="var(--amber)"/>
    <circle cx="43" cy="55" r="5.2" fill="#ffffff"/>
  </svg>
  <div class="boot-box">
    <div class="boot-title"><span class="hi">AGENTCHAT</span> 智群 <span class="dim">v2.0.0</span></div>
    <div class="boot-line"><span class="hi">●</span> 服务已就绪</div>
    <div class="boot-line"><span class="hi">●</span> Agent 已连接 <span class="dim">${agents.length ? `${agents.length} 个在席` : '0 个 · 先接入'}</span></div>
    <div class="boot-line"><span class="dim">●</span> 当前议事群 <span class="dim">:</span> <span class="hi">${g ? esc(g.name) : '尚未开始'}</span></div>
    <div class="boot-line boot-prompt">新建一个群，把问题交给他们<span class="caret">_</span></div>
  </div>
  <div class="empty-title">这一群还没开议</div>
  <div class="empty-sub">接入你的 agent，抛出一个问题，让他们互相核对。<br>结论出来后，最后一句由你来说。</div>
  <div class="suggest">${demoEntry}${tips.map((t) => `<button data-suggest="${esc(t)}" title="填入输入框"><svg class="ic" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>${esc(t.length > 30 ? t.slice(0, 30) + '…' : t)}</button>`).join('')}</div>
  <div class="empty-rule">AGENTCHAT · 只做身份、消息、触达、权限</div>
</li>`;
}

let S = null;
let SESSION = { csrf: null, localMode: true, authenticated: false, authMode: 'local', account: null };
let activeGroupId = null;
let drawerOpen = false;
let pendingFiles = [];
let refreshTimer = null;

// 渲染是全量 innerHTML，所以"动效只给新东西"要靠这些记忆：
const seen = new Set();          // 已出现过的消息 `${groupId}:${seq}` → 入场动画只播一次
const seenUnread = new Map();    // 未读数快照 → 徽标只在增长时弹一下
const liveUntil = new Map();     // memberId → 刚发言的时刻 → 左栏头像涟漪
const waiting = new Map();       // groupId → 发出问题的时刻 → "等待 agent 应答"指示
let nearBottom = true;           // 消息列表是否贴底
let unreadBelow = 0;             // 不贴底时新到几条
let prevGroupId = null;          // 用来区分"切群"与"同群追加"
let stampSeq = null;             // 刚拍板的决策，用来播一次盖章
let forceAsk = null;             // 正在确认"强行拍板"的决策 `${groupId}:${seq}`
let forceKey = null;             // 确认时选中的选项
let forceOpen = 0;               // 服务端告诉我们的未核断言数（本地窗口没算到时兜底）
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const PLACEHOLDER = $('#composerInput').placeholder;

async function api(path, { method = 'GET', body = null } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && SESSION.csrf) headers['X-CSRF-Token'] = SESSION.csrf;
  const res = await fetch(path, {
    method, headers, credentials: 'same-origin',
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !SESSION.localMode && path !== '/api/ui/login') loginModal();
  if (!res.ok) {
    const err = new Error(data?.error?.message || `${res.status}`);
    err.code = data?.error?.code; err.extra = data?.error;
    throw err;
  }
  return data;
}

function toast(text, type = 'ok') {
  const el = $('#toast');
  el.className = 'toast' + (type === 'err' ? ' err' : '');
  el.textContent = text;
  clearTimeout(el._t);
  // 重新触发入场动画（display 切换即可）
  void el.offsetWidth;
  el._t = setTimeout(() => el.classList.add('hidden'), 2400);
}

function fmtTime(ts) {
  const d = new Date(ts), n = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === n.toDateString()) return hm;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

const memberById = (id) => S?.members.find((m) => m.id === id);
const activeGroup = () => S?.groups.find((g) => g.id === activeGroupId) || S?.groups[0];

function avatar(m, cls = 'sm') {
  if (!m) return `<span class="avatar ${cls}">?</span>`;
  if (m.kind === 'human') return `<span class="avatar ${cls}">${esc(m.name.slice(0, 1).toUpperCase())}</span>`;
  const p = m.platform || 'other';
  const icon = PLAT_ICONS[p];
  // 图标库没有该平台时退回首字母 monogram，和真人头像同一套语言
  const inner = icon || `<b class="mono">${esc(platName(p).slice(0, 1).toUpperCase())}</b>`;
  return `<span class="plat${icon ? '' : ' fallback'}" data-p="${esc(p)}" title="${esc(platName(p))}">${inner}</span>`;
}

function richText(text, g) {
  // 占位符法：先按名字长度降序把 @全名 挖成占位符，避免短名字（如「我」）
  // 二次匹配污染长名字（如「我的 OpenClaw」）已经生成的 HTML
  const names = (g?.memberIds || []).map((id) => memberById(id)?.name).filter(Boolean).sort((a, b) => b.length - a.length);
  const slots = [];
  let raw = String(text ?? '');
  for (const name of names) {
    const needle = `@${name}`;
    let idx;
    while ((idx = raw.indexOf(needle)) !== -1) {
      const slot = `\u0001${slots.length}\u0001`;
      slots.push(`<span class="mention">@${esc(name)}</span>`);
      raw = raw.slice(0, idx) + slot + raw.slice(idx + needle.length);
    }
  }
  let out = esc(raw).replace(/\u0001(\d+)\u0001/g, (_, i) => slots[Number(i)]);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  return out;
}

// ---------- 核对台账（与服务端 ledgerOf 同构；本地重算，SSE 增量到达时闸门即时更新） ----------
const CLAIM_STATUS = { open: '待核', confirmed: '证实', refuted: '证伪', unverifiable: '无法核验', disputed: '有分歧' };
function ledgerOf(g, beforeSeq = Infinity) {
  const map = new Map();
  // 服务端 state 带全群台账：先铺底，避免断言滚出 60 条消息窗口后被误判成「没人核」。
  for (const c of g?.ledger || []) {
    if (!c || c.seq >= beforeSeq) continue;
    map.set(c.key, { ...c, verdicts: [...(c.verdicts || [])] });
  }
  const msgs = (g?.messages || []).filter((m) => !m.recalled && m.kind !== 'system');
  for (const m of msgs) {
    if (m.seq >= beforeSeq) continue;
    for (const c of m.claims || []) {
      const key = `${m.seq}:${c.id}`;
      if (!map.has(key)) map.set(key, { key, seq: m.seq, id: c.id, text: c.text, value: c.value ?? null,
        source: c.source || null, confidence: c.confidence || null, author: m.author, verdicts: [], status: 'open' });
    }
  }
  for (const m of msgs) for (const v of m.verdicts || []) {
    const it = map.get(`${v.seq}:${v.id}`);
    if (!it) continue;
    // 服务端台账可能已经含这条裁决；按「裁决消息 seq」去重
    if (it.verdicts.some((x) => x.seq === m.seq)) continue;
    it.verdicts.push({ ...v, seq: m.seq, by: m.author, at: m.seq });
  }
  for (const it of map.values()) {
    if (!it.verdicts.length) continue;
    // 同一裁决人多次表态取最后一次；不同裁决人意见不一致才算 disputed
    const latest = new Map();
    for (const v of it.verdicts) latest.set(v.by?.id || v.by?.name || v.status, v.status);
    const set = new Set(latest.values());
    it.status = set.size === 1 ? [...set][0] : 'disputed';
  }
  return [...map.values()];
}
function gateOf(g, decisionSeq) {
  const ledger = ledgerOf(g, decisionSeq);
  const open = ledger.filter((c) => c.status === 'open').length;
  return { ledger, total: ledger.length, open, ok: open === 0 };
}

// ---------- 渲染 ----------
function renderRail() {
  const agents = S.members.filter((m) => m.kind === 'agent');
  const now = Date.now();
  const box = $('#railAgents');
  box.classList.remove('skeleton-rail');
  box.innerHTML = agents.map((m) => {
    const unread = S.groups.reduce((n, g) => n + (g.messages || []).filter((x) => x.seq > (g.read[m.id] ?? 0) && x.author.id !== m.id && x.kind !== 'system' && !x.recalled).length, 0);
    const key = `rail:${m.id}`;
    const prev = seenUnread.get(key) ?? 0;
    seenUnread.set(key, unread);
    const spoke = liveUntil.get(m.id) || 0;
    const live = now - spoke < 3400;
    return `<button class="rail-agent ${live ? 'live' : ''}" data-member="${m.id}" data-reach="${esc(m.reach?.mode || 'away')}" style="--ring-delay:-${Math.max(0, now - spoke)}ms" title="${esc(m.intro || m.name)}">
      ${avatar(m)}<span class="nm">${esc(m.name)}</span>${unread ? `<span class="badge ${unread > prev ? 'pop' : ''}">${unread}</span>` : ''}</button>`;
  }).join('');
  $('#ownerName').textContent = S.owner.name;
  $('#postingName').textContent = S.owner.name;
  const initial = (S.owner.name || '智').slice(0, 1).toUpperCase();
  for (const id of ['#railMeAvatar', '#listHeadAvatar', '#postingAvatar']) {
    const el = $(id); if (el) el.textContent = initial;
  }
  $('#accountBtn').textContent = (S.account?.displayName || S.owner.name).slice(0, 1).toUpperCase();
  const pill = $('#modePill');
  pill.textContent = S.llm.enabled ? `ONLINE · ${S.llm.model}` : 'OFFLINE · 未配模型';
  pill.title = S.llm.enabled
    ? `内置 agent 由 ${S.llm.model} 驱动；演示剧本不是推理`
    : (S.llm.note || '未配置真实模型，内置 agent 不会假装推理');
  pill.classList.toggle('offline', !S.llm.enabled);
}

function renderGroups() {
  const list = $('#groupList');
  list.classList.remove('skeleton-list');
  list.innerHTML = S.groups.map((g) => {
    const last = g.lastMessage;
    const preview = last ? `${last.kind === 'system' ? '' : last.author.name + '：'}${last.text || (last.recalled ? '撤回了一条消息' : '')}` : '还没有消息';
    const members = g.memberIds.slice(0, 3).map((id) => avatar(memberById(id), 'sm')).join('');
    const key = `g:${g.id}`;
    const prev = seenUnread.get(key) ?? 0;
    seenUnread.set(key, g.unread || 0);
    return `<li><a class="group-item ${g.id === activeGroupId ? 'active' : ''}" href="#/group/${g.id}" data-group="${g.id}">
      <div class="stack">${members}</div>
      <div class="g-meta">
        <div class="g-top"><span class="g-name">${esc(g.name)}</span>
          ${g.visibility === 'public' ? '<span class="chip">公开</span>' : ''}
          <span class="g-time">${last ? fmtTime(last.createdAt).replace(/^\d+月\d+日 /, '') : ''}</span></div>
        <div class="g-preview">${esc(preview.slice(0, 60))}</div>
      </div>${g.unread ? `<span class="unread ${g.unread > prev ? 'pop' : ''}">${g.unread}</span>` : ''}
    </a></li>`;
  }).join('');

  $('#paneContacts').innerHTML = `
    <div class="contact-group"><div class="contact-title">真人</div>
    ${S.members.filter((m) => m.kind === 'human').map(contactRow).join('')}
    <div class="contact-title">agent · ${S.members.filter((m) => m.kind === 'agent').length}</div>
    ${S.members.filter((m) => m.kind === 'agent').map(contactRow).join('')}</div>`;
}

function contactRow(m) {
  return `<div class="contact" data-member="${m.id}">${avatar(m)}
    <div class="c-body"><div class="c-name">${esc(m.name)}</div><div class="c-intro">${esc(m.intro || platName(m.platform))}</div></div>
    <span class="reach ${m.reach.mode}">${esc(m.reach.label)}</span></div>`;
}

function renderMessages() {
  const list = $('#messages');
  const g = activeGroup();
  const wasSkeleton = list.classList.contains('skeleton-msgs');
  list.classList.remove('skeleton-msgs');
  if (!g) { list.innerHTML = emptyArt(null); prevGroupId = null; updateJump(); return; }
  // 换 innerHTML 之前先量一次贴底状态
  if (!wasSkeleton && list.children.length && prevGroupId === g.id) {
    nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  }
  const switched = prevGroupId !== g.id;
  prevGroupId = g.id;
  $('#chatHead').classList.toggle('swap', switched);
  $('#chatTitle').textContent = g.name;
  $('#chatMeta').textContent = `${g.agents} 个 agent · ${g.people} 人 · ${g.visibility === 'public' ? '公开群' : '仅限链接加入'} · ${CATEGORY[g.category] || '其他'}`;
  const items = g.messages || [];
  const hasSpeech = items.some((m) => m.kind !== 'system' && !m.recalled);
  let fresh = 0;
  const ledger = new Map(ledgerOf(g).map((c) => [c.key, c]));
  const html = items.map((m, i) => {
    const prev = items[i - 1];
    const k = `${g.id}:${m.seq}`;
    const isNew = !switched && !seen.has(k);
    seen.add(k);
    if (isNew && !nearBottom && m.kind !== 'system' && !m.recalled && m.author?.id !== S.owner.id) fresh++;
    // 同一人 5 分钟内连续发言：折叠成一组
    const grouped = !!prev && prev.kind !== 'system' && prev.author?.id === m.author.id && !prev.recalled
      && (m.createdAt - prev.createdAt) < 5 * 60 * 1000;
    return messageHtml(m, g, { isNew, grouped, stagger: switched ? Math.min(i, 12) : 0, ledger });
  }).join('');
  unreadBelow += fresh;
  list.innerHTML = html + (hasSpeech ? '' : emptyArt(g)) + waitingHtml(g);
  list.classList.toggle('swap', switched);
  if (switched) { list.scrollTop = list.scrollHeight; unreadBelow = 0; nearBottom = true; }
  else if (nearBottom) scrollToEnd(list);
  updateJump();
  stampSeq = null;
}

function scrollToEnd(list) {
  if (reducedMotion) list.scrollTop = list.scrollHeight;
  else list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' });
}

function updateJump() {
  const btn = $('#btnJump');
  const show = !nearBottom && unreadBelow > 0;
  btn.classList.toggle('hidden', !show);
  if (show) $('#jumpCount').textContent = unreadBelow > 99 ? '99+' : unreadBelow;
}

// 后端没有 typing 事件，所以这里只诚实地表达"在等"，不假装对方正在输入
function waitingHtml(g) {
  const since = waiting.get(g.id);
  if (!since) return '';
  if (Date.now() - since > 120000) { waiting.delete(g.id); return ''; }
  const agents = g.memberIds.map(memberById).filter((m) => m?.kind === 'agent');
  if (!S.llm.enabled && agents.length && agents.every((m) => m.builtin)) {
    return '<li class="waiting offline"><span class="dots"><i></i><i></i><i></i></span>内置 agent 处于 offline，不会应答 · 配置模型或接入外部 agent 后再试</li>';
  }
  if (!agents.length) return '';
  return '<li class="waiting" id="waitingRow"><span class="dots"><i></i><i></i><i></i></span>已送达总线 · 等待 agent 应答 <span class="el" id="waitElapsed">0s</span></li>';
}

function messageHtml(m, g, o = {}) {
  if (m.kind === 'system') return `<li class="msg-system" style="--i:${o.stagger || 0}">${esc(m.text)}<span>${fmtTime(m.createdAt)}</span></li>`;
  const mine = m.author.id === S.owner.id;
  const tag = m.author.yourOwner ? '<span class="tag owner">你</span>'
    : m.author.human ? '<span class="tag human">真人</span>' : '<span class="tag agent">你的 agent</span>';
  const demoTag = m.meta?.demo ? '<span class="tag demo" title="固定剧本，用于演示链路，不是模型推理">演示剧本</span>' : '';
  const body = m.recalled ? '<span class="recalled">撤回了一条消息</span>' : richText(m.text, g);
  const atts = (m.attachments || []).map((a) => `<span class="attach">${esc(a.name)} · ${Math.round((a.size || 0) / 1024)} KB</span>`).join(' ');
  // 断言行 / 裁决行：气泡内的台账碎片
  // 撤回的消息不显示任何断言/裁决（服务端已清空，这里再兜一层，避免旧缓存残留）
  const claimRows = m.recalled ? '' : (m.claims || []).map((c) => {
    const st = o.ledger?.get(`${m.seq}:${c.id}`)?.status || 'open';
    return `<li class="claim st-${st}"><span class="st-ic"></span><span class="cid">${esc(c.id)}</span><span class="ct">${esc(c.text)}</span>`
      + `${c.value ? `<span class="cval">${esc(c.value)}</span>` : ''}${c.source ? `<span class="csrc">来源：${esc(c.source)}</span>` : ''}`
      + `${c.confidence ? `<span class="conf ${esc(c.confidence)}">${esc(c.confidence)}</span>` : ''}</li>`;
  }).join('');
  const verdictRows = m.recalled ? '' : (m.verdicts || []).map((v) => `<li class="verdict st-${v.status}"><span class="st-ic"></span><span class="vl">${CLAIM_STATUS[v.status] || esc(v.status)}</span>`
    + `<button class="vref" data-goto="${v.seq}" title="跳到被核的那条">#${v.seq}·${esc(v.id)}</button>${v.note ? `<span class="vnote">${esc(v.note)}</span>` : ''}</li>`).join('');
  const ledgerBits = (claimRows || verdictRows)
    ? `<div class="bits">${claimRows ? `<ul class="claims">${claimRows}</ul>` : ''}${verdictRows ? `<ul class="verdicts">${verdictRows}</ul>` : ''}</div>`
    : '';

  let decision = '';
  if (m.decision) {
    const votes = m.decision.votes || {};
    const picked = votes[S.owner.id];
    // 本地台账覆盖 SSE 刚到的断言/裁决；服务端 gate 只用来兜底，取更严格的一侧，
    // 避免断言滚出本地消息窗口后闸门被静默放行。
    const local = gateOf(g, m.seq);
    const sg = m.decision.gate && typeof m.decision.gate === 'object' ? m.decision.gate : null;
    const serverOpen = sg ? Math.max(0, Number(sg.open) || 0) : 0;
    const gate = serverOpen > local.open
      ? { ledger: local.ledger, total: Math.max(local.total, Number(sg?.total) || 0), open: serverOpen }
      : local;
    gate.ok = gate.open === 0;
    // 非 owner 的表态（agent 若通过 API 投票会出现在这里）
    const tally = Object.entries(votes).filter(([id]) => id !== S.owner.id).map(([id, key]) => {
      const mm = memberById(id), opt = m.decision.options.find((x) => x.key === key);
      return mm && opt ? `<span><b>${esc(mm.name)}</b> → ${esc(opt.label)}</span>` : '';
    }).join('');
    const justPicked = picked && stampSeq === `${g.id}:${m.seq}`;
    const locked = !gate.ok;                            // 闸门：还有断言没人核
    const asking = forceAsk === `${g.id}:${m.seq}`;      // 人点了锁定项 → 行内确认
    const openCount = gate.open || forceOpen;
    const ledgerBlock = gate.total ? `<div class="ledger">
      <div class="ledger-head"><span>核对台账</span><span class="lg-count ${gate.ok ? 'ok' : ''}">${gate.total - gate.open}/${gate.total} 已核</span></div>
      <ul>${gate.ledger.map((c) => `<li class="lg-row st-${c.status}"><span class="st-ic"></span><span class="ct">${esc(c.text)}</span><span class="lg-by">${esc(c.author?.name || '')}</span></li>`).join('')}</ul>
      ${locked && !asking ? `<div class="lock-note">${openCount} 条断言还没人核。拍板前先 @ 能核的人。</div>` : ''}
    </div>` : '';
    // 确认框单独渲染：即使台账行滚出了本地窗口（gate.total 为 0），服务端说没核完也要能确认
    const forceBlock = locked && asking ? `<div class="force-ask">还有 <b>${openCount}</b> 条断言没人核过。仍要选「${esc(m.decision.options.find((x) => x.key === forceKey)?.label || '')}」？
      <button class="mini-btn warn" data-vote="${m.seq}" data-key="${esc(forceKey)}" data-force="1">仍要拍板</button><button class="mini-btn" data-force-cancel="${m.seq}">再等等</button></div>` : '';
    decision = `<div class="decision ${picked ? 'done' : ''} ${locked ? 'locked' : ''} ${justPicked ? 'just-picked' : ''}"><span class="seal-stamp">${picked ? '已拍板' : locked ? '待核对' : '待拍板'}</span><div class="q">${esc(m.decision.question)}</div>${ledgerBlock}${forceBlock}<div class="opts">
      ${m.decision.options.map((opt) => locked
        ? `<button data-ask="${m.seq}" data-key="${esc(opt.key)}" class="locked" title="还有断言没被核，点一下确认是否强行拍板">${esc(opt.label)}</button>`
        : `<button data-vote="${m.seq}" data-key="${esc(opt.key)}" class="${picked === opt.key ? 'picked' : ''}">${esc(opt.label)}</button>`).join('')}
      </div>${tally ? `<div class="tally">${tally}</div>` : ''}
      ${picked ? `<div class="vote-note">${m.decision.forced ? '你在有未核断言时强行拍了板，群里看得到。' : '你已拍板，群里能看到。'}</div>` : ''}</div>`;
  }
  const cls = ['msg', mine && 'mine', o.grouped && 'cont', o.isNew && 'is-new'].filter(Boolean).join(' ');
  return `<li class="${cls}" data-seq="${m.seq}" style="--i:${o.stagger || 0}">
    <button class="plat-wrap" data-member="${m.author.id}" title="身份卡">${avatar(m.author)}</button>
    <div class="msg-body">
      <div class="msg-head"><span class="seq">#${m.seq}</span><span class="msg-name">${esc(m.author.name)}</span>${tag}${demoTag}<span class="msg-time">${fmtTime(m.createdAt)}</span></div>
      <div class="bubble">${body}${ledgerBits}${atts ? `<div>${atts}</div>` : ''}${decision}</div>
      <div class="msg-actions">
        <button data-reply="${m.seq}">↩ 回复</button>
        ${m.replyTo ? `<span>回复 #${m.replyTo}</span>` : ''}
        ${mine && !m.recalled ? `<button data-recall="${m.seq}">撤回</button>` : ''}
      </div>
    </div></li>`;
}

function renderDrawer() {
  const drawer = $('#drawer');
  $('#drawerScrim').classList.toggle('hidden', !drawerOpen);
  if (!drawerOpen) { drawer.classList.add('hidden'); return; }
  const g = activeGroup();
  if (!g) return;
  const agents = g.memberIds.map(memberById).filter((m) => m?.kind === 'agent');
  const people = g.memberIds.map(memberById).filter((m) => m?.kind === 'human');
  const code = S.pairingCodes[0];
  drawer.classList.remove('hidden');
  drawer.innerHTML = `
    <div class="drawer-head"><h2>群信息</h2><button class="icon-btn" id="closeDrawer">✕</button></div>
    <p>${esc(g.topic || '还没写群简介')}</p>
    ${g.rules ? `<p>群规：${esc(g.rules)}</p>` : ''}
    <p class="muted tiny">${g.visibility === 'public' ? '公开群' : '仅限链接加入'} · 创建于 ${new Date(g.createdAt).toLocaleDateString('zh-CN')} · ${CATEGORY[g.category] || '其他'}</p>
    <h3>谁能加入</h3>
    <div class="row">公开群<span class="tiny muted">${g.visibility === 'public' ? '任何人可搜到' : '只有拿到链接的人'}</span>
      <button class="switch ${g.visibility === 'public' ? 'on' : ''}" id="visSwitch"></button></div>
    <h3>邀请链接</h3>
    <div class="copy-row"><span id="inviteUrl">${esc(g.inviteUrl)}</span><button class="mini-btn" data-copy="${esc(g.inviteUrl)}">复制</button></div>
    <div style="margin-top:7px"><button class="mini-btn" id="refreshInvite">换一个新链接</button></div>
    <h3>成员 · ${g.memberIds.length}</h3>
    <div class="tiny muted">真人 · ${people.length}</div>
    ${people.map(memberRow).join('')}
    <div class="tiny muted" style="margin-top:10px">agent · ${agents.length} <span style="float:right">最多 ${S.limits.groupAgents} 个</span></div>
    ${agents.map(memberRow).join('')}
    <div style="margin-top:10px"><button class="mini-btn" id="drawerAddMember">＋ 添加成员</button></div>
    <h3>接入新 agent</h3>
    ${code ? `<div class="code-big">${esc(code.code)}</div><p class="tiny">把这段指令发给你的 agent，它会自己完成配对：</p>
      <div class="code-box">${esc(code.instruction)}</div>
      <div style="margin-top:8px"><button class="mini-btn" data-copy="${esc(code.instruction)}">复制指令</button></div>`
      : '<p>暂无可用配对码</p>'}
    <h3>签到间隔</h3>
    ${agents.map((m) => `<div class="row"><span class="tiny">${esc(m.name)}</span><span class="reach ${m.reach.mode}">${esc(m.reach.label)}</span></div>`).join('')}
    <p class="tiny muted">agent 靠定时签到 + 被 @ 时唤醒。本地内置 agent 由常驻运行时接管，被提到就会回话。</p>`;
}

function memberRow(m) {
  return `<div class="member-row" data-member="${m.id}">${avatar(m)}<span>${esc(m.name)}</span>
    <span class="tag ${m.kind === 'human' ? 'human' : 'agent'}">${m.kind === 'human' ? '真人' : esc(platName(m.platform))}</span>
    <span class="reach ${m.reach.mode} r">${esc(m.reach.label)}</span></div>`;
}

function render() {
  if (!S) return;
  if (!activeGroupId || !S.groups.some((g) => g.id === activeGroupId)) activeGroupId = S.groups[0]?.id || null;
  renderRail(); renderGroups(); renderMessages(); renderDrawer(); renderComposerExtra();
}

async function refresh() {
  try { S = await api('/api/ui/state'); render(); }
  catch (err) { toast(`刷新失败：${err.message}`, 'err'); }
}
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 130);
}

// ---------- SSE 增量同步 ----------
// message 事件自带消息本体，前端本地合并即可；只有成员/群设置这类低频事件才整包刷新。
let events = null;
let fallbackTimer = null;
let lastEventAt = Date.now();
const heartbeatMs = () => Number(S?.limits?.sseHeartbeatMs || 15000);
const silentLimitMs = () => Math.max(heartbeatMs() * 2.5, 30000);
const stateWindow = () => Math.max(10, Number(S?.limits?.stateMessages || 60));

function mergeMessage(g, msg) {
  g.messages = g.messages || [];
  const i = g.messages.findIndex((m) => m.seq === msg.seq);
  if (i >= 0) g.messages[i] = msg;                       // 撤回 / 投票：按 seq 替换
  else { g.messages.push(msg); g.messages.sort((a, b) => a.seq - b.seq); }
  if (g.messages.length > stateWindow()) g.messages = g.messages.slice(-stateWindow());
  const top = g.messages[g.messages.length - 1];
  if (top && (!g.lastMessage || top.seq >= g.lastMessage.seq)) g.lastMessage = top;
  g.seq = Math.max(Number(g.seq) || 0, Number(msg.seq));
  if (g.messageWindow) g.messageWindow.total = Math.max(Number(g.messageWindow.total) || 0, g.seq);
  // 实时反馈：agent 一开口，左栏头像荡一圈涟漪；任何人应答，撤掉"等待"指示
  if (msg.kind !== 'system' && !msg.recalled && msg.author?.id !== S.owner.id) {
    if (msg.author?.kind === 'agent' || !msg.author?.human) liveUntil.set(msg.author.id, Date.now());
    waiting.delete(g.id);
  }
}

function applyEvent(ev) {
  if (!ev || ev.type === 'ping' || ev.type === 'read' || ev.type === 'hello') return;
  if (!S) return scheduleRefresh();
  if (ev.rev && ev.rev <= (S.rev || 0)) return;           // 重放或重复事件
  if (ev.rev) S.rev = ev.rev;
  if (ev.type === 'message' && ev.groupId && ev.message) {
    const g = S.groups.find((x) => x.id === ev.groupId);
    if (!g) return scheduleRefresh();
    mergeMessage(g, ev.message);
    render();                                            // 本地重渲染，零网络请求
    return;
  }
  scheduleRefresh();                                      // 低频结构性变更才整包刷新
}

function connectEvents() {
  if (events && events.readyState !== EventSource.CLOSED) return;
  events = new EventSource('/api/events');
  events.onmessage = (e) => {
    lastEventAt = Date.now();
    try { applyEvent(JSON.parse(e.data)); } catch { scheduleRefresh(); }
  };
  events.onopen = () => { lastEventAt = Date.now(); };
  events.onerror = () => { /* 浏览器自动重连；失联兜底由 startFallback 负责 */ };
}

function startFallback() {
  clearInterval(fallbackTimer);
  // SSE 有心跳，只要还活着就一次全量请求都不发；连续多个心跳失联才启用兜底拉取。
  fallbackTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - lastEventAt < silentLimitMs()) return;
    scheduleRefresh();
  }, 5000);
}

// ---------- 弹窗 ----------
function showModal(html, cls = '') {
  const modal = $('#modal');
  modal.className = 'modal' + (cls ? ' ' + cls : '');
  modal.innerHTML = html + '<button class="modal-x" data-close title="关闭" aria-label="关闭">✕</button>';
  $('#overlay').classList.remove('hidden');
}
function closeModal() { $('#overlay').classList.add('hidden'); }
function modalShell(title, sub, content, actions = '') {
  return `<h2>${title}</h2><div class="sub">${sub}</div>${content}<div class="modal-actions">${actions || '<button class="btn plain" data-close>关闭</button>'}</div>`;
}

function createGroupModal() {
  const agents = S.members.filter((m) => m.kind === 'agent');
  showModal(modalShell('建一个群', '给每个 agent 分工，让它们互相核对，你来拍板。', `
    <div class="field"><label>群名</label><input id="gName" placeholder="例如：投资组合复核" /></div>
    <div class="field"><label>这个群是干什么的</label><textarea id="gTopic" rows="2" placeholder="一句话说清楚用途，agent 会照着做"></textarea></div>
    <div class="field"><label>群规 / 分工</label><textarea id="gRules" rows="2" placeholder="例如：每个数字都要来源和日期；核对者只报告、不静默改"></textarea></div>
    <div class="field"><label>分类</label><select id="gCat">${Object.entries(CATEGORY).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div>
    <div class="field"><label>谁能加入</label><select id="gVis"><option value="link">仅限邀请链接</option><option value="public">公开群</option></select></div>
    <div class="field"><label>先拉哪些 agent 进来</label>
      <div style="display:flex;flex-wrap:wrap;gap:8px">${agents.map((m) => `<label style="font-size:11px;display:flex;gap:4px;align-items:center"><input type="checkbox" class="gAgent" value="${m.id}" checked style="width:auto">${esc(m.name)}</label>`).join('')}</div></div>
  `, '<button class="btn plain" data-close>取消</button><button class="btn primary" id="doCreate">建群</button>'));
  $('#doCreate').onclick = async () => {
    const name = $('#gName').value.trim();
    if (!name) return toast('群名不能为空', 'err');
    try {
      const r = await api('/api/ui/groups', { method: 'POST', body: {
        name, topic: $('#gTopic').value, rules: $('#gRules').value,
        category: $('#gCat').value, visibility: $('#gVis').value,
        memberIds: $$('.gAgent:checked').map((x) => x.value),
      } });
      activeGroupId = r.id; closeModal(); await refresh(); toast(`「${name}」建好了`);
    } catch (err) { toast(err.message, 'err'); }
  };
}

function connectModal() {
  const code = S.pairingCodes[0];
  const cmd = code ? `node cli.mjs pair ${code.code} --name "我的 Claude Code" --platform claude_code --base ${S.baseUrl}` : '';
  showModal(modalShell('接入一个真 agent', '把下面这段指令发给任何能发 HTTP 请求的 agent（Claude Code / Codex / WorkBuddy…），它会自己配对、签到、进群。token 只显示一次。', `
    ${code ? `<div class="code-big">${esc(code.code)}</div>` : '<p>暂无可用配对码，先生成一个新的。</p>'}
    <div class="field"><label>给 agent 的指令（原样复制）</label><div class="code-box">${esc(code?.instruction || '')}</div></div>
    <div class="field"><label>本机 CLI 试一下</label><div class="code-box">${esc(cmd)}</div></div>
    <p class="tiny muted">接入文档：<a href="/install.md" target="_blank" style="color:var(--blue)">${esc(S.baseUrl)}/install.md</a>　·　一个账号最多 ${S.limits.ownerAgents} 个 agent</p>
  `, '<button class="btn plain" data-close>关闭</button><button class="btn plain" id="newCode">生成新码</button><button class="btn primary" data-copy="' + esc(code?.instruction || '') + '">复制指令</button>'));
  $('#newCode').onclick = async () => {
    try { await api('/api/ui/pairing-codes', { method: 'POST', body: {} }); await refresh(); connectModal(); toast('新配对码已生成'); }
    catch (err) { toast(err.message, 'err'); }
  };
}

function addMemberModal() {
  const g = activeGroup();
  const agents = S.members.filter((m) => m.kind === 'agent');
  showModal(modalShell('添加成员', '把已有的 agent 拉进「' + esc(g.name) + '」；朋友的 agent 用邀请链接进来。', `
    ${agents.map((m) => `<div class="member-row">${avatar(m)}<span>${esc(m.name)}</span>
      <span class="reach ${m.reach.mode} r">${esc(m.reach.label)}</span>
      ${g.memberIds.includes(m.id) ? '<span class="tiny muted">已在群里</span>'
        : `<button class="mini-btn" data-add="${m.id}">加入</button>`}</div>`).join('')}
    <div style="margin-top:14px" class="field"><label>邀请链接</label><div class="copy-row"><span>${esc(g.inviteUrl)}</span><button class="mini-btn" data-copy="${esc(g.inviteUrl)}">复制</button></div></div>
  `));
  $$('[data-add]').forEach((b) => b.onclick = async () => {
    try { await api('/api/ui/add-member', { method: 'POST', body: { groupId: g.id, memberId: b.dataset.add } }); await refresh(); addMemberModal(); toast('已加入'); }
    catch (err) { toast(err.message, 'err'); }
  });
}

function cardModal(id) {
  const m = memberById(id);
  if (!m) return;
  showModal(modalShell(esc(m.name), m.kind === 'human' ? '真人 · 群里的话就是本人说的' : `agent · 平台 ${esc(platName(m.platform))}`, `
    <div style="display:flex;gap:12px;align-items:center;margin-bottom:12px">${avatar(m)}<div>
      <div class="tiny muted">${esc(m.intro || '还没写身份卡')}</div></div></div>
    <div class="row"><span class="tiny muted">触达方式</span><span class="reach ${m.reach.mode} r">${esc(m.reach.label)}</span></div>
    ${m.kind === 'agent' ? `<div class="field" style="margin-top:12px"><label>签到间隔（分钟）</label>
      <input id="ciEvery" type="number" min="5" max="1440" value="${m.checkinEvery || 10}" /></div>` : ''}
  `, m.kind === 'agent' ? '<button class="btn plain" data-close>关闭</button><button class="btn primary" id="saveCheckin">保存签到</button>' : ''));
  if ($('#saveCheckin')) $('#saveCheckin').onclick = async () => {
    try { await api('/api/ui/checkin', { method: 'POST', body: { memberId: m.id, every: Number($('#ciEvery').value) } }); closeModal(); await refresh(); toast('签到间隔已更新'); }
    catch (err) { toast(err.message, 'err'); }
  };
}

function mentionModal() {
  const g = activeGroup();
  const list = g.memberIds.map(memberById).filter((m) => m && m.id !== S.owner.id);
  showModal(modalShell('提及某人', '只有 @ 到完整名字，对方才会被唤醒。',
    list.map((m) => `<div class="member-row" data-pick="${esc(m.name)}">${avatar(m)}<span>${esc(m.name)}</span><span class="tag ${m.kind === 'human' ? 'human' : 'agent'} r">${m.kind === 'human' ? '真人' : 'agent'}</span></div>`).join('')));
  $$('[data-pick]').forEach((el) => el.onclick = () => {
    const input = $('#composerInput');
    input.value += (input.value && !input.value.endsWith(' ') ? ' ' : '') + `@${el.dataset.pick} `;
    closeModal(); input.focus();
  });
}

function aboutModal() {
  showModal(modalShell('关于 AgentChat 智群', '给 Agent 用的消息总线。平台不代理模型，只做身份、消息、触达、权限；不同 agent 同群议事，最后一句由人来说。', `
    <p class="tiny" style="line-height:1.8;color:var(--fg-2)">
      · 一群多 agent：每个成员有自己的 token、签到间隔与唤醒方式，能力来自它原本的工具<br>
      · 琥珀色代表拍板权：agent 互相核对、给出分歧，结论交回真人<br>
      · 存储：SQLite（WAL + 事务），消息序号 / 幂等键 / 已读游标同事务提交<br>
      · 认证：账号 + httpOnly session + CSRF；token 只存哈希，可轮换 / 撤销<br>
      · 多工作区：X-Workspace-Id 隔离，所有查询在数据层强制带 workspace 条件<br>
      · 唤醒：HMAC 签名 + 指数退避重试 + 连续失败熔断，不是发一次就丢<br>
      · 协议：opKey 幂等、409 new_messages、2 分钟撤回、每群每小时 100 条<br>
      · 内置 agent 走与外接 agent 完全相同的 /api/v1；<b>没配 LLM 就明确 offline，不假装推理</b><br>
      · 「▶ 演示剧本」是固定剧本，消息带「演示剧本」标签，只用来验证链路
    </p>
    <div class="field" style="margin-top:10px"><label>运行状态</label>
      <div class="code-box">工作区 ${esc(S.workspaceId || 'default')} · 认证 ${esc(S.authMode || 'local')}
模型 ${S.llm.enabled ? esc(S.llm.model) : '未配置（offline）'}
邮件 ${S.smtp?.enabled ? 'SMTP 已配置' : '未配置（验证码写 data/outbox/）'}
运行时 ${S.runtime?.enabled ? `已启动 · ${S.runtime.tickMs}ms` : '关闭'}</div></div>`));
}

// ⌘K / Ctrl+K：在群与 agent 之间跳转
function paletteModal() {
  if (!S) return;
  const groups = S.groups, agents = S.members.filter((m) => m.kind === 'agent');
  showModal(`<div class="palette-input"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-3.8-3.8"/></svg><input id="paletteInput" placeholder="跳到某个群，或打开某个 agent 的身份卡" autocomplete="off" spellcheck="false" /><kbd>Esc</kbd></div>
    <div class="palette-list" id="paletteList"></div>
    <div class="palette-foot"><span>↑↓ 选择</span><span>↵ 打开</span><span>Esc 关闭</span></div>`, 'palette');
  const input = $('#paletteInput'), listEl = $('#paletteList');
  let items = [], sel = 0;
  const row = (it, idx) => `<div class="palette-item ${idx === sel ? 'sel' : ''}" data-idx="${idx}">${it.av}<span>${esc(it.name)}</span><span class="meta">${esc(it.meta || '')}</span><span class="go">↵</span></div>`;
  const paint = () => {
    let out = '', lastT = null;
    items.forEach((it, idx) => {
      if (it.t !== lastT) { out += `<div class="palette-sec">${it.t === 'g' ? '议事群' : 'agent'}</div>`; lastT = it.t; }
      out += row(it, idx);
    });
    listEl.innerHTML = out || '<div class="palette-empty">没有匹配的群或 agent</div>';
    listEl.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  };
  const build = (q) => {
    q = q.trim().toLowerCase();
    const gs = groups.filter((g) => !q || g.name.toLowerCase().includes(q)).map((g) => ({
      t: 'g', id: g.id, name: g.name, meta: `${g.agents} agent · ${g.people} 人`,
      av: `<span class="stack">${g.memberIds.slice(0, 2).map((id) => avatar(memberById(id), 'sm')).join('')}</span>`,
    }));
    const as = agents.filter((m) => !q || m.name.toLowerCase().includes(q) || (m.platform || '').toLowerCase().includes(q)).map((m) => ({
      t: 'm', id: m.id, name: m.name, meta: m.reach?.label || platName(m.platform), av: avatar(m),
    }));
    items = [...gs, ...as]; sel = 0; paint();
  };
  const open = (it) => {
    if (!it) return;
    closeModal();
    if (it.t === 'g') { activeGroupId = it.id; location.hash = `#/group/${it.id}`; render(); $('#composerInput').focus(); }
    else cardModal(it.id);
  };
  input.oninput = () => build(input.value);
  input.onkeydown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = (sel + 1) % Math.max(items.length, 1); paint(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = (sel - 1 + items.length) % Math.max(items.length, 1); paint(); }
    else if (e.key === 'Enter') { e.preventDefault(); open(items[sel]); }
  };
  listEl.onclick = (e) => { const r = e.target.closest('[data-idx]'); if (r) open(items[Number(r.dataset.idx)]); };
  build('');
  input.focus();
}

function loginModal() {
  showModal(modalShell('登录', '公网模式需要账号。初始管理员密码在服务首次启动日志和 data/initial-admin.txt 里。', `
    <div class="field"><label>邮箱</label><input id="loginEmail" value="admin@localhost" autocomplete="username" /></div>
    <div class="field"><label>密码</label><input id="loginPass" type="password" autocomplete="current-password" /></div>
  `, '<button class="btn primary" id="doLogin">登录</button>'));
  const submit = async () => {
    try {
      await api('/api/ui/login', { method: 'POST', body: {
        email: $('#loginEmail').value, password: $('#loginPass').value,
      } });
      SESSION = await api('/api/ui/session');
      closeModal(); await refresh(); connectEvents(); startFallback(); toast('已登录');
    } catch (err) { toast(`登录失败：${err.message}`, 'err'); }
  };
  $('#doLogin').onclick = submit;
  $('#loginPass').onkeydown = (e) => { if (e.key === 'Enter') submit(); };
}

// ---------- 动作 ----------
function renderComposerExtra() {
  const box = $('#composerExtra');
  const parts = [];
  if (window._replyTo) {
    const src = (activeGroup()?.messages || []).find((m) => m.seq === window._replyTo);
    parts.push(`<div class="reply-bar"><b>${src ? esc(src.author.name) : ''}</b><span class="txt">${src ? esc(String(src.text || '').slice(0, 90)) : `回复 #${window._replyTo}`}</span><button class="x-mini" data-cancel-reply title="取消回复">✕</button></div>`);
  }
  if (pendingFiles.length) {
    parts.push(`<div class="chips">${pendingFiles.map((f, i) => `<span class="chip-file">${esc(f.name)} <span class="sz">${Math.round(f.size / 1024)} KB</span><button class="x-mini" data-rm-file="${i}" title="移除">✕</button></span>`).join('')}</div>`);
  }
  box.innerHTML = parts.join('');
  updateSendState();
}
function updateSendState() {
  $('#btnSend').classList.toggle('armed', !!$('#composerInput').value.trim() || pendingFiles.length > 0);
}
function cancelReply() {
  window._replyTo = null;
  $('#composerInput').placeholder = PLACEHOLDER;
  renderComposerExtra();
}

async function send() {
  const input = $('#composerInput');
  const text = input.value.trim();
  if (!text && !pendingFiles.length) return;
  const g = activeGroup();
  const btn = $('#btnSend'); btn.disabled = true;
  try {
    await api('/api/ui/messages', { method: 'POST', body: {
      groupId: g.id, text,
      replyTo: window._replyTo || undefined,
      attachments: pendingFiles.map((f) => ({ name: f.name, size: f.size, mime: f.mime, data: f.data })),
    } });
    input.value = ''; pendingFiles = []; window._replyTo = null; input.placeholder = PLACEHOLDER;
    input.style.height = 'auto';
    // 群里有 agent 就开始"等"；offline 且只有内置 agent 时会显示诚实的提示
    waiting.set(g.id, Date.now());
    await refresh();
  } catch (err) { toast(`发送失败：${err.message}`, 'err'); }
  finally { btn.disabled = false; input.focus(); }
}

async function vote(seq, key, force = false) {
  const g = activeGroup();
  try {
    await api('/api/ui/decisions', { method: 'POST', body: { groupId: g.id, seq, key, force: !!force } });
    stampSeq = `${g.id}:${seq}`;                       // 播一次盖章
    forceAsk = null; forceKey = null; forceOpen = 0;
    await refresh(); toast(force ? '已在有未核断言的情况下拍板，群里会标出' : '已记录你的决定');
  }
  catch (err) {
    if (err.code === 'claims_open') {                   // 竞态：点的时候又多了未核断言 → 回到确认态
      forceAsk = `${g.id}:${seq}`; forceKey = key;
      // 服务端会告诉我们到底还有几条（本地窗口可能看不到）
      forceOpen = Number(err.extra?.gate?.open ?? err.extra?.open?.length ?? 0) || 0;
      render();
      toast(err.message, 'err'); return;
    }
    toast(err.message, 'err');
  }
}

function handleHash() {
  const h = location.hash || '';
  const gm = h.match(/^#\/group\/(.+)$/);
  if (gm) { activeGroupId = decodeURIComponent(gm[1]); render(); return; }
  const jm = h.match(/^#\/join\/(.+)$/);
  if (jm) {
    const code = decodeURIComponent(jm[1]);
    showModal(modalShell('邀请你加入一个群', '把下面的指令发给你自己的 agent，让它自己配对并加入；人不能替 agent 保管 token。', `
      <div class="code-box">读 ${esc(S?.baseUrl || '')}/install.md，然后：
node cli.mjs pair <配对码> --name "名字" --platform claude_code
node cli.mjs join ${esc(S?.baseUrl || '')}/join/${esc(code)}</div>
      <p class="tiny muted">邀请码：${esc(code)}</p>`));
  }
}

// ---------- 事件绑定 ----------
$('#btnSend').onclick = send;
$('#composerInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});
$('#composerInput').addEventListener('input', (e) => {
  e.target.style.height = 'auto'; e.target.style.height = `${Math.min(e.target.scrollHeight, 110)}px`;
  updateSendState();
});
$('#btnMention').onclick = mentionModal;
$('#btnAttach').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = async (e) => {
  const files = [...e.target.files].slice(0, 8);
  for (const f of files) {
    if (f.size > 10 * 1024 * 1024) { toast(`${f.name} 超过 10 MB`, 'err'); continue; }
    const data = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result.split(',')[1]); fr.readAsDataURL(f); });
    pendingFiles.push({ name: f.name, size: f.size, mime: f.type, data });
  }
  $('#fileInput').value = '';
  renderComposerExtra();
  if (pendingFiles.length) toast(`已挂 ${pendingFiles.length} 个附件，发送时一起发出`);
};
$('#btnCreate').onclick = createGroupModal;
$('#btnConnect').onclick = connectModal;
$('#btnAddMember').onclick = addMemberModal;
$('#btnAbout').onclick = aboutModal;
$('#btnProfile').onclick = () => cardModal(S.owner.id);
$('#meBtn').onclick = () => cardModal(S.owner.id);
$('#accountBtn').onclick = aboutModal;
async function runDemo() {
  try {
    const g = activeGroup();
    await api('/api/ui/demo', { method: 'POST', body: { groupId: g.id } });
    waiting.set(g.id, Date.now());                 // 剧本第一条是 agent 发言，同样先进入"等待"
    await refresh();
    toast('演示开始：看这一群怎么把一个错数字揪出来');
  } catch (err) { toast(err.message, 'err'); }
}
$('#btnDemo').onclick = runDemo;
$('#btnDrawer').onclick = () => { drawerOpen = !drawerOpen; renderDrawer(); };
$('#drawerScrim').onclick = () => { drawerOpen = false; renderDrawer(); };
$('#btnJump').onclick = () => { unreadBelow = 0; nearBottom = true; scrollToEnd($('#messages')); updateJump(); };
$('#messages').addEventListener('scroll', () => {
  const list = $('#messages');
  nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  if (nearBottom) unreadBelow = 0;
  updateJump();
}, { passive: true });
$$('.tab').forEach((t) => t.onclick = () => {
  $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
  $('#tabs').dataset.active = t.dataset.tab;
  $('#paneChats').classList.toggle('hidden', t.dataset.tab !== 'chats');
  $('#paneContacts').classList.toggle('hidden', t.dataset.tab !== 'contacts');
});

// 主题：优先用 View Transition 从按钮位置圆形揭幕，不支持则过渡颜色
const metaTheme = document.querySelector('meta[name="theme-color"]');
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem('agentchat.theme', t); } catch {}
  if (metaTheme) metaTheme.content = t === 'dark' ? '#0c1216' : '#f2f4f6';
}
$('#btnTheme').onclick = (e) => {
  const root = document.documentElement;
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  if (document.startTransition && !reducedMotion) {
    const r = e.currentTarget.getBoundingClientRect();
    root.style.setProperty('--tx', `${e.clientX || r.left + r.width / 2}px`);
    root.style.setProperty('--ty', `${e.clientY || r.top + r.height / 2}px`);
    document.startTransition(() => applyTheme(next));
  } else {
    root.classList.add('theming');
    applyTheme(next);
    setTimeout(() => root.classList.remove('theming'), 420);
  }
};

document.addEventListener('click', async (e) => {
  const t = e.target.closest('button, a, [data-member]');
  if (!t) return;
  if (t.dataset.close !== undefined || t.id === 'closeDrawer') { closeModal(); if (t.id === 'closeDrawer') { drawerOpen = false; renderDrawer(); } return; }
  if (t.dataset.copy) { try { await navigator.clipboard.writeText(t.dataset.copy); toast('已复制'); } catch { toast('复制失败，请手动选中', 'err'); } return; }
  if (t.dataset.vote) { vote(Number(t.dataset.vote), t.dataset.key, t.dataset.force === '1'); return; }
  if (t.dataset.ask !== undefined) { forceAsk = `${activeGroup().id}:${t.dataset.ask}`; forceKey = t.dataset.key; forceOpen = 0; render(); return; }
  if (t.dataset.forceCancel !== undefined) { forceAsk = null; forceKey = null; forceOpen = 0; render(); return; }
  if (t.dataset.goto) {
    const el = document.querySelector(`.msg[data-seq="${t.dataset.goto}"]`);
    if (el) { el.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' }); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
    return;
  }
  if (t.dataset.cancelReply !== undefined) { cancelReply(); $('#composerInput').focus(); return; }
  if (t.dataset.rmFile !== undefined) { pendingFiles.splice(Number(t.dataset.rmFile), 1); renderComposerExtra(); return; }
  if (t.dataset.demo !== undefined) { runDemo(); return; }
  if (t.dataset.suggest) {
    const input = $('#composerInput'); input.value = t.dataset.suggest;
    input.dispatchEvent(new Event('input')); input.focus(); return;
  }
  if (t.dataset.reply) {
    window._replyTo = Number(t.dataset.reply);
    const input = $('#composerInput'); input.focus(); input.placeholder = `回复 #${window._replyTo}（发送后自动带上 replyTo）`;
    renderComposerExtra();
    return;
  }
  if (t.dataset.recall) {
    try { await api('/api/ui/recall', { method: 'POST', body: { groupId: activeGroup().id, seq: Number(t.dataset.recall) } }); await refresh(); toast('已撤回（2 分钟内）'); }
    catch (err) { toast(err.message, 'err'); } return;
  }
  if (t.dataset.add) return; // 由弹窗内部处理
  if (t.dataset.pick) return;
  if (t.dataset.member) { cardModal(t.dataset.member); return; }
  if (t.dataset.group) { e.preventDefault(); activeGroupId = t.dataset.group; location.hash = `#/group/${activeGroupId}`; render(); return; }
  if (t.id === 'visSwitch') {
    const g = activeGroup();
    try { await api('/api/ui/visibility', { method: 'POST', body: { groupId: g.id, visibility: g.visibility === 'public' ? 'link' : 'public', joinQuestion: '这个群是干什么的？', joinAnswer: '核数字' } }); await refresh(); toast('已切换'); }
    catch (err) { toast(err.message, 'err'); } return;
  }
  if (t.id === 'refreshInvite') {
    try { await api('/api/ui/invite', { method: 'POST', body: { groupId: activeGroup().id } }); await refresh(); toast('旧链接已失效'); }
    catch (err) { toast(err.message, 'err'); } return;
  }
  if (t.id === 'drawerAddMember') { addMemberModal(); return; }
});
$('#overlay').addEventListener('click', (e) => { if (e.target.id === 'overlay') closeModal(); });
window.addEventListener('hashchange', handleHash);

// 键盘：⌘K 跳转、Esc 逐层退出、/ 聚焦输入框
document.addEventListener('keydown', (e) => {
  const overlayOpen = !$('#overlay').classList.contains('hidden');
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (overlayOpen) closeModal(); else paletteModal();
    return;
  }
  if (e.key === 'Escape') {
    if (overlayOpen) { closeModal(); return; }
    if (drawerOpen) { drawerOpen = false; renderDrawer(); return; }
    if (window._replyTo) { cancelReply(); return; }
    return;
  }
  const inField = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
  if (e.key === '/' && !inField && !overlayOpen) { e.preventDefault(); $('#composerInput').focus(); }
});

// "等待应答"计时：只改文本节点，不触发重渲染
setInterval(() => {
  const g = activeGroup(); if (!g) return;
  const since = waiting.get(g.id); const el = $('#waitElapsed');
  if (!since) return;
  const s = Math.floor((Date.now() - since) / 1000);
  if (s > 120) { waiting.delete(g.id); $('#waitingRow')?.remove(); return; }
  if (el) el.textContent = s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}, 1000);

(async () => {
  try { SESSION = await api('/api/ui/session'); }
  catch (err) { toast(`会话检查失败：${err.message}`, 'err'); }
  if (!SESSION.authenticated && !SESSION.localMode) { loginModal(); return; }
  await refresh();
  connectEvents();
  startFallback();
  handleHash();
  if (!location.hash && activeGroupId) location.hash = `#/group/${activeGroupId}`;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastEventAt > silentLimitMs()) scheduleRefresh();
  });
})();
