import type { CursorPosition } from './types';
import { virtualColumnOf } from './virtualColumn';

/**
 * 블록 레지스터 붙여넣기 (Neovim register.c do_put 의 kMTBlockWise 부분 이식).
 *
 * 넣을 자리는 화면 열로 정합니다: `p` 는 커서 글자의 마지막 화면 열 다음, `P`(또는 빈 줄·줄 끝)는 커서 글자의 첫 화면 열.
 * 줄마다 그 화면 열까지 걸어가서, 줄이 짧으면 공백으로 채우고, 그 열이 탭 가운데면 탭을 공백으로 나눕니다.
 * 각 조각은 블록 너비(y_width + 1)에 모자란 만큼 뒤에 공백을 붙이는데(조각 안의 탭은 늘 'tabstop' 폭으로 셈),
 * 줄이 짧아 뒤에 글자가 없으면 마지막 반복 뒤에는 붙이지 않습니다.
 */
export interface BlockPutResult {
  lines: string[];
  /** 붙인 뒤 커서 (`gp` 면 블록 마지막 줄의 끝 다음) — 호출부가 NORMAL 로 제한 */
  cursor: CursorPosition;
  /** '[ 의 열과 '] 의 줄·열 */
  startCol: number;
  endRow: number;
  endCol: number;
}

export function putBlockRegister(
  lines: readonly string[],
  cursor: CursorPosition,
  blockLines: readonly string[],
  blockWidth: number,
  forward: boolean,
  count: number,
  tabstop: number,
  cursorAtEnd: boolean
): BlockPutResult {
  const ts = Math.max(1, tabstop);
  const curText = lines[cursor.line] ?? '';
  let curCol = cursor.col;
  let col: number;
  if (forward && cursor.col < curText.length) {
    col = virtualColumnOf(curText, cursor.col, ts) + 1;
    curCol++;
  } else {
    col = cursor.col <= 0 ? 0 : virtualColumnOf(curText, Math.min(cursor.col, curText.length) - 1, ts) + 1 + Math.max(0, cursor.col - curText.length);
  }
  const n = Math.max(1, count);
  const next = [...lines];
  let lastTextcol = 0;
  let lastTotlen = 0;
  for (let i = 0; i < blockLines.length; i++) {
    const row = cursor.line + i;
    while (row >= next.length) next.push('');
    const old = next[row];
    let vcol = 0;
    let p = 0;
    let incr = 0;
    while (vcol < col && p < old.length) {
      incr = old[p] === '\t' ? ts - (vcol % ts) : 1;
      vcol += incr;
      p++;
    }
    let textcol = p;
    const shortline = vcol < col || (vcol === col && p >= old.length);
    let startspaces = 0;
    let endspaces = 0;
    let delcount = 0;
    if (vcol < col) {
      startspaces = col - vcol;
    } else if (vcol > col) {
      endspaces = vcol - col;
      startspaces = incr - endspaces;
      textcol--;
      delcount = 1;
      // 탭만 공백으로 나눌 수 있습니다
      if (old[textcol] !== '\t') {
        delcount = 0;
        endspaces = 0;
      }
    }
    const seg = blockLines[i];
    let spaces = blockWidth;
    for (const ch of seg) spaces -= ch === '\t' ? ts : 1;
    if (spaces < 0) spaces = 0;
    let totlen = n * (seg.length + spaces) + startspaces + endspaces;
    let out = old.slice(0, textcol) + ' '.repeat(startspaces);
    for (let j = 0; j < n; j++) {
      out += seg;
      // 블록 뒤 공백은 뒤에 글자가 있을 때만
      if ((j < n - 1 || !shortline) && spaces > 0) out += ' '.repeat(spaces);
      else totlen -= spaces;
    }
    out += ' '.repeat(endspaces) + old.slice(textcol + delcount);
    next[row] = out;
    if (i === 0) curCol += startspaces;
    lastTextcol = textcol;
    lastTotlen = totlen;
  }
  const endRow = cursor.line + blockLines.length - 1;
  const endCol = lastTextcol + lastTotlen - 1;
  const outCursor = cursorAtEnd
    ? { line: endRow, col: Math.min(endCol + 1, (next[endRow] ?? '').length) }
    : { line: cursor.line, col: curCol };
  return { lines: next, cursor: outCursor, startCol: curCol, endRow, endCol };
}
