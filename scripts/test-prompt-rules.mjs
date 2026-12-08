// 系统提示里几条验收集查出来的规则，中英两份都要有（防止以后改提示时被删掉）
import fs from 'node:fs';
const src = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
let fails = 0;
const ok = (c, m) => (c ? console.log('✓', m) : (fails++, console.log('✗', m)));
ok(/answer in the reply with its full path/.test(src) && /直接在回答里写出文件的完整路径/.test(src), '问文件在哪：回答里给完整路径');
ok(/do not just open Finder\/Explorer/.test(src) && /不要只帮他打开访达/.test(src), '问文件在哪：不能只打开访达代替回答');
ok(/The same goes for Word \/ PDF/.test(src) && /做 Word \/ PDF 也一样/.test(src), '做 Word / PDF：看一次预览就交付，不为预览细节反复改');
ok(/For PowerPoint, write one generator script/.test(src) && /做 PPT 时写一个生成脚本/.test(src), '做 PPT：一个生成脚本、不反复微调版式');
ok(/if the user says not to run something, at most do a syntax check/.test(src) && /用户说了不用运行，最多做语法检查/.test(src), '工作量和要求相称');
ok(/4\.6 Match the effort to the job/.test(src) && /4\.6 力气和事情相称/.test(src), '力气和事情相称：简单问题直接答、验证一次、截图最多两次');
ok(/4\.7 Be honest about the result/.test(src) && /4\.7 结果要说实话/.test(src), '做不到要说实话，不说「已完成」');
ok(/4\.8 When a request can reasonably be read/.test(src) && /4\.8 需求有两种以上合理理解/.test(src) && /name: 'ask_user'/.test(src), '拿不准就用选项卡问，能查到的不问');
ok(/4\.9 For a big job/.test(src) && /4\.9 大活/.test(src), '大活先说做法，用户点开始再动手');
ok(/大范围|把这些文件都看一遍/.test(src) && /go through all these files/.test(src), '大范围搜索交给侦察员');
if (fails) process.exit(1);
