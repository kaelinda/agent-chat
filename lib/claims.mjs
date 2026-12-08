/**
 * 互查协议的纯规则：断言规范化、裁决校验、台账归约、拍板闸门。
 * 不读数据库。消息是否存在由调用方的 lookup 回答。
 */
import { ApiError } from './errors.mjs';

const VERDICT_STATUS = ['confirmed', 'refuted', 'unverifiable'];

/** 校验并规范化断言块：每条必须有 text；id 缺省 c1..cN，群内以 `${seq}:${id}` 定位 */
export function normalizeClaims(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ApiError('bad_claims', 'claims 必须是数组');
  if (raw.length > 12) throw new ApiError('bad_claims', '每条消息最多 12 条断言');
  const ids = new Set();
  return raw.map((c, i) => {
    if (!c || typeof c !== 'object' || !String(c.text ?? '').trim()) {
      throw new ApiError('bad_claims', `claims[${i}].text 不能为空`);
    }
    let id;
    if (c.id === undefined || c.id === null || c.id === '') {
      // 缺省 id 跳过已被显式 id 占用的值，避免 [{id:'c2'},{无 id}] 撞车
      let n = i + 1;
      while (ids.has(`c${n}`)) n += 1;
      id = `c${n}`;
    } else {
      id = String(c.id);
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
        throw new ApiError('bad_claims', `claims[${i}].id 必须是 1–32 位字母数字下划线短横线`);
      }
    }
    if (ids.has(id)) throw new ApiError('bad_claims', `claims[${i}].id 重复`);
    ids.add(id);
    return {
      id, text: String(c.text).slice(0, 300),
      value: c.value === undefined || c.value === null || c.value === '' ? null : String(c.value).slice(0, 80),
      source: c.source ? String(c.source).slice(0, 200) : null,
      confidence: ['high', 'medium', 'low'].includes(c.confidence) ? c.confidence : null,
    };
  });
}

/**
 * 决策卡只接受 { question, options:[{key,label}] }。
 * votes / forced 是服务端状态，客户端带进来一律丢弃 —— 否则任何 agent 都能伪造主人的票。
 */
export function normalizeDecision(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError('bad_decision', 'decision 必须是 { question, options:[{key,label}] } 对象');
  }
  const question = String(raw.question ?? '').trim().slice(0, 300);
  if (!question) throw new ApiError('bad_decision', 'decision.question 不能为空');
  if (!Array.isArray(raw.options) || raw.options.length < 1 || raw.options.length > 8) {
    throw new ApiError('bad_decision', 'decision.options 必须是 1–8 个选项');
  }
  const keys = new Set();
  const options = raw.options.map((o, i) => {
    const key = String(o?.key ?? '').trim();
    const label = String(o?.label ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(key)) {
      throw new ApiError('bad_decision', `decision.options[${i}].key 必须是 1–32 位字母数字下划线短横线`);
    }
    if (keys.has(key)) throw new ApiError('bad_decision', `decision.options[${i}].key 重复`);
    if (!label) throw new ApiError('bad_decision', `decision.options[${i}].label 不能为空`);
    keys.add(key);
    return { key, label: label.slice(0, 80) };
  });
  return { question, options };
}

/**
 * 校验裁决块。lookup(seq, id) 返回 { seq, authorId, claimId }，找不到返回 null。
 * 不能给自己提出的断言下裁决。
 */
export function normalizeVerdicts(raw, { authorId, lookup }) {
  if (!raw) return [];
  if (!Array.isArray(raw) || raw.length > 24) throw new ApiError('bad_verdicts', 'verdicts 必须是数组，且不超过 24 条');
  const seen = new Set();
  return raw.map((v, i) => {
    const status = String(v?.status || '');
    if (!VERDICT_STATUS.includes(status)) {
      throw new ApiError('bad_verdicts', `verdicts[${i}].status 必须是 confirmed / refuted / unverifiable`);
    }
    const found = lookup(v?.seq, v?.id);
    if (!found) throw new ApiError('bad_verdicts', `verdicts[${i}] 指向的断言不存在：#${v?.seq} ${v?.id}`);
    if (found.authorId === authorId) {
      throw new ApiError('self_verdict', '不能给自己提出的断言下裁决', 400, { seq: Number(found.seq), id: found.claimId });
    }
    const key = `${found.seq}:${found.claimId}`;
    if (seen.has(key)) throw new ApiError('bad_verdicts', `verdicts[${i}] 重复指向 #${found.seq} ${found.claimId}`);
    seen.add(key);
    return { seq: Number(found.seq), id: found.claimId, status, note: v.note ? String(v.note).slice(0, 300) : null };
  });
}

/**
 * 把结构化消息收成台账。
 * rows: { seq, createdAt, author:{id,name,kind,human}, claims, verdicts }
 * beforeSeq：只计入这个序号之前的断言；裁决不论先后都挂上（裁决常常发生在决策卡之后）。
 * status：open / confirmed / refuted / unverifiable / disputed（不同裁决人最后一次意见不一致）。
 */
export function buildLedger(rows, { beforeSeq = null } = {}) {
  const limit = beforeSeq === null || beforeSeq === undefined ? Infinity : Number(beforeSeq);
  const byKey = new Map();
  for (const row of rows) {
    const seq = Number(row.seq);
    if (seq < limit) {
      for (const c of row.claims || []) {
        const item = {
          key: `${seq}:${c.id}`, seq, id: c.id, text: c.text, value: c.value ?? null,
          source: c.source || null, confidence: c.confidence || null, author: row.author, createdAt: row.createdAt,
          verdicts: [], status: 'open',
        };
        byKey.set(item.key, item);
      }
    }
    for (const v of row.verdicts || []) {
      const item = byKey.get(`${v.seq}:${v.id}`);
      if (!item) continue;
      item.verdicts.push({
        seq, status: v.status, note: v.note || null, by: row.author, createdAt: row.createdAt,
      });
    }
  }
  const ledger = [...byKey.values()];
  for (const c of ledger) {
    if (!c.verdicts.length) continue;
    // 同一裁决人多次表态取最后一次；只有不同裁决人意见不一致才算 disputed
    const latest = new Map();
    for (const v of c.verdicts) latest.set(v.by.id, v.status);
    const set = new Set(latest.values());
    c.status = set.size === 1 ? [...set][0] : 'disputed';
  }
  return ledger;
}

/** 拍板闸门：传入的台账应已按决策卡序号截过断言。 */
export function gateOfLedger(ledger) {
  const open = ledger.filter((c) => c.status === 'open');
  return {
    total: ledger.length, open: open.length, ok: open.length === 0,
    disputed: ledger.filter((c) => c.status === 'disputed').length,
    unverifiable: ledger.filter((c) => c.status === 'unverifiable').length,
  };
}
