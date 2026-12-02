const path = require('path');
// 「以后都允许」的命令白名单：按命令开头（前一两个词）记住，以后同样开头的命令不再询问。
// 纯函数，不碰 Electron，方便单测（scripts/test-allow.mjs）。
//
// 不提供「以后都允许」的情况：
//   - 带管道、重定向、多条命令、命令替换的
//   - 删除、提权、联网下载、换个 shell 执行这类危险命令（不管是 rm、/bin/rm、rm.exe 还是 \rm 的写法）
//   - 用 env、nohup、time 这类「包一层再执行别的命令」的写法
//   - 解释器直接执行代码（node -e、python -c）
//   - 有子命令的工具（git、npm…）后面没有子命令、只有选项（npm -v、git -C x status）：只能记成「git」「npm」，会放行这个工具的一切操作
//   - 推送、发布、删改历史这类子命令（git push、npm publish…）
// 已经存的规则也按同样的标准检查，旧版本可能存下的「npm」「git」这类宽规则不再生效。

const SHELL_OPS = /[;&|<>`$\n\r]/;
const RISKY_CMDS = new Set([
  'rm', 'rmdir', 'del', 'erase', 'rd', 'unlink', 'shred', 'trash',
  'sudo', 'su', 'doas', 'runas', 'pkexec',
  'dd', 'mkfs', 'fdisk', 'diskpart', 'diskutil', 'shutdown', 'reboot', 'halt', 'poweroff', 'format',
  'chmod', 'chown', 'chgrp', 'icacls', 'takeown', 'attrib',
  'kill', 'pkill', 'killall', 'taskkill',
  'curl', 'wget', 'ssh', 'scp', 'sftp', 'ftp', 'rsync', 'nc', 'ncat', 'telnet',
  'mv', 'move', 'cp', 'copy', 'xcopy', 'robocopy', 'ln',
  'powershell', 'pwsh', 'bash', 'sh', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'cmd', 'wsl', 'osascript',
  'eval', 'source', 'xargs', 'find', 'crontab', 'launchctl', 'systemctl', 'reg', 'schtasks', 'setx',
  // 包一层再执行别的命令：env rm -rf x、nohup rm x……
  'env', 'nohup', 'command', 'exec', 'builtin', 'time', 'nice', 'ionice', 'timeout', 'stdbuf', 'unbuffer',
  'caffeinate', 'watch', 'script', 'setsid', 'chroot', 'strace', 'dtruss', 'start', 'call',
]);
// 直接执行代码的解释器：带选项（node -e、python -c）或什么都不带（读标准输入）都不提供
const INTERPRETERS = /^(node|nodejs|python[0-9.]*|py|ruby|perl|php|deno|bun|lua|java|osascript|tclsh|Rscript)$/i;
// 有子命令的工具：第二个词必须是子命令
const SUBCOMMAND_TOOLS = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'pnpx', 'bunx', 'uv', 'uvx', 'pip', 'pip3', 'pipx', 'poetry', 'conda',
  'cargo', 'rustup', 'go', 'dotnet', 'mvn', 'gradle', 'composer', 'gem', 'bundle',
  'docker', 'podman', 'kubectl', 'helm', 'terraform', 'brew', 'apt', 'apt-get', 'yum', 'dnf', 'winget', 'choco', 'scoop',
  'gh', 'aws', 'gcloud', 'az', 'pm2', 'flutter', 'dart', 'swift', 'xcodebuild', 'adb', 'make',
]);
// 运行脚本 / 包的子命令：再带上第三个词（脚本名、包名）
const RUNNERS = /^(npm|pnpm|yarn|bun|npx|uv|poetry|cargo|go|dotnet|mvn|gradle)$/i;
const RUN_SUBS = /^(run|exec|x|run-script|dlx)$/;
// 推送、发布、删改历史、改配置这类，按「工具 子命令」整体不给记住
const RISKY_SUBS = /^(git (push|reset|clean|checkout|switch|restore|rebase|rm|mv|branch|tag|stash|remote|config|filter-branch|filter-repo|update-ref|reflog|gc|prune|worktree|submodule|lfs)|(npm|pnpm|yarn|bun) (publish|unpublish|deprecate|owner|access|token|login|adduser|logout|dist-tag|config|cache)|cargo (publish|yank|owner|login)|(mvn|gradle) (deploy|publish)|dotnet nuget|(pip|pip3|pipx|uv|poetry|conda|gem|brew|apt|apt-get|yum|dnf|winget|choco|scoop|rustup|npm|pnpm|yarn|bun|composer) (uninstall|remove|rm|purge|autoremove)|docker (rm|rmi|system|volume|network|run|exec|push|login)|podman (rm|rmi|system|volume|run|exec|push|login)|kubectl (delete|apply|exec|replace|patch|drain|cordon|scale|edit)|helm (uninstall|delete|install|upgrade|rollback)|terraform (apply|destroy|import|state)|gh (release|repo|secret|auth|api|gist|ssh-key|gpg-key)|(aws|gcloud|az) [a-z0-9-]+|adb (shell|uninstall|install|push))$/;

// 命令名：去掉引号、开头的反斜杠（\rm 能绕过别名）、路径和 Windows 扩展名，用来判断危险命令（/bin/rm、RM.EXE 都算 rm）
function baseName(word) {
  return String(word || '')
    .replace(/["']/g, '')
    .replace(/^\\+/, '')
    .split(/[\\/]/)
    .pop()
    .replace(/\.(exe|cmd|bat|com|ps1)$/i, '')
    .toLowerCase();
}

/** 能「以后都允许」的话返回记住的规则（命令开头），不能的话返回 '' */
function allowKey(command) {
  const c = String(command || '').trim();
  if (!c || SHELL_OPS.test(c)) return '';
  const t = c.split(/\s+/);
  const name = baseName(t[0]);
  if (!name || RISKY_CMDS.has(name)) return '';
  if (INTERPRETERS.test(name) && (!t[1] || t[1].startsWith('-'))) return '';
  const sub = SUBCOMMAND_TOOLS.has(name);
  // 有子命令的工具，后面直接跟选项或什么都没有，就只能记成工具名本身，等于放行这个工具的所有操作
  if (sub && (!t[1] || t[1].startsWith('-'))) return '';
  let key = t[0];
  // 第二个词不是选项就带上（脚本名、子命令）；npm run xxx 这类再带上脚本名
  if (t[1] && !t[1].startsWith('-')) key += ' ' + t[1];
  if (RUNNERS.test(name) && RUN_SUBS.test(t[1] || '')) {
    // npm run 后面没有脚本名、或者跟的是选项，记成「npm run」会放行所有脚本
    if (!t[2] || t[2].startsWith('-')) return '';
    key += ' ' + t[2];
  }
  if (RISKY_SUBS.test(name + ' ' + String(t[1] || '').toLowerCase())) return '';
  return key;
}

/** 命令是否被已存的规则放行（按开头逐词匹配）；不安全的规则（本来就不会被记住的）跳过 */
function commandAllowed(command, list) {
  const c = String(command || '').trim();
  if (!c || !list?.length || SHELL_OPS.test(c)) return false;
  // 命令本身拿不到「以后都允许」的（危险命令、包一层的写法……），不管存了什么规则都要问
  if (!allowKey(c)) return false;
  const t = c.split(/\s+/);
  return list.some((k) => {
    const rule = String(k || '').trim().replace(/\s+/g, ' ');
    // 规则本身必须是 allowKey 会给出的样子：「npm」「git」这类宽规则、危险命令的规则都不生效
    if (!rule || allowKey(rule) !== rule) return false;
    const kt = rule.split(' ');
    return kt.every((x, i) => t[i] === x);
  });
}

// ---------- 只读命令：每一段都只是查看，不改任何东西，就不用用户确认 ----------
// 「每次询问」模式下 git status、cat 这类命令也要点确认，一个小任务要点好几次；只读的直接放行。
// 只认很保守的一组：有写重定向、命令替换、后台执行，或者任何一段不在清单里，都按原来的规则询问。
const READONLY_CMDS = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'file', 'stat', 'du', 'df',
  'echo', 'printf', 'which', 'whoami', 'date', 'tree', 'diff', 'sort', 'uniq', 'cut', 'basename', 'dirname',
  'realpath', 'true', 'column', 'nl', 'cmp', 'md5', 'md5sum', 'shasum', 'sha256sum', 'type',
]);
const GIT_READONLY = /^(status|log|diff|show|rev-parse|describe|ls-files|blame|shortlog|cherry|merge-base|count-objects|show-ref|ls-tree|cat-file)$/;
const GIT_BRANCH_FLAGS = /^(-a|-r|-v|-vv|--all|--remotes|--verbose|--list|-l|--show-current|--no-color|--color|--sort=\S+|--contains|--merged|--no-merged|--format=\S+)$/;
// 先去掉无害的写法（2>&1、扔进 /dev/null），再按 && || ; | 换行切开
function segments(command) {
  return String(command || '')
    .replace(/\s*[12]?>\s*\/dev\/null/g, ' ')
    .replace(/\s*2>&1/g, ' ')
    .split(/&&|\|\||;|\||\n/)
    .map((x) => x.trim())
    .filter(Boolean);
}
function readOnlySegment(seg) {
  const t = seg.split(/\s+/);
  const name = baseName(t[0]);
  if (name === 'git') {
    if (!t[1] || t[1].startsWith('-')) return false; // git -C x …、git -c k=v …：不认
    const sub = t[1].toLowerCase();
    const rest = t.slice(2);
    if (GIT_READONLY.test(sub)) return !rest.some((x) => /^--(output|ext-diff)/.test(x));
    if (sub === 'branch') {
      // 只认列出分支：带 -d/-D/-m/-c 或分支名（会新建分支）的都不算
      for (let i = 0; i < rest.length; i++) {
        if (GIT_BRANCH_FLAGS.test(rest[i])) {
          if (/^--(contains|merged|no-merged)$/.test(rest[i]) && rest[i + 1] && !rest[i + 1].startsWith('-')) i++;
          continue;
        }
        return false;
      }
      return true;
    }
    if (sub === 'remote') return rest.length === 0 || (rest.length === 1 && /^(-v|--verbose)$/.test(rest[0]));
    if (sub === 'tag') return rest.length === 0 || rest.every((x) => /^(-l|--list|-n\d*)$/.test(x) || (!x.startsWith('-') && rest.includes('-l')));
    if (sub === 'stash') return rest[0] === 'list' || rest[0] === 'show';
    if (sub === 'reflog') return rest.length === 0 || rest[0] === 'show' || rest[0].startsWith('-');
    if (sub === 'config') return rest.some((x) => /^(--get|--get-all|--list|-l|--get-regexp)$/.test(x)) && !rest.some((x) => /^--(add|unset|replace|rename|remove|edit)/.test(x));
    return false;
  }
  const args = t.slice(1).map(unq);
  // sed 的脚本里能写文件（w）、执行命令（e）：只认「按行号 / 按匹配打印」这种最常见的查看写法
  if (name === 'sed') {
    if (!args.every((x) => !x.startsWith('-') || /^-[nEr]+$/.test(x))) return false;
    const script = args.find((x) => !x.startsWith('-'));
    return !!script && /^((\d+|\$)(,(\d+|\$))?|\/[^/]*\/(,\/[^/]*\/)?)p$/.test(script);
  }
  // rg --pre 会对每个文件执行指定程序；-z 会调用解压程序
  if (name === 'rg' && args.some((x) => /^--pre|^--search-zip$/.test(x) || /^-[a-zA-Z]*z[a-zA-Z]*$/.test(x))) return false;
  if (name === 'sort' && args.some((x) => /^(-o|--output)/.test(x) || /^-[a-zA-Z]*o/.test(x))) return false;
  if (name === 'uniq' && args.filter((x) => !x.startsWith('-')).length > 1) return false; // 第二个文件名是输出文件
  if (name === 'tree' && args.some((x) => /^-o$|^--fromfile/.test(x))) return false;
  if (name === 'file' && args.some((x) => /^-[a-zA-Z]*C/.test(x) || x === '--compile')) return false;
  if (name === 'date' && args.some((x) => !x.startsWith('+'))) return false; // date -s 会改系统时间
  if (name === 'find') return !t.slice(1).some((x) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(x));
  // 只是看版本号
  if (t.length === 2 && t[1] === '--version') return true;
  return READONLY_CMDS.has(name);
}
const unq = (x) => String(x).replace(/^['"]|['"]$/g, '');
// 会读文件的查看命令：参数里的路径必须在工作文件夹里（cat ~/.ssh/id_rsa 这类要确认）
const READS_FILES = new Set(['cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'file', 'stat', 'du', 'tree', 'diff', 'sort', 'uniq', 'cut', 'nl', 'cmp', 'md5', 'md5sum', 'shasum', 'sha256sum', 'ls', 'column', 'realpath', 'find', 'sed', 'type', 'more', 'findstr', 'git']);
// 第一个不带 - 的参数是匹配模式、不是路径的命令（grep '/api/' src 里的 /api/ 不是文件）
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'findstr', 'sed']);
function outside(a, base, root) {
  if (!a) return false;
  if (a.startsWith('~') || /^%\w+%/.test(a)) return true;
  if (!root) return path.isAbsolute(a) || /^[A-Za-z]:/.test(a) || /(^|[\\/])\.\.([\\/]|$)/.test(a);
  const rel = path.relative(root, path.resolve(base, a));
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel);
}
function pathsInside(seg, root, cwd) {
  const t = seg.split(/\s+/);
  const name = baseName(t[0]);
  if (!READS_FILES.has(name)) return true;
  const base = cwd || root;
  const args = t.slice(1).map(unq);
  if (name === 'git' && args.some((x) => x === '--no-index')) return false; // git diff --no-index 能比较（读出）任意两个文件
  // grep -e / -f、rg -e 指定了模式时，后面的位置参数都是路径
  let patternSkipped = !PATTERN_FIRST.has(name) || args.some((x) => /^(-e|-f|--regexp|--file)(=|$)/.test(x) || /^-[a-zA-Z]*[ef]$/.test(x));
  for (let i = 0; i < args.length; i++) {
    let a = args[i];
    // -e 后面跟的是匹配模式（不是路径），跳过；-f 后面是存模式的文件，照常检查
    if (PATTERN_FIRST.has(name) && /^(-e|--regexp)$/.test(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      if (eq >= 0) a = a.slice(eq + 1);
      else if (/^-[a-zA-Z][~/\\.]/.test(a)) a = a.slice(2); // 粘在短参数后面的路径：-f/etc/passwd
      else continue;
    } else if (!patternSkipped) {
      patternSkipped = true; // 匹配模式，不当路径
      continue;
    }
    if (name === 'git' && !/^([~/\\]|\.\.|[A-Za-z]:)/.test(a)) continue; // git 的分支名、提交号、仓库内相对路径
    if (outside(a, base, root)) return false;
  }
  return true;
}
/** 整条命令都只是查看（每一段都只读，没有写重定向、命令替换、变量、后台执行，读的路径都在工作文件夹里）。
 *  cwd：命令实际执行的文件夹（终端里可以指定），不在工作文件夹里就不算 */
function readOnlyCommand(command, root, cwd) {
  const c = String(command || '').trim();
  if (!c) return false;
  if (cwd && root && outside(cwd, root, root)) return false;
  const cleaned = c.replace(/\s*[12]?>\s*\/dev\/null/g, ' ').replace(/\s*2>&1/g, ' ');
  // $：变量展开（用户保存的密钥是以环境变量给命令的，echo $KEY | cut 这种能绕过打码）；单引号里的 $ 不会展开（grep 'x$'），不算
  // Windows cmd 的 %VAR%、!VAR! 在哪都会展开
  if (/[`<>$]|(^|[^&])&($|[^&])/.test(cleaned.replace(/'[^']*'/g, "''"))) return false;
  if (/%\w+%|!\w+!/.test(cleaned)) return false;
  const segs = segments(c);
  return segs.length > 0 && segs.every((sg) => readOnlySegment(sg) && pathsInside(sg, root, cwd));
}

// ---------- 永远要确认：不管审批设成「全部自动」还是加过白名单 ----------
// 对外、不可撤回、会丢东西的命令：推送、发布、丢弃改动、删分支、改写历史、递归 / 强制删除
const ALWAYS_CONFIRM = [
  ['push', /\bgit\s+push\b/],
  ['discard', /\bgit\s+reset\b[^;&|\n]*--hard\b/],
  ['discard', /\bgit\s+clean\b[^;&|\n]*\s-[a-zA-Z]*f/],
  ['discard', /\bgit\s+checkout\s+(?:[^;&|\n]*\s)?(--\s|\.(\s|$)|-f\b|--force\b)/],
  ['discard', /\bgit\s+restore\b(?![^;&|\n]*--staged)/],
  ['discard', /\bgit\s+stash\s+(drop|clear)\b/],
  ['discard', /\bgit\s+branch\s+[^;&|\n]*(-D\b|--delete\s+--force|-d\s+-f|--force\s+--delete)/],
  ['history', /\bgit\s+(rebase|filter-branch|filter-repo|update-ref)\b/],
  ['history', /\bgit\s+commit\b[^;&|\n]*--amend\b/],
  ['discard', /(^|[\s;&|(])(\/bin\/)?rm\s+(-[a-zA-Z]*[rRf][a-zA-Z]*\s|--recursive|--force)/],
  ['publish', /\b(npm|pnpm|yarn|bun)\s+(publish|unpublish)\b|\bcargo\s+publish\b|\bgh\s+release\s+create\b|\bdocker\s+push\b|\btwine\s+upload\b/],
];
/** 命令属于「永远要确认」的哪一类：push / discard / history / publish；都不是返回 '' */
function alwaysConfirm(command) {
  const c = String(command || '');
  for (const [kind, re] of ALWAYS_CONFIRM) if (re.test(c)) return kind;
  return '';
}

module.exports = { SHELL_OPS, RISKY_CMDS, allowKey, commandAllowed, readOnlyCommand, alwaysConfirm };
