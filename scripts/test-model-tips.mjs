// 模型推荐小标签和「任务和模型不搭」提示的规则
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const MT = require('../src/model-tips.js');

let fail = 0;
const ok = (c, msg) => {
  console.log((c ? '✓ ' : '✗ ') + msg);
  if (!c) fail++;
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// 线上真实的模型 ID
const M = (value, o = {}) => ({ value, label: value, multiplier: 1, minPlanLevel: 0, supportsVision: true, ...o });
const models = [
  M('glm-4-flash', { multiplier: 0.2, supportsVision: false }),
  M('deepseek-v4-1-flash-economy-261017'),
  M('deepseek-v4-1-flash-261017@agent'),
  M('deepseek-v4-1-flash-261017'),
  M('kimi-k3-1-pro-261024', { multiplier: 10, minPlanLevel: 1, supportsVision: false }),
  M('anthropic/claude-haiku-5.5', { multiplier: 0 }),
  M('anthropic/claude-sonnet-5.5', { multiplier: 3, minPlanLevel: 1 }),
  M('anthropic/claude-opus-5.5', { multiplier: 6, minPlanLevel: 2 }),
  M('anthropic/claude-fable-5.2', { multiplier: 12, minPlanLevel: 2 }),
  M('openai/gpt-6.2-astra', { multiplier: 12, minPlanLevel: 2 }),
  M('google/gemini-3.1-flash-lite'),
];
const by = (id) => models.find((m) => m.value === id);

// ---- 标签 ----
ok(eq(MT.tagsFor('deepseek-v4-1-flash-economy-261017'), ['docs', 'save']), 'DeepSeek Eco：文档、省');
ok(eq(MT.tagsFor('deepseek-v4-1-flash-261017@agent'), ['code', 'save']), 'DeepSeek 深度编程：代码、省');
ok(eq(MT.tagsFor('deepseek-v4-1-flash-261017'), []), 'DeepSeek Turbo 不挂（不和 Eco、Agent 混）');
ok(eq(MT.tagsFor('anthropic/claude-haiku-5.5'), ['pick', 'vision']), 'Haiku：推荐、看图');
ok(eq(MT.tagsFor('anthropic/claude-sonnet-5.5'), ['code', 'long']), 'Sonnet：代码、长文');
ok(eq(MT.tagsFor('anthropic/claude-opus-5.5'), ['hard', 'slow']), 'Opus：难题、慢');
ok(eq(MT.tagsFor('anthropic/claude-fable-5.2'), ['hard', 'pricey']) && eq(MT.tagsFor('openai/gpt-6.2-astra'), ['hard', 'pricey']), 'Fable / Astra：难题、贵');
ok(eq(MT.tagsFor('glm-4-flash'), ['fast']), 'GLM-4 Flash：快');
ok(['google/gemini-4-hydrogen', 'kimi-k3-1-pro-261024', 'doubao-seed-2-1-lite-260915', 'grok-4.7', ''].every((id) => MT.tagsFor(id).length === 0), '成本不划算 / 没特点的不挂');
let maxOk = true;
for (const [re, tags] of MT.RULES) if (tags.length > 2 || tags.some((k) => !MT.TAGS[k] || MT.TAGS[k].zh.length > 2)) maxOk = false;
ok(maxOk, '每个模型最多 2 个标签，每个不超过 2 个字');
ok(MT.tagLabel('docs', 'en') === 'Docs' && MT.tagLabel('docs', 'zh') === '文档', '中英文标签');
ok(MT.tagKind('save') === 'good' && MT.tagKind('pricey') === 'warn' && MT.tagKind('code') === 'info', '颜色：省绿、贵灰、其他蓝');

// ---- 提示 ----
const ctx = (model, o = {}) => ({ model: by(model), models, level: 2, ...o });
let t = MT.check(ctx('glm-4-flash', { images: 1 }));
ok(t && t.rule === 'vision' && t.block && t.to.value === 'anthropic/claude-haiku-5.5', '图片发给看不了图的模型：先不发，建议换 Haiku');
t = MT.check(ctx('glm-4-flash', { images: 1, seen: { vision: 1 } }));
ok(t && t.block, '看图这条每次都拦（发了也白发）');
ok(MT.check(ctx('anthropic/claude-haiku-5.5', { images: 2 })) === null, '能看图的模型带图：不提示');
t = MT.check(ctx('anthropic/claude-fable-5.2'));
ok(t && t.rule === 'pricey' && !t.block && t.to.value === 'deepseek-v4-1-flash-economy-261017', '12 倍模型纯聊天：建议 DeepSeek Eco，不拦');
ok(MT.check(ctx('anthropic/claude-fable-5.2', { seen: { pricey: 1 } })) === null, '贵模型提示只出一次');
ok(MT.check(ctx('anthropic/claude-fable-5.2', { workspace: true })) === null, '贵模型在文件夹里干活：不提示（可能真在做大项目）');
ok(MT.check(ctx('anthropic/claude-sonnet-5.5')) === null, '3 倍的 Sonnet 聊天：不提示');
t = MT.check(ctx('glm-4-flash', { workspace: true }));
ok(t && t.rule === 'weak' && t.to.value === 'anthropic/claude-sonnet-5.5', '快速小模型在文件夹里：建议 Sonnet');
t = MT.check(ctx('glm-4-flash', { workspace: true, level: 0 }));
ok(t && t.to.value === 'deepseek-v4-1-flash-261017@agent', '会员等级不够 Sonnet：改建议 DeepSeek 深度编程');
ok(MT.check(ctx('glm-4-flash', { workspace: true, seen: { weak: 1 } })) === null, '小模型提示只出一次');
ok(MT.check(ctx('glm-4-flash')) === null, '小模型纯聊天：不提示');
ok(MT.check(ctx('deepseek-v4-1-flash-economy-261017', { workspace: true })) === null, '正常组合不提示');
ok(MT.check({ model: null, models }) === null, '没有平台模型（自带 Key / 本机 AI）：不提示');

// ---- 原地打转后推荐更强的模型 ----
t = MT.stronger(by('deepseek-v4-1-flash-economy-261017'), models, 1);
ok(t && t.rule === 'loop' && t.to.value === 'anthropic/claude-sonnet-5.5', '经济模型打转：会员推荐 Sonnet');
ok(MT.stronger(by('deepseek-v4-1-flash-economy-261017'), models, 0) === null, '免费用户够不着更强的：不提示');
ok(MT.stronger(by('anthropic/claude-sonnet-5.5'), models, 2) === null, '已经是 Sonnet：不提示');
ok(MT.stronger(by('anthropic/claude-fable-5.2'), models, 2) === null, '已经是最强一档：不提示');
ok(MT.stronger(null, models, 2) === null, '没有平台模型：不提示');

console.log(fail ? `\n${fail} 项不通过` : '\n全部通过');
process.exit(fail ? 1 : 0);
