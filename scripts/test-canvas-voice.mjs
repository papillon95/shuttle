// 画布：有台词的分镜生成视频时让模型别开口（台词另外配音），避免视频自带人声和配音、字幕对不上
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { _videoPromptFor: f, _refsOf: refsOf } = require('../src/canvas.js');
let failed = 0;
const ok = (name, v, extra = '') => (v ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, extra)));
ok('有台词：中文提示词后面加「不开口说话」', /不开口说话/.test(f({ narration: '我小，吃小的。' }, '孔融端着梨')));
ok('有台词：英文提示词加英文说明', /No one speaks/.test(f({ narration: 'hi' }, 'A rabbit sleeping under a tree')));
ok('没台词：提示词不变', f({ narration: '' }, '兔子在树下睡觉') === '兔子在树下睡觉');
ok('已经写了不说话：不重复加', f({ narration: 'x' }, '乌龟爬行，没有对白') === '乌龟爬行，没有对白');
// 视频没单独设参考图：用分镜自己的图当首帧，不然视频画风和角色跟图对不上（龟兔赛跑就这么翻过车）
const shot = (o) => ({ id: 's1', adopted: {}, versions: [], image: { refs: [] }, video: { refs: [] }, ...o });
ok('视频默认用本分镜的图当首帧', JSON.stringify(refsOf(shot({ adopted: { image: 'v1' } }), 'video')) === JSON.stringify([{ type: 'shot', id: 's1' }]));
ok('图还在生成：也用它（等它出来）', refsOf(shot({ versions: [{ kind: 'image', status: 'running' }] }), 'video').length === 1);
ok('视频单独设了参考图：照用户的', refsOf(shot({ adopted: { image: 'v1' }, video: { refs: [{ type: 'asset', id: 'a' }] } }), 'video')[0].type === 'asset');
ok('分镜没有图：纯文字生成', refsOf(shot({}), 'video').length === 0);
ok('图片的参考不受影响', refsOf(shot({ adopted: { image: 'v1' } }), 'image').length === 0);
if (failed) process.exit(1);
console.log('\n全部通过');
