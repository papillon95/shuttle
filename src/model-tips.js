// 模型推荐：下拉框里每个模型后面的小标签 + 任务和模型明显不搭时的一行提示
// 推荐依据：线上近两周各模型的真实用量、出错率、速度和我们的实际成本（2026-12-08 定）
// 浏览器里是全局 window.ModelTips，Node 里 require 进来测试
(function (root) {
  // 标签：最多 2 个，每个 2 个字；kind 决定颜色（good 绿：省 / 快 / 推荐，warn 灰：贵 / 慢，其余蓝）
  const TAGS = {
    pick: { zh: '推荐', en: 'Pick', kind: 'good' },
    code: { zh: '代码', en: 'Code' },
    docs: { zh: '文档', en: 'Docs' },
    long: { zh: '长文', en: 'Long' },
    vision: { zh: '看图', en: 'Vision' },
    hard: { zh: '难题', en: 'Hard' },
    save: { zh: '省', en: 'Cheap', kind: 'good' },
    fast: { zh: '快', en: 'Fast', kind: 'good' },
    slow: { zh: '慢', en: 'Slow', kind: 'warn' },
    pricey: { zh: '贵', en: 'Pricey', kind: 'warn' },
  };
  // 按模型 ID 匹配（先匹配到的算）；没列的模型不挂标签
  const RULES = [
    [/deepseek.*flash.*economy/i, ['docs', 'save']],
    [/deepseek.*@agent/i, ['code', 'save']],
    [/claude-haiku/i, ['pick', 'vision']],
    [/claude-sonnet/i, ['code', 'long']],
    [/claude-opus/i, ['hard', 'slow']],
    [/claude-fable|gpt-6\.2-astra/i, ['hard', 'pricey']],
    [/glm-4-flash/i, ['fast']],
  ];

  function tagsFor(modelId) {
    const id = String(modelId || '');
    const hit = RULES.find(([re]) => re.test(id));
    return hit ? hit[1].slice(0, 2) : [];
  }
  function tagLabel(key, lang) {
    const t = TAGS[key];
    return t ? (lang === 'en' ? t.en : t.zh) : '';
  }
  function tagKind(key) {
    return TAGS[key]?.kind || 'info';
  }

  // 在列表里找推荐要换成的模型：用户会员等级够得着、按顺序第一个
  function findModel(models, res, level) {
    for (const re of res) {
      const m = (models || []).find((x) => re.test(x.value) && !((x.minPlanLevel || 0) > level));
      if (m) return m;
    }
    return null;
  }

  /**
   * 发消息时检查一下：当前模型和要做的事是不是明显不搭。返回 null 或 { rule, block, to }
   *   ctx: { model（当前平台模型）, models（平台模型列表）, level（会员等级）, images（带了几张图）, workspace（有没有关联文件夹）, seen（已经提示过的规则） }
   *   block=true：这条消息先不发（图片发给看不了图的模型，发了也是白发）
   * 只看平台模型；用自己的 Key 或本机 AI 工具时不管
   */
  function check(ctx) {
    const { model: m, models, level = 0, images = 0, workspace = false, seen = {} } = ctx || {};
    if (!m) return null;
    const mul = Number(m.multiplier ?? 1);
    // 1. 带了图片，模型看不了图：换成免费能看图的 Haiku（每次都拦，不算「只提示一次」）
    if (images > 0 && !m.supportsVision) {
      const to = findModel(models, [/claude-haiku/i, /gemini-3\.1-flash-lite/i], level);
      return { rule: 'vision', block: true, to: to && to.supportsVision ? to : null };
    }
    // 2. 很贵的模型做纯聊天、整理文档（没关联文件夹）：DeepSeek 就够了
    if (mul >= 10 && !workspace && !seen.pricey) {
      const to = findModel(models, [/deepseek.*flash.*economy/i], level);
      return to ? { rule: 'pricey', block: false, to } : null;
    }
    // 3. 快速小模型在文件夹里干活（写代码、改文件）：换稳一点的
    if (/glm-4-flash/i.test(m.value) && workspace && !seen.weak) {
      const to = findModel(models, [/claude-sonnet/i, /deepseek.*@agent/i], level);
      return to ? { rule: 'weak', block: false, to } : null;
    }
    return null;
  }

  /**
   * 这次任务在原地打转（反复读同样的东西、超出预计停下）：当前模型偏弱时，推荐一个更强的
   * 只往「更稳」的方向推：Sonnet → GPT-6.2 Sol → DeepSeek Pro，会员够得着、且不是当前模型
   * 当前已经是强模型（Sonnet / Opus / Fable 等）就不提示，换了也不一定好
   */
  function stronger(model, models, level = 0) {
    if (!model || /claude-(sonnet|opus|fable)|gpt-6\.2-(sol|astra)|deepseek-v4-pro/i.test(model.value)) return null;
    const to = findModel(
      (models || []).filter((x) => x.value !== model.value),
      [/claude-sonnet/i, /gpt-6\.2-sol/i, /deepseek-v4-pro/i],
      level,
    );
    return to ? { rule: 'loop', block: false, to } : null;
  }

  const api = { TAGS, RULES, tagsFor, tagLabel, tagKind, check, stronger };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ModelTips = api;
})(typeof window !== 'undefined' ? window : globalThis);
