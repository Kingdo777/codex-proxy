import { markdownLabel } from './chat-data.mjs';

const divider = '\n\n---\n\n';
const digestHeading = '**有新对话已完成**';
const currentHeading = '**当前未读对话**';

function choices(items, scene) {
  const heading = '完成提醒 · 未读对话';
  const rows = items.map((item, index) => ({
    number:index + 1, title:markdownLabel(item.title || '未命名对话', 96),
    project:markdownLabel(item.projectName || '无项目对话'), host:markdownLabel(item.host || '本机'),
  }));
  if (scene === 'mobile') {
    const labels = rows.map(r => r.title + ' · ' + r.project);
    const encountered = new Set(), duplicated = new Set();
    for (const label of labels) {
      if (encountered.has(label)) duplicated.add(label);
      encountered.add(label);
    }
    const lines = rows.map((r,i) => '`' + r.number + '` ' + labels[i] + (duplicated.has(labels[i]) ? ' · ' + r.host : ''));
    lines.push('`' + (items.length + 1) + '` 忽略并继续当前流程');
    return '**快捷指令 · ' + heading + '**\n\n' + lines.join('  \n');
  }
  const lines = rows.map(r => '| `' + r.number + '` | ' + r.title + ' | ' + r.project + ' | ' + r.host + ' |');
  lines.push('| `' + (items.length + 1) + '` | 忽略并继续当前流程 | | |');
  return '**可输入 · ' + heading + '**\n\n| 输入 | 对话 | 项目 | 所在主机 |\n| --- | --- | --- | --- |\n' + lines.join('\n');
}

export function completionNotice(body, action, scene) {
  return body + divider + choices(action.items ?? [action], scene);
}

export function formatCompletionDigest(items, scene) {
  return completionNotice(digestHeading + '\n\n当前有 ' + items.length + ' 条已完成的对话仍未读。回复编号查看具体进展。', {items}, scene);
}

export function formatCurrentCompletions(items, scene) {
  return completionNotice(currentHeading + '\n\n共 ' + items.length + ' 条，回复编号查看具体进展。', {items}, scene);
}

// The delivered notice already owns the numbers. Preserve unrelated results
// without repeating the reminder or offering the underlying menu's numbers.
export function withCompletionChoices(text, action, scene) {
  const at = text.lastIndexOf(divider);
  if (at < 0 || !/^(?:\*\*(?:可输入|快捷指令) · |`\?` 查看快捷指令)/.test(text.slice(at + divider.length))) return text;
  if (text.startsWith(currentHeading + '\n\n共 ') || text.startsWith(digestHeading + '\n\n当前有 ')) {
    return formatCurrentCompletions(action.items ?? [action], scene);
  }
  return text.slice(0, at);
}
