import test from 'node:test';
import assert from 'node:assert/strict';
import { withMenu } from '../src/chat.mjs';

const hint = '`?` 查看快捷指令';
const divider = '\n\n---\n\n';
const navigation = ['`0` 返回上一级', '`00` 主菜单'];

function render(screen, options = [], showShortcuts = false) {
  // The active menu may have been stored before mobile display metadata existed.
  const state = {menuVersion:4, scene:'mobile', stack:[{screen, heading:'当前页面', options}]};
  const [body, footer] = withMenu('正文', state, 'pc', {showShortcuts}).split(divider);
  return {body, footer};
}

function commands(lines) {
  return '**快捷指令 · 当前页面**\n\n' + lines.join('  \n');
}

test('the mobile home always displays all four numbered actions, including recovery from an old menu', () => {
  for (const state of [undefined, {menuVersion:3, stack:[]}]) {
    const message = withMenu('正文', state, 'mobile');
    assert.deepEqual(message.split(divider)[1].split('\n\n'), [
      '**快捷指令 · Codex 主菜单**', ['`1` 最近对话', '`2` 选择对话', '`3` 新对话', '`4` 显示场景'].join('  \n'),
    ]);
    assert.doesNotMatch(message, /查看快捷指令/);
  }
});

test('mobile operations are shown through three entries, counting text input and both navigation commands', () => {
  assert.equal(render('history').footer, commands(navigation));
  const compact = {action:'compact', label:'压缩上下文'};
  assert.equal(render('context', [compact]).footer, commands(['`1` 压缩上下文', ...navigation]));
  for (const [screen, input] of [
    ['talk', '文字 继续对话，生成中可追加提示'], ['rename', '新名称 重命名当前对话'],
    ['name', '项目名称 使用自定义名称创建项目'], ['path', '绝对路径 指定此主机上的项目目录'],
  ]) {
    assert.equal(render(screen).footer, commands([input, ...navigation]));
    assert.equal(render(screen, [compact]).footer, hint);
    assert.equal(render(screen, [compact], true).footer, commands(['`1` 压缩上下文', input, ...navigation]));
  }
});

test('saved model, chat and project rows stay visible without counting towards the mobile shortcut limit', () => {
  for (const [screen, action] of [['models','model'], ['threads','thread'], ['projects','project']]) {
    const choices = Array.from({length:5}, (_, index) => ({
      action, value:{id:'id-' + index, title:'条目' + index, name:'条目' + index},
    }));
    const data = choices.map((_, index) => '`' + (index + 1) + '` 条目' + index);
    const {body, footer} = render(screen, [...choices, {action:'page', label:'下一页'}]);
    assert.equal(body, '正文\n\n' + data.join('  \n'));
    assert.equal(footer, commands(['`6` 下一页', ...navigation]));
  }
});

test('expanding four shortcuts preserves the displayed numbering of interleaved data and actions', () => {
  const choices = [
    {action:'thread', value:{id:'a', title:'第一条'}}, {action:'page', label:'上一页'},
    {action:'thread', value:{id:'b', title:'第二条'}}, {action:'page', label:'下一页'},
  ];
  const collapsed = render('threads', choices);
  const expanded = render('threads', choices, true);
  assert.equal(collapsed.body, '正文\n\n`1` 第一条  \n`3` 第二条');
  assert.equal(collapsed.footer, hint);
  assert.equal(expanded.body, collapsed.body);
  assert.equal(expanded.footer, commands(['`2` 上一页', '`4` 下一页', ...navigation]));
});
