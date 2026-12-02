// 对话图片存成文件：存、去重、换回 base64、换成 file 地址、云同步来回、清理没人用的图片
import { createRequire } from 'module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const att = require('../src/attachments.js');

let failed = 0;
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, JSON.stringify(a)?.slice(0, 200), '!==', JSON.stringify(b)?.slice(0, 200))));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-att-'));
const dir = path.join(tmp, 'attachments');
att.init(dir);
// 1x1 PNG
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const ref = att.store(png);
eq('存成引用', ref.startsWith('shuttle-img:') && ref.endsWith('.png'), true);
eq('文件已写入', fs.existsSync(path.join(dir, ref.slice('shuttle-img:'.length))), true);
eq('同一张图只存一份', att.store(png), ref);
eq('换回 base64 一样', att.toDataUrl(ref), png);
const furl = att.toFileUrl(ref);
eq('换成 file 地址', furl.startsWith('file://') && furl.endsWith(ref.slice(12)), true);
eq('file 地址交回来变回引用（重发）', att.toStored(furl), ref);
eq('引用原样', att.toStored(ref), ref);
eq('不是图片的 data 原样', att.store('data:text/plain;base64,aGk='), 'data:text/plain;base64,aGk=');
eq('老对话里的 base64 发给模型原样', att.toDataUrl(png), png);
eq('别处的本地文件地址忽略', att.toStored('file:///etc/hosts'), null);

const msg = { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: ref } }] };
const toModel = att.mapMessage(msg, att.toDataUrl);
eq('发给模型的消息里是 base64', toModel.content[1].image_url.url, png);
eq('原消息没被改', msg.content[1].image_url.url, ref);
const textOnly = { role: 'user', content: 'hi' };
eq('没有图片的消息不复制', att.mapMessage(textOnly, att.toDataUrl) === textOnly, true);
const missing = att.mapMessage({ role: 'user', content: [{ type: 'image_url', image_url: { url: 'shuttle-img:nope.png' } }] }, att.toDataUrl);
eq('图片文件丢了换成文字说明', missing.content[0].type, 'text');

// 云同步：上传时换回 base64，下载后再存成文件，引用不变
const cloud = att.mapMessages([msg], att.toDataUrl);
eq('上传内容里没有引用', JSON.stringify(cloud).includes('shuttle-img:'), false);
const back = att.mapMessages(cloud, att.store);
eq('下载后变回同一个引用', back[0].content[1].image_url.url, ref);

// 清理：没人引用、而且放了一天以上的才删
const convDir = path.join(tmp, 'conversations', '8');
fs.mkdirSync(convDir, { recursive: true });
const ref2 = att.store('data:image/png;base64,' + Buffer.from('another image').toString('base64'));
fs.writeFileSync(path.join(convDir, 'a.json'), JSON.stringify({ messages: [msg] }));
const old = Date.now() / 1000 - 2 * 86400;
for (const r of [ref, ref2]) fs.utimesSync(path.join(dir, r.slice(12)), old, old);
const removed = await att.prune([convDir]);
eq('清理掉 1 张没人用的', removed, 1);
eq('还在用的留着', fs.existsSync(path.join(dir, ref.slice(12))), true);
eq('没人用的删了', fs.existsSync(path.join(dir, ref2.slice(12))), false);
const ref3 = att.store('data:image/png;base64,' + Buffer.from('fresh image').toString('base64'));
eq('刚存的（不到一天）不删', (await att.prune([convDir]), fs.existsSync(path.join(dir, ref3.slice(12)))), true);

fs.rmSync(tmp, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
