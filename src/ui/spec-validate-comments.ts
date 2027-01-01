const FENCE_PATTERN = /^\s*(`{3,}|~{3,})/;

export function blankHtmlComments(lines: string[]): string[] {
  const result: string[] = [];
  let fence = '';
  let inComment = false;
  for (const line of lines) {
    const fenceMatch = FENCE_PATTERN.exec(line);
    if (fence.length > 0) {
      if (fenceMatch && fenceMatch[1]?.[0] === fence[0] && (fenceMatch[1]?.length ?? 0) >= fence.length) {
        fence = '';
      }
      result.push(line);
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1] ?? '';
      result.push(line);
      continue;
    }
    let visible = '';
    let rest = line;
    if (inComment) {
      const close = rest.indexOf('-->');
      if (close < 0) {
        result.push('');
        continue;
      }
      rest = rest.slice(close + 3);
      inComment = false;
    }
    while (rest.length > 0) {
      const open = rest.indexOf('<!--');
      if (open < 0) {
        visible += rest;
        break;
      }
      visible += rest.slice(0, open);
      const close = rest.indexOf('-->', open + 4);
      if (close < 0) {
        inComment = true;
        break;
      }
      rest = rest.slice(close + 3);
    }
    result.push(visible);
  }
  return result;
}
