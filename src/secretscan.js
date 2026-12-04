// 查文本里有没有写明文密码 / 密钥（AI 生成的文档、脚本、配置）。占位符（<…>、$VAR、${…}、***、os.environ…）不算
const fs = require('fs');
const SECRET_RES = [
  /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|secret[_-]?key|token)\b["']?\s*[:=：]\s*["']?(?![<$*{%]|os\.|process\.|getenv|env\[|none\b|null\b|true\b|false\b|your|xxx|\.\.\.)[^\s"'<>,;)]{4,}/i,
  /--password=(?![<$*{%])[^\s"']{3,}/i,
  /:\/\/[^\s:/@]+:(?![<$*{%])[^\s@/]{3,}@/,
  /密码\s*[:：=]\s*(?![<$*{%（(]|你的|xxx)\S{4,}/,
];
function fileHasSecret(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > 1024 * 1024) return false;
    const text = fs.readFileSync(abs, 'utf8');
    return textHasSecret(text);
  } catch {
    return false;
  }
}
const textHasSecret = (text) => SECRET_RES.some((re) => re.test(String(text || '')));
module.exports = { SECRET_RES, fileHasSecret, textHasSecret };
