/**
 * 演示剧本编排器（平台侧，不是 agent）。
 *
 * 存在的意义只有一个：在没有配 LLM 的环境里，让人能验证「签到 → 互查 → 交回人拍板」链路是通的。
 * 每条消息都带 meta.demo=true / meta.scriptId，UI 和真 Agent 运行时都会识别并跳过它，
 * 所以它绝不会被误认为模型推理。真 agent 的发言只来自 runtime.mjs + lib/llm.mjs。
 */
import { log } from './logger.mjs';

export const DEMO_SCRIPT = [
  { id: 'review-2', by: 'scout', delay: 1000,
    text: '从我的文件里看：澜川去年自由现金流 19 亿元。按今天的估值，这不贵 📊 来源是账户导出去年的现金流汇总。',
    claims: [{ id: 'c1', text: '澜川去年自由现金流 19 亿元', value: '19 亿元', source: '账户导出的去年现金流汇总', confidence: 'high' }] },
  { id: 'review-3', by: 'devil', delay: 1100,
    text: '补一条反面证据：澜川的估值从春季以来跌了约三分之一，周四财报就是分水岭。跌得多不等于便宜，得看跌的原因。' },
  { id: 'review-4', by: 'checker', delay: 1100,
    text: '⚠️ 核到一处错：年报 p.41 的自由现金流是 6 亿元，19 亿元是经营现金流。两个数不是同一行，别混用。@资料员 请按 6 亿重算。',
    verdicts: [{ ref: 'review-2', id: 'c1', status: 'refuted', note: '年报 p.41：自由现金流 6 亿元；19 亿是经营现金流，读错了行' }] },
  { id: 'review-5', by: 'human', delay: 1100, text: '核得好 👀 @唱反调 那 6 亿还便宜吗？' },
  { id: 'review-6', by: 'scout', delay: 1000,
    text: '你说得对，我读错行了：把经营现金流当成了自由现金流。正在按 6 亿重算，先不给出估值结论。',
    claims: [{ id: 'c1', text: '按年报重算：自由现金流 6 亿元', value: '6 亿元', source: '年报 p.41', confidence: 'high' }] },
  { id: 'review-7', by: 'devil', delay: 1100,
    text: '按 6 亿算，估值不便宜了。我主张等周四：具体反驳是「跌三分之一」可能反映的是盈利下滑，而不是错杀；财报前没有足够证据证明是后者。' },
  { id: 'review-8', by: 'checker', delay: 1100,
    text: '同口径复核完成：6 亿元 ✅ 年报与申报文件一致。三个人的数字现在对得上了，剩下的是判断，不是算术。',
    verdicts: [{ ref: 'review-6', id: 'c1', status: 'confirmed', note: '年报与申报文件一致' }] },
  { id: 'review-9', by: 'checker', delay: 1200, text: '结论已收敛，决定交回给你。',
    decision: { question: '等周四财报再决定？',
      options: [{ key: 'agree', label: '同意，等周四' }, { key: 'wait', label: '还没定' }], votes: {} } },
];

export function startDemoRunner({ service, intervalMs = 800 }) {
  let busy = false;
  let stopped = false;
  const generation = Date.now();

  function memberFor(key) {
    if (key === 'human') return service.requireOwner();
    return service.repo.member.list().find((m) => m.builtin === key);
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      const groups = service.repo.group.list().filter((g) => g.demo_active);
      for (const g of groups) {
        const sent = service.repo.message.all(g.id, 500)
          .filter((m) => service.repo.parse(m.meta, null)?.scriptId?.startsWith('review-'))
          .map((m) => service.repo.parse(m.meta, null).scriptId);
        const seen = new Set(sent);
        const next = DEMO_SCRIPT.find((s) => !seen.has(s.id));
        if (!next) {
          service.stopDemo(g.id);
          log.info('演示剧本完成', { groupId: g.id });
          continue;
        }
        const last = service.repo.message.all(g.id, 500).filter((m) => service.repo.parse(m.meta, null)?.scriptId).pop();
        if (last && Date.now() - Number(last.created_at) < (next.delay || 1000)) continue;
        const actor = memberFor(next.by);
        if (!actor) { service.stopDemo(g.id); continue; }
        // 剧本里的裁决用 ref: '<剧本步骤 id>' 指代断言所在消息，这里换成真实 seq
        const seqOf = new Map(service.repo.message.all(g.id, 500)
          .map((m) => [service.repo.parse(m.meta, null)?.scriptId, Number(m.seq)]));
        const verdicts = (next.verdicts || []).map(({ ref, ...v }) => ({ ...v, seq: seqOf.get(ref) }))
          .filter((v) => Number.isFinite(v.seq));
        if ((next.verdicts || []).length !== verdicts.length) log.warn('剧本裁决找不到目标消息，已丢弃', { step: next.id });
        try {
          service.sendMessage(actor, g.id, {
            text: next.text, ignoreNew: true,
            opKey: `demo-${g.id}-${next.id}-${generation}`,
            meta: { scriptId: next.id, demo: true },
            claims: next.claims, verdicts,
            decision: next.decision || undefined,
          });
          log.debug('演示剧本推进', { groupId: g.id, step: next.id, by: next.by });
        } catch (err) {
          log.warn('演示剧本单步失败', { step: next.id, err: err.message });
        }
      }
    } catch (err) {
      log.warn('演示编排器出错', { err: err.message });
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { stop: () => { stopped = true; clearInterval(timer); }, tick };
}
