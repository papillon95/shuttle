// 画布画风：用户在卡片里点选（每张卡片有同一主题的样图），写进项目设置；生图时自动把画风描述接在提示词后面
// 样图在 src/renderer/samples/styles/<id>.jpg，只做一次随客户端发（同一句「橘猫在窗台看雨」，方便对比）
(function (root) {
  const STYLES = [
    { id: 'film', zh: '写实电影', en: 'Cinematic', prompt: { zh: '写实电影画面，自然光影，浅景深，35mm 胶片质感', en: 'photorealistic cinematic still, natural lighting, shallow depth of field, 35mm film look' } },
    { id: '3d', zh: '3D 卡通', en: '3D cartoon', prompt: { zh: '3D 卡通动画风格，圆润可爱的造型，柔和的体积光，色彩明亮', en: '3D cartoon animation style, rounded cute shapes, soft volumetric lighting, bright colors' } },
    { id: 'anime', zh: '日系动画', en: 'Anime', prompt: { zh: '日系动画风格，清晰线条，赛璐璐上色，清新通透的色彩', en: 'Japanese anime style, clean line art, cel shading, fresh airy colors' } },
    { id: 'watercolor', zh: '水彩绘本', en: 'Watercolor', prompt: { zh: '水彩绘本插画风格，柔和晕染，纸张纹理，温暖童趣', en: 'watercolor picture-book illustration, soft washes, paper texture, warm and whimsical' } },
    { id: 'clay', zh: '黏土定格', en: 'Claymation', prompt: { zh: '黏土定格动画风格，手捏黏土质感，微缩场景，柔和棚拍光', en: 'claymation stop-motion style, handmade clay texture, miniature set, soft studio lighting' } },
    { id: 'ink', zh: '国风水墨', en: 'Ink wash', prompt: { zh: '中国风水墨画风格，留白，淡彩，毛笔笔触', en: 'Chinese ink wash painting style, generous negative space, light color washes, brush strokes' } },
  ];
  const byId = (id) => STYLES.find((s) => s.id === id) || null;

  /** 把画风描述接到提示词后面；提示词里已经写了这段（AI 照抄过）就不重复加 */
  function withStyle(prompt, styleId, lang) {
    const st = byId(styleId);
    const text = String(prompt || '');
    if (!st || !text.trim()) return text;
    const add = st.prompt[lang === 'en' ? 'en' : 'zh'];
    if (text.includes(add) || text.includes(st.prompt.zh) || text.includes(st.prompt.en)) return text;
    return `${text.replace(/[\s，,。.;；]+$/, '')}${lang === 'en' ? '. Style: ' : '。画风：'}${add}`;
  }

  const api = { STYLES, byId, withStyle };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CanvasStyles = api;
})(typeof window !== 'undefined' ? window : globalThis);
