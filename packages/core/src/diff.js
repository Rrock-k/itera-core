function splitLines(text) {
  const value = String(text ?? '');
  if (value === '') return [];
  const lines = value.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function createUnifiedDiff(filePath, oldText, newText, oldExists = true, newExists = true) {
  const oldLines = oldExists ? splitLines(oldText) : [];
  const newLines = newExists ? splitLines(newText) : [];
  const table = Array.from({ length: oldLines.length + 1 }, () => Array(newLines.length + 1).fill(0));
  for (let i = oldLines.length - 1; i >= 0; i -= 1) {
    for (let j = newLines.length - 1; j >= 0; j -= 1) {
      table[i][j] = oldLines[i] === newLines[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      ops.push([' ', oldLines[i]]);
      i += 1;
      j += 1;
    } else if (j < newLines.length && (i === oldLines.length || table[i][j + 1] >= table[i + 1][j])) {
      ops.push(['+', newLines[j]]);
      j += 1;
    } else {
      ops.push(['-', oldLines[i]]);
      i += 1;
    }
  }
  if (!ops.some(([kind]) => kind !== ' ')) return '';
  const output = [`--- a/${filePath}`, `+++ b/${filePath}`, `@@ -1,${oldLines.length} +1,${newLines.length} @@`];
  for (const [kind, line] of ops) output.push(`${kind}${line}`);
  return `${output.join('\n')}\n`;
}
