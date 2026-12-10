// Render Codex output with DOM text nodes. HTML examples stay literal text.
export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function inline(container, source) {
  const parts = /\\([!-/:-@\[-\x60{-~])|\x60([^\x60\n]+)\x60|\*\*((?:\\.|[^*\\]|\*(?!\*))+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let start = 0;
  for (const match of source.matchAll(parts)) {
    container.append(source.slice(start, match.index));
    if (match[1]) container.append(match[1]);
    else if (match[2]) container.append(element('code', '', match[2]));
    else if (match[3]) {
      const strong = element('strong');
      inline(strong, match[3]);
      container.append(strong);
    } else {
      const link = element('a', '', match[4]);
      link.href = match[5];
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      container.append(link);
    }
    start = match.index + match[0].length;
  }
  container.append(source.slice(start));
}

function cells(line) {
  const row = line.trim();
  const values = [];
  let value = '';
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '\\' && i + 1 < row.length) {
      value += row[i] + row[++i];
    } else if (row[i] === '|') {
      if (i > 0) values.push(value.trim());
      value = '';
    } else value += row[i];
  }
  if (value || !row.endsWith('|')) values.push(value.trim());
  return values;
}

export function markdown(text) {
  const body = element('div', 'wb-markdown');
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  let paragraph, list;
  const reset = () => { paragraph = null; list = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) { reset(); continue; }
    const fence = /^\s{0,3}(\x60{3,}|~{3,})/.exec(line);
    if (fence) {
      const pre = element('pre'), code = element('code'), content = [];
      const end = new RegExp('^\\s{0,3}' + fence[1][0] + '{' + fence[1].length + ',}\\s*$');
      while (++i < lines.length && !end.test(lines[i])) content.push(lines[i]);
      code.textContent = content.join('\n');
      pre.append(code); body.append(pre); reset(); continue;
    }
    const rules = lines[i + 1]?.includes('-') && line.includes('|') ? cells(lines[i + 1]) : [];
    if (rules.length && rules.every(rule => /^:?-+:?$/.test(rule)) && rules.length === cells(line).length) {
      const wrap = element('div', 'wb-table-wrap'), table = element('table');
      const add = (section, parts, tag) => {
        const row = section.insertRow();
        rules.forEach((rule, col) => {
          const cell = element(tag);
          if (tag === 'th') cell.scope = 'col';
          if (rule.endsWith(':')) cell.dataset.align = rule.startsWith(':') ? 'center' : 'right';
          inline(cell, parts[col] || '');
          row.append(cell);
        });
      };
      add(table.createTHead(), cells(line), 'th');
      i++;
      const rows = table.createTBody();
      while (lines[i + 1]?.includes('|') && lines[i + 1].trim()) add(rows, cells(lines[++i]), 'td');
      wrap.append(table); body.append(wrap); reset(); continue;
    }
    const heading = /^#{1,6}\s+(.+)/.exec(line), quote = /^>\s?(.*)/.exec(line);
    if (heading || quote) {
      const block = element(heading ? 'h4' : 'blockquote');
      inline(block, (heading || quote)[1]); body.append(block); reset(); continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { body.append(element('hr')); reset(); continue; }
    const item = /^\s*(?:([-+*])|(\d+)[.)])\s+(.+)/.exec(line);
    if (item) {
      const tag = item[1] ? 'ul' : 'ol';
      if (list?.localName !== tag) {
        list = element(tag);
        if (item[2]) list.start = Number(item[2]);
        body.append(list);
      }
      const li = element('li'); inline(li, item[3]); list.append(li); paragraph = null; continue;
    }
    list = null;
    if (!paragraph) { paragraph = element('p'); body.append(paragraph); }
    else paragraph.append(element('br'));
    inline(paragraph, line);
  }
  return body;
}
