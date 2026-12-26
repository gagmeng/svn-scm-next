// 两个面板都先匹配完整路径，再按原文坐标分配给文件名和目录。
// terms 已转小写；路径中的分隔符可以参与匹配，但不额外渲染。
function highlightPath(path, name, dir, terms, folded = path.toLowerCase()) {
  const spans = [];
  let offsets;
  // İ 等字符转小写会变长，不能直接用折叠后的下标切割原文。
  if (folded.length !== path.length) {
    offsets = [];
    let start = 0;
    for (const ch of path) {
      const end = start + ch.length;
      for (let i = 0; i < ch.toLowerCase().length; i++) offsets.push([start, end]);
      start = end;
    }
  }
  for (const term of terms) {
    if (!term) continue;
    let hit = folded.indexOf(term);
    while (hit !== -1) {
      const end = hit + term.length;
      spans.push(offsets ? [offsets[hit][0], offsets[end - 1][1]] : [hit, end]);
      hit = folded.indexOf(term, end);
    }
  }
  const merged = [];
  for (const span of spans.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push(span);
  }

  function paint(node, base) {
    if (!node || (!merged.length && !node.firstElementChild)) return;
    const text = node.textContent;
    let cursor = 0;
    node.replaceChildren();
    for (const [start, end] of merged) {
      const left = Math.max(start - base, 0);
      const right = Math.min(end - base, text.length);
      if (left >= right) continue;
      const mark = document.createElement("mark");
      mark.className = "found";
      mark.textContent = text.slice(left, right);
      node.append(text.slice(cursor, left), mark);
      cursor = right;
    }
    node.append(text.slice(cursor));
  }
  paint(name, path.length - name.textContent.length);
  paint(dir, 0);
  return merged.length > 0;
}
