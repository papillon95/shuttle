// 生成的文件里有没有明文密码：真密码要报，占位符、环境变量、普通文字不报
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { textHasSecret } = require('../src/secretscan.js');
let fails = 0;
const ok = (c, m) => (c ? console.log('✓', m) : (fails++, console.log('✗', m)));
for (const t of [
  'user: root         password: 666666',
  '--user=root --password=666666 --database=chiebot_sample',
  'DB_URL = "mysql://root:666666@127.0.0.1:3306/db"',
  "conn = pymysql.connect(host='127.0.0.1', user='root', password='666666')",
  'api_key: sk-abc123def456',
  '数据库密码：Abc@12345',
  'TOKEN=ghp_xxxxx1234567890',
]) ok(textHasSecret(t), `报出：${t}`);
for (const t of [
  'password: <数据库密码>',
  'password = os.environ["DB_PASSWORD"]',
  '--password=$DB_PASSWORD',
  "password: ${DB_PASSWORD}",
  'password: ******',
  '密码：（请自行填写）',
  'mysql://root:<密码>@127.0.0.1/db',
  '请输入 password 后点击登录',
  '用户名和密码由管理员分配',
  'token 用量：72,889',
]) ok(!textHasSecret(t), `不报：${t}`);
console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
