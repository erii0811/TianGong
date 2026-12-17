/** W1R3-22、23 行为提醒的命令判断。只传入文本，不执行样本命令。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { isLikelyMutatingCommand } from '../src/core/memory-delivery-format.mjs';

function check(commands, expected) {
  assert.deepEqual(commands.filter((command) => isLikelyMutatingCommand(command) !== expected), []);
}

test('W1R3-22 Git 只读子命令的标准错误、合流及紧贴参数的文件重定向都算写入', () => {
  check([
    'git diff 2> errors.log', 'git log --oneline 2>> errors.log', 'git show HEAD~2>out.txt', 'git log &> all.txt',
    'git --no-pager diff 2>"error report.log"', 'git -C "demo repo" show HEAD~2>>report.log',
    'git status &>> all.log', 'git show HEAD 1> one.log', 'git status *> status.txt',
    'git diff 2>&1 > report.log', 'git diff > /dev/null 2>errors.log', 'git status 2>&1|git diff 2>errs',
    'git show HEAD~2>out.txt 2>&1', 'git log 2>NUL.txt', 'git status 2>"$null.log"',
    'git log > null.log', 'git status >/dev/null.txt', 'git status >null',
    'pwsh -Command "git diff 2>> errors.log"', 'bash -lc "git log &> all.txt"', 'cmd /c "git diff 2>err.log"'
  ], true);
});

test('W1R3-22 指向空设备或复制、关闭描述符不算写文件，也不充当 Git 的额外位置参数', () => {
  check([
    'git diff 2>&1', 'git log 1>&2', 'git show HEAD~2 2>&-', 'git status 3>&1 1>&2 2>&3-',
    'git diff > /dev/null 2>&1', 'git diff 2>> /dev/null', 'git diff 2>$null', 'git log *> $null',
    'git log &>/dev/null', 'git status > "NUL"', "git log >> '/dev/null'", 'git log 2> NUL',
    'git branch 2>&1', 'git tag 2> NUL', 'git config user.name 2>&1',
    'git config user.name 2> $null', 'git 2>/dev/null status', 'git log --format="%h > %s"',
    'git status # note 2>errors.log', 'pwsh -c "git branch 2>&1"', 'git branch 2>&1|rg example'
  ], false);
  check(['git 2>&1 add src', 'git 2>$null commit -m msg', 'git config user.name demo 2> NUL'], true);
});

test('W1R3-22 括号、语句块结尾与连续重定向按实际目标区分空设备、流合并和文件', () => {
  check([
    '$changes = @(git diff 2>$null)', 'Write-Output ("结果" + (git log 2>&1))',
    'if ($ok) { git status 2>$null}', '$(git diff 2>/dev/null)', '(git status 2>&1>/dev/null)',
    'git diff 2>&1>/dev/null', 'git log >"/dev/null" 2>&1', 'git diff 2>$null|Write-Output'
  ], false);
  check([
    '$changes = @(git diff 2>errors.log)', '(git diff 2>&1>result.txt)', 'git status 2>$null>result.txt',
    'if ($ok) { git log &>log.txt }', "pwsh -c \"git log 2>'$null'\""
  ], true);
});

test('W1R3-23 git config 新式 get 和 list 以及指定文件或类型的旧式查询均放行', () => {
  check([
    'git config get user.name', 'git -C demo config get --local core.bare',
    'git config get --all --show-origin user.name', 'git config get --regexp "^core\\."',
    'git config list --file other.cfg', 'git config --file other.cfg get user.name',
    'git --no-pager config --global user.name', 'git config --type bool core.bare',
    'git config --blob HEAD:.gitmodules submodule.demo.path', 'git config -f "path with spaces" user.name',
    'git config --get-regexp "^core\\." value', 'git config --get-urlmatch http.sslVerify https://example.invalid',
    'git config --get-color color.diff auto', 'git config --get-colorbool color.ui true',
    'git config get user.name 2> NUL', 'git config --default demo --get user.name',
    'git config --file=local.cfg --list', 'git config --list --show-origin'
  ], false);
});

test('W1R3-23 git config 新旧写法、查询后写文件和同一行的后续改动仍拦截', () => {
  check([
    'git config edit', 'git config set --global user.name demo', 'git config unset core.bare',
    'git config rename-section old new', 'git config remove-section demo',
    'git config --local user.name demo', 'git config --file cfg core.bare false',
    'git config user.name get', 'git config --global --add user.name demo',
    'git config --replace-all a.b demo', 'git config --unset a.b', 'git config --edit',
    'git config --global -- user.name --list', 'git config user.name ""',
    'git config get user.name 2>result.log', 'git config get user.name >out',
    'git config get user.name && git add file', 'git config --get user.name; git commit -m msg'
  ], true);
});

test('W1R3-23 引号外的行尾注释忽略重定向、参数和分隔符，只影响当前行', () => {
  check([
    'git status # note > example', 'git status # --output=sample ; git add .',
    'git branch # note', 'git config user.name # note', 'git diff # --output=sample',
    'git status;# git add . | Remove-Item a', '# echo x > file\ngit status',
    'git log --format="%h `" > `" %s"', 'git log --format="%h \\" > \\" %s"',
    'git status # "example\n git log --format="%h > %s"', 'git log -1 # [IO.File]::Delete("a")',
    "git show 'HEAD:#demo' # ; git commit -m x", 'bash -c "git status # > file"',
    "Write-Output @'\n# > file\n'@\n git status", 'git status # answer | Set-Content demo'
  ], false);
  check([
    'git status # "unterminated\ngit log > report.log',
    "git status # 'example\r\ngit add file", 'git log # note\ngit diff 2>errs',
    "git show 'HEAD:#notes' > result.txt", 'git log --format="# %h" >log',
    'git show HEAD:file#part > out.txt', 'git log --format=%h#tail > out.txt',
    'git log --format="%h `" # `" %s" > report.txt', 'cmd /c "git status # literal > result.txt"',
    'git status > report.log # > NUL', 'git add src # ignore > redirection'
  ], true);
});
