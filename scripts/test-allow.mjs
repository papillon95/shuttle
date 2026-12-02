// 「以后都允许」命令白名单测试：node scripts/test-allow.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { allowKey, commandAllowed, readOnlyCommand, alwaysConfirm } = require('../src/allow.js');

let failed = 0;
function eq(name, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) console.log('ok -', name);
  else {
    failed++;
    console.error(`✗ ${name}\n  期望 ${JSON.stringify(want)}\n  实际 ${JSON.stringify(got)}`);
  }
}

// 正常命令：记住的规则和以前一样
for (const [cmd, key] of [
  ['npm run build', 'npm run build'],
  ['npm run build -- --prod', 'npm run build'],
  ['npm test', 'npm test'],
  ['npm install', 'npm install'],
  ['pnpm run dev', 'pnpm run dev'],
  ['npx tsc --noEmit', 'npx tsc'],
  ['git status', 'git status'],
  ['git log --oneline -5', 'git log'],
  ['git diff', 'git diff'],
  ['ls', 'ls'],
  ['ls -la', 'ls'],
  ['node script.js', 'node script.js'],
  ['python3 manage.py test', 'python3 manage.py'],
  ['make build', 'make build'],
  ['cargo test', 'cargo test'],
  ['./build.sh --fast', './build.sh'],
]) eq(`记住：${cmd}`, allowKey(cmd), key);

// 不能记住的：危险命令及其各种写法、包一层、解释器执行代码、只有选项、推送发布
for (const cmd of [
  'rm -rf dist', '/bin/rm -rf x', 'RM -rf x', 'rm.exe x', 'C:\\Windows\\System32\\del.exe x', '\\rm x', '"rm" x',
  'env rm -rf x', 'nohup rm x', 'command rm x', 'exec rm x', 'time rm x', 'timeout 5 rm x', 'sudo ls', 'cp a b', 'ln -s a b',
  'node -e 1', 'node', 'python -c 1', 'bash run.sh', 'sh -c ls',
  'npm -v', 'npm', 'git', 'git --version', 'git --no-pager log', 'git -C sub status', 'git -c core.pager=less log',
  'yarn --version', 'docker -v', 'npm run', 'npm run --silent build', 'make',
  'git push', 'git push origin main', 'git reset --hard', 'git checkout .', 'git branch -D x', 'git stash drop',
  'npm publish', 'pnpm publish', 'yarn publish', 'cargo publish', 'npm uninstall x', 'docker run x', 'kubectl delete pod x',
  'npm run build && rm -rf x', 'npm run build; ls', 'ls | sh', 'echo $(rm x)', 'ls > a',
]) eq(`不给记住：${cmd}`, allowKey(cmd), '');

// 放行判断
const allow = (cmd, list) => commandAllowed(cmd, list);
eq('记住的命令能放行', allow('npm run build', ['npm run build']), true);
eq('带参数也能放行', allow('npm run build -- --prod', ['npm run build']), true);
eq('「npm run build」不放行别的脚本', allow('npm run deploy', ['npm run build']), false);
eq('「git status」不放行 git push', allow('git push', ['git status']), false);
eq('带管道不放行', allow('npm run build | sh', ['npm run build']), false);
// 旧版本可能存下的宽规则不再生效
eq('旧规则「npm」不放行 npm publish', allow('npm publish', ['npm']), false);
eq('旧规则「npm」也不放行 npm test', allow('npm test', ['npm']), false);
eq('旧规则「git」不放行 git push', allow('git push --force', ['git']), false);
eq('旧规则「git --no-pager」不放行', allow('git --no-pager push', ['git --no-pager']), false);
eq('旧规则「npm run」不放行任意脚本', allow('npm run deploy', ['npm run']), false);
eq('旧规则「env rm」不放行', allow('env rm -rf x', ['env rm']), false);
eq('旧规则「/bin/rm」不放行', allow('/bin/rm -rf x', ['/bin/rm']), false);
eq('手写的多余空格也能匹配', allow('npm  test', ['npm   test']), true);
eq('空列表', allow('ls', []), false);

// 只读命令：不用确认
for (const cmd of [
  'git status', 'git status --short && git log --oneline -10', 'git diff', 'git show --stat HEAD',
  'git log --oneline --graph --all -10; echo ---; git log --oneline main..feature/x', 'git branch', 'git branch -a -vv',
  'git branch --show-current', 'git remote -v', 'git stash list', 'git config --get user.name', 'git rev-parse --abbrev-ref HEAD',
  'cat .gitignore; echo ---; cat notes.txt', 'ls -la', 'head -3 README.md', 'grep -n "x" a.js | head', 'wc -l *.js',
  'git rev-parse --abbrev-ref main@{upstream} 2>&1', 'git branch -r 2>/dev/null', 'sed -n 1,20p a.js', 'find . -name "*.js"', 'node --version',
]) eq('只读 ' + cmd, readOnlyCommand(cmd), true);
// 不是只读：照原来的规则问
for (const cmd of [
  'git commit -m x', 'git add -A', 'git checkout -b feature/x', 'git branch feature/x', 'git branch -D x', 'git merge x',
  'git status > out.txt', 'cat a > b', 'echo $(rm -rf x)', 'echo `whoami`', 'git status & rm x', 'sed -i "" s/a/b/ f', 'find . -delete',
  'find . -name x -exec rm {} ;', 'node -e "1"', 'git -C /tmp status', 'git config user.name x', 'git tag v1', 'npm test', 'rm a',
  'git remote add origin x', 'git stash', 'git reflog expire --all', 'git status && npm install',
]) eq('非只读 ' + cmd, readOnlyCommand(cmd), false);
// 永远要确认
for (const [cmd, kind] of [
  ['git push', 'push'], ['git push origin main', 'push'], ['git add . && git commit -m x && git push -u origin main', 'push'],
  ['git reset --hard a2fa17e', 'discard'], ['git reset --hard', 'discard'], ['git clean -fd', 'discard'], ['git clean -xdf', 'discard'],
  ['git checkout -- .', 'discard'], ['git checkout .', 'discard'], ['git checkout -f main', 'discard'], ['git restore README.md', 'discard'],
  ['git stash drop', 'discard'], ['git stash clear', 'discard'], ['git branch -D feature/x', 'discard'],
  ['git rebase main', 'history'], ['git rebase -i HEAD~3', 'history'], ['git commit --amend -m x', 'history'],
  ['rm -rf build', 'discard'], ['rm -f a.txt', 'discard'], ['/bin/rm -r dist', 'discard'], ['npm publish', 'publish'], ['docker push x', 'publish'],
]) eq('永远确认 ' + cmd, alwaysConfirm(cmd), kind);
for (const cmd of [
  'git status', 'git commit -m "x"', 'git checkout main', 'git checkout -b feature/y', 'git switch main', 'git restore --staged a.js',
  'git reset HEAD a.js', 'git reset --soft HEAD~1', 'git merge feature/x', 'git branch -d merged', 'git stash', 'git stash pop', 'npm test',
  'echo "push it"', 'git log --grep=push', 'rm a.txt', 'git pull',
]) eq('不用强制确认 ' + cmd, alwaysConfirm(cmd), '');

// 只读判断不能被绕过：能执行程序 / 写文件的参数、变量、工作文件夹外的路径都要确认
const ROOT = '/Users/x/proj';
for (const cmd of [
  'rg --pre bash -e . payload.sh', 'sed -n "w /Users/v/.zshenv" p.txt', 'sort -o ~/.zshrc p.txt', 'uniq p.txt out.txt', 'tree -o file',
  'cat ~/.ssh/id_rsa', 'cat /etc/hosts', 'echo $MY_SECRET | cut -c1-12', 'cat ../../etc/passwd', 'date -s 2020-01-01', 'rg -z foo .',
]) eq('非只读（防绕过） ' + cmd, readOnlyCommand(cmd, ROOT), false);
for (const cmd of [
  "sed -n '10,20p' src/a.js", 'sed -n 5p a.txt', 'cat /Users/x/proj/a.js', 'rg -n foo src', 'sort a.txt | uniq -c', 'date +%Y',
]) eq('只读（工作文件夹内） ' + cmd, readOnlyCommand(cmd, ROOT), true);

// 第二轮：git --no-index、粘连短参数、Windows type / %VAR%、终端 cwd 在外面
for (const [cmd, cwd] of [
  ['git diff --no-index ~/.ssh/id_rsa a.txt'], ['grep -f/etc/passwd a.txt'], ['type C:\\Users\\x\\.ssh\\id_rsa'], ['echo %SECRET%'],
  ['cat id_rsa', '/Users/x/.ssh'], ['git show HEAD:a.js -- /etc/hosts'],
]) eq('非只读（第二轮） ' + cmd + (cwd ? ' @' + cwd : ''), readOnlyCommand(cmd, ROOT, cwd), false);
// 不该误伤：模式参数以 / 开头、单引号里的 $
for (const [cmd, cwd] of [
  ["sed -n '/foo/p' a.txt"], ["grep -rn '/api/' src"], ["grep 'x$' a.txt"], ["sed -n '$p' a.txt"], ['git log --oneline -5'], ['git diff src/a.js'],
  ['cat a.js', '/Users/x/proj/src'], ['grep -e /api/ src'],
]) eq('只读（不误伤） ' + cmd + (cwd ? ' @' + cwd : ''), readOnlyCommand(cmd, ROOT, cwd), true);

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
