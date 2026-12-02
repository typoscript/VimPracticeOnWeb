import { CursorPosition, VimEditorState } from './types';
import { clampCursor } from './cursor';
import { isKeywordChar } from './wordMotion';
import { pushUndoSnapshot } from './operators';
import { pushUndoSnapshotAt } from './undoHistory';
import { formatLinesRange, cindentOptionsFor, equalOperatorCursor, changeCaseVisual, caseTypeForOperator } from './lineOperators';
import { getTagTextObjectRange, vimTagBlock } from './tagTextObject';
import { reindentChangeHint } from './changelist';
import { getCountedWordObjectRange } from './wordObjectCount';
import { currentSentence } from './sentenceVim';
import { toOperatorRange } from './vimPosition';
import { currentQuote } from './quoteTextObject';
export { getTagTextObjectRange };
import {
  TreesitterObjectType,
  getTreesitterObjectRange,
  detectFunctions,
  detectClasses,
  findFunctionJumpTarget,
} from './treesitterTextObjects';
export type { TreesitterObjectType };
export { getTreesitterObjectRange, detectFunctions, detectClasses, findFunctionJumpTarget };
import { MiniAiScope, getMiniAiNextLastRange } from './miniAiTextObjects';
export type { MiniAiScope };
export { getMiniAiNextLastRange };
import {
  TextObjectRange,
  IndentObjectType,
  IndentObjectRange,
  ParagraphObjectType,
  getIndentObjectRange,
  executeIndentObjectOperator,
  executeLinewiseObjectOperator,
  getParagraphObjectRange,
  executeParagraphObjectOperator,
} from './textObjectsExtended';

export type { TextObjectRange, IndentObjectType, IndentObjectRange, ParagraphObjectType };
export {
  getIndentObjectRange,
  executeIndentObjectOperator,
  executeLinewiseObjectOperator,
  getParagraphObjectRange,
  executeParagraphObjectOperator,
};

export type TextObjectModifier = 'i' | 'a';
export type TextObjectTarget =
  | 'w'
  | 'W'
  | '"'
  | "'"
  | '`'
  | '('
  | ')'
  | '['
  | ']'
  | '{'
  | '}'
  | 'b'
  | 'B'
  | 't'
  | 's';

export type TextObjectType = `${TextObjectModifier}${TextObjectTarget}` | string;

type CharClass = 'word' | 'space' | 'punct';

function getCharClass(ch: string | undefined): CharClass {
  if (!ch) return 'space';
  if (/\s/.test(ch)) return 'space';
  if (isKeywordChar(ch)) return 'word';
  return 'punct';
}

/**
 * 주어진 텍스트 객체 타입에 따라 현재 커서 위치의 범위를 구합니다.
 * (단어 iw/aw, 따옴표 i"/a"/i'/a'/i`/a`, 괄호 및 중괄호 i(/a(/i[/a[/i{/a{ 등 멀티라인 지원)
 */
/**
 * Vim current_block 이 괄호 쌍을 찾는 방법 (findmatch): 커서가 여는 괄호 위면 그 괄호, 아니면 커서 앞에서
 * 짝이 없는 여는 괄호를 뒤로 찾고(사이의 짝 맞은 괄호는 건너뜀), 없으면 커서 뒤에서 처음 나오는 여는 괄호를 찾습니다.
 * 그 괄호의 짝(닫는 괄호)이 없으면 실패합니다 — 더 바깥 쌍이나 다른 쌍으로 넘어가지 않습니다. 따옴표는 무시합니다.
 */
export function findVimBlock(
  lines: string[],
  cursor: CursorPosition,
  openChar: string,
  closeChar: string
): { open: CursorPosition; close: CursorPosition } | null {
  const charAt = (p: CursorPosition) => (lines[p.line] ?? '')[p.col];
  const prev = (p: CursorPosition): CursorPosition | null => {
    if (p.col > 0) return { line: p.line, col: p.col - 1 };
    for (let l = p.line - 1; l >= 0; l--) if ((lines[l] ?? '').length > 0) return { line: l, col: lines[l].length - 1 };
    return null;
  };
  const next = (p: CursorPosition): CursorPosition | null => {
    if (p.col + 1 < (lines[p.line] ?? '').length) return { line: p.line, col: p.col + 1 };
    for (let l = p.line + 1; l < lines.length; l++) if ((lines[l] ?? '').length > 0) return { line: l, col: 0 };
    return null;
  };
  let open: CursorPosition | null = null;
  if (charAt(cursor) === openChar) {
    open = { ...cursor };
  } else {
    let depth = 0;
    for (let p = prev(cursor); p; p = prev(p)) {
      const ch = charAt(p);
      if (ch === closeChar) depth++;
      else if (ch === openChar) {
        if (depth === 0) {
          open = p;
          break;
        }
        depth--;
      }
    }
    if (!open) {
      depth = 0;
      for (let p = next(cursor); p; p = next(p)) {
        const ch = charAt(p);
        if (ch === closeChar) depth++;
        else if (ch === openChar) {
          if (depth === 0) {
            open = p;
            break;
          }
          depth--;
        }
      }
    }
  }
  if (!open) return null;
  let depth = 0;
  for (let p = next(open); p; p = next(p)) {
    const ch = charAt(p);
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      if (depth === 0) return { open, close: p };
      depth--;
    }
  }
  return null;
}

export function getTextObjectRange(
  lines: string[],
  cursor: CursorPosition,
  objectType: TextObjectType,
  count = 1
): TextObjectRange | null {
  const lineText = lines[cursor.line] ?? '';
  if (lines.length === 0) {
    return null;
  }

  // 0. mini.ai 스타일 Next/Last 텍스트 객체 (in"/an"/il"/al", in(/an(/il(/al{ 등)
  const miniAiMatch = objectType.match(/^([ia])([nl])(.)$/);
  if (miniAiMatch) {
    return getMiniAiNextLastRange(
      lines,
      cursor,
      miniAiMatch[1] as 'i' | 'a',
      miniAiMatch[2] as MiniAiScope,
      miniAiMatch[3],
      count
    );
  }

  const col = Math.min(cursor.col, Math.max(0, lineText.length - 1));

  // 1. 단어 / WORD: iw, aw, iW, aW
  if (objectType === 'iw' || objectType === 'aw' || objectType === 'iW' || objectType === 'aW') {
    // Vim current_word: 버퍼 맨 끝 빈 줄의 iw 는 앞 줄 마지막 글자부터 줄바꿈까지 고릅니다 (yiw 가 ".\n").
    if (lineText.length === 0 && objectType[0] === 'i' && cursor.line === lines.length - 1 && cursor.line > 0) {
      const prev = lines[cursor.line - 1] ?? '';
      return { startLine: cursor.line - 1, startCol: Math.max(0, prev.length - 1), endLine: cursor.line, endCol: 0, backward: true };
    }
    if (lineText.length === 0) return null;
    const isBigWord = objectType[1] === 'W';
    const clsAt = (ch: string | undefined): CharClass => {
      const c = getCharClass(ch);
      return isBigWord ? (c === 'space' ? 'space' : 'word') : c;
    };
    const targetClass = clsAt(lineText[col]);

    let startCol = col;
    while (startCol > 0 && clsAt(lineText[startCol - 1]) === targetClass) {
      startCol--;
    }

    let endCol = col;
    while (endCol < lineText.length - 1 && clsAt(lineText[endCol + 1]) === targetClass) {
      endCol++;
    }

    if (objectType[0] === 'i') {
      return { startCol, endCol };
    }

    // aw / aW: around word/WORD (뒤 공백 또는 앞 공백 포함)
    if (targetClass !== 'space') {
      let newEndCol = endCol;
      while (newEndCol < lineText.length - 1 && clsAt(lineText[newEndCol + 1]) === 'space') {
        newEndCol++;
      }

      if (newEndCol > endCol) {
        return { startCol, endCol: newEndCol };
      }

      let newStartCol = startCol;
      while (newStartCol > 0 && clsAt(lineText[newStartCol - 1]) === 'space') {
        newStartCol--;
      }
      return { startCol: newStartCol, endCol };
    } else {
      let newEndCol = endCol;
      if (newEndCol < lineText.length - 1) {
        const nextClass = clsAt(lineText[newEndCol + 1]);
        while (newEndCol < lineText.length - 1 && clsAt(lineText[newEndCol + 1]) === nextClass) {
          newEndCol++;
        }
      }
      return { startCol, endCol: newEndCol };
    }
  }

  // 2. 따옴표: i", a", i', a', i`, a`
  const quoteChar =
    objectType.endsWith('"') ? '"' :
    objectType.endsWith("'") ? "'" :
    objectType.endsWith('`') ? '`' : null;

  if (quoteChar) {
    const res = currentQuote(lineText, cursor.col, count, objectType[0] === 'a', quoteChar);
    if (!res || res.kind !== 'operator') return null;
    return res.isEmpty
      ? { startCol: res.startCol, endCol: res.startCol - 1, isEmpty: true }
      : { startCol: res.startCol, endCol: res.endCol };
  }

  // 3. 괄호 및 블록: i(, a(, i), a), i[, a[, i], a], i{, a{, i}, a}, ib, ab, iB, aB
  const bracketModifier = objectType[0] as 'i' | 'a';
  const bracketTarget = objectType.slice(1);

  let openChar = '';
  let closeChar = '';
  if (bracketTarget === '(' || bracketTarget === ')' || bracketTarget === 'b') {
    openChar = '(';
    closeChar = ')';
  } else if (bracketTarget === '[' || bracketTarget === ']') {
    openChar = '[';
    closeChar = ']';
  } else if (bracketTarget === '{' || bracketTarget === '}' || bracketTarget === 'B') {
    openChar = '{';
    closeChar = '}';
  } else if (bracketTarget === '<' || bracketTarget === '>') {
    // i< / a< : 꺾쇠 괄호 (HTML 태그 속성, 제네릭 타입 등)
    openChar = '<';
    closeChar = '>';
  }

  if (openChar && closeChar) {
    const target = findVimBlock(lines, cursor, openChar, closeChar);
    if (!target) {
      return null;
    }

    // 단일 라인 매칭
    if (target.open.line === target.close.line) {
      const lineIdx = target.open.line;
      if (bracketModifier === 'i') {
        if (target.open.col + 1 === target.close.col) {
          // 빈 괄호
          if (lineIdx === cursor.line) {
            return {
              startCol: target.open.col + 1,
              endCol: target.open.col,
              isEmpty: true,
            };
          }
          return {
            startLine: lineIdx,
            startCol: target.open.col + 1,
            endLine: lineIdx,
            endCol: target.open.col,
            isEmpty: true,
          };
        }
        if (lineIdx === cursor.line) {
          return {
            startCol: target.open.col + 1,
            endCol: target.close.col - 1,
          };
        }
        return {
          startLine: lineIdx,
          startCol: target.open.col + 1,
          endLine: lineIdx,
          endCol: target.close.col - 1,
        };
      } else {
        // bracketModifier === 'a'
        if (lineIdx === cursor.line) {
          return {
            startCol: target.open.col,
            endCol: target.close.col,
          };
        }
        return {
          startLine: lineIdx,
          startCol: target.open.col,
          endLine: lineIdx,
          endCol: target.close.col,
        };
      }
    }

    // 멀티 라인 매칭 (target.open.line < target.close.line)
    if (bracketModifier === 'i') {
      // Vim current_block(): 여는 괄호가 줄 끝이면 다음 줄 처음부터, 닫는 괄호 앞이 들여쓰기뿐이면 이전 줄 끝까지.
      // 둘 다 해당하면 사이 줄들을 줄 단위로 다룹니다. (di{ 는 { 줄과 } 줄을 남기고 안쪽 줄만 삭제)
      const openAtEol = (lines[target.open.line] ?? '').slice(target.open.col + 1).trim() === '';
      const closeAtSol = (lines[target.close.line] ?? '').slice(0, target.close.col).trim() === '';
      const start = openAtEol
        ? { line: target.open.line + 1, col: 0 }
        : { line: target.open.line, col: target.open.col + 1 };
      const end = closeAtSol
        ? { line: target.close.line - 1, col: Math.max(0, (lines[target.close.line - 1] ?? '').length - 1) }
        : { line: target.close.line, col: target.close.col - 1 };
      if (start.line > end.line) {
        // 괄호 사이에 내용이 없음 ({ 다음 줄에 바로 }): Vim 은 다음 줄로 넘어간 시작(닫는 괄호 위)에 빈 범위를 둡니다.
        const at = openAtEol ? { line: target.open.line + 1, col: 0 } : { line: target.open.line, col: target.open.col + 1 };
        return {
          startLine: at.line,
          startCol: at.col,
          endLine: at.line,
          endCol: at.col - 1,
          isEmpty: true,
        };
      }
      return {
        startLine: start.line,
        startCol: start.col,
        endLine: end.line,
        endCol: end.col,
        linewise: openAtEol && closeAtSol,
      };
    } else {
      // bracketModifier === 'a'
      return {
        startLine: target.open.line,
        startCol: target.open.col,
        endLine: target.close.line,
        endCol: target.close.col,
      };
    }
  }

  // 4. HTML / JSX 태그: it, at
  if (objectType === 'it' || objectType === 'at') {
    return getTagTextObjectRange(lines, cursor, objectType[0] as 'i' | 'a');
  }

  // 5. Treesitter 스타일 구조적 텍스트 객체: af/if (함수), ac/ic (클래스), aa/ia (인자)
  if (
    objectType === 'af' ||
    objectType === 'if' ||
    objectType === 'ac' ||
    objectType === 'ic' ||
    objectType === 'aa' ||
    objectType === 'ia'
  ) {
    return getTreesitterObjectRange(lines, cursor, objectType);
  }

  return null;
}

/**
 * count 번째로 커서를 감싼 괄호·태그 쌍의 범위 (Vim current_block / current_tagblock 의 [count]).
 * 바깥쪽 쌍으로 가려면 지금 쌍의 여는 기호 바로 앞 글자에서 다시 찾습니다. 쌍이 모자라면 null.
 */
function getNestedPairRange(
  lines: string[],
  cursor: CursorPosition,
  objectType: TextObjectType,
  count: number
): TextObjectRange | null {
  const around = `a${objectType.slice(1)}` as TextObjectType;
  let outer = getTextObjectRange(lines, cursor, around);
  for (let level = 2; level <= count; level++) {
    if (!outer) return null;
    const line = outer.startLine ?? cursor.line;
    const col = outer.startCol;
    let back: CursorPosition | null = null;
    if (col > 0) back = { line, col: col - 1 };
    else if (line > 0) back = { line: line - 1, col: Math.max(0, (lines[line - 1] ?? '').length - 1) };
    if (!back) return null;
    const next = getTextObjectRange(lines, back, around);
    // 새 쌍이 이전 쌍을 실제로 감싸야 합니다 (커서 뒤쪽 쌍을 잡으면 실패).
    const prevStart = { line, col };
    const prevEnd = { line: outer.endLine ?? line, col: outer.endCol };
    const contains =
      next &&
      ((next.startLine ?? back.line) < prevStart.line ||
        ((next.startLine ?? back.line) === prevStart.line && next.startCol < prevStart.col)) &&
      ((next.endLine ?? back.line) > prevEnd.line ||
        ((next.endLine ?? back.line) === prevEnd.line && next.endCol > prevEnd.col));
    if (!contains) return null;
    outer = next;
  }
  if (!outer) return null;
  const opening = { line: outer.startLine ?? cursor.line, col: outer.startCol };
  return getTextObjectRange(lines, opening, objectType);
}

/**
 * 문자 단위 텍스트 객체가 d 와 함께 줄 단위로 바뀌는 경우입니다 (Vim op_delete):
 * 여러 줄에 걸치고, 시작이 들여쓰기 안이며 끝 뒤에 공백만 남으면 줄 단위 삭제입니다.
 */
function becomesLinewise(lines: string[], range: TextObjectRange, operator: string): boolean {
  if (range.isEmpty || operator === 'v') return false;
  const startLine = range.startLine ?? 0;
  const endLine = range.endLine ?? startLine;
  const startText = lines[startLine] ?? '';
  const endText = lines[endLine] ?? '';
  const inIndent = startText.slice(0, range.startCol).trim() === '';
  if (!inIndent) return false;
  return operator === 'd' && endLine > startLine && endText.slice(range.endCol + 1).trim() === '';
}

/**
 * 텍스트 객체와 연산자(d, c, y, v, =, gu, gU, g~)를 조합하여 실행합니다. (숫자 카운트 및 멀티라인 지원)
 */
export function executeTextObjectOperator(
  state: VimEditorState,
  operator: 'd' | 'c' | 'y' | 'v' | '=' | 'gu' | 'gU' | 'g~' | 'g?',
  objectType: TextObjectType,
  count = 1
): VimEditorState {
  let curState = state;
  // 문장(is, as) 및 구조적 블록(af, if, ac, ic)은 [count] 를 범위 계산에 반영하여 한 번만 적용합니다
  const isSentence = objectType === 'is' || objectType === 'as';
  const isStructuralBlock =
    objectType === 'af' || objectType === 'if' || objectType === 'ac' || objectType === 'ic';
  const isMiniAi = /^[ia][nl].$/.test(objectType);
  // 괄호·태그 객체의 [count] 는 count 번째로 감싼 쌍을 고릅니다 (d2i( 는 바깥 괄호 안쪽). 쌍이 모자라면 실패.
  const isNestedPair = /^[ia][()[\]{}<>bBt]$/.test(objectType);
  // 태그 객체는 Vim current_tagblock 이식으로 [count]·비주얼 확장까지 한 번에 구합니다.
  const isTag = objectType === 'it' || objectType === 'at';
  let nestedRange: TextObjectRange | null | undefined;
  if (isTag) {
    const blk = vimTagBlock(curState.lines, curState.cursor, objectType === 'at', Math.max(1, count), operator === 'v' ? curState.visualAnchor ?? curState.cursor : undefined);
    if (!blk) return { ...curState, bell: true, pendingKeys: undefined };
    if (operator === 'v') {
      return { ...curState, mode: 'VISUAL', visualAnchor: blk.start, cursor: blk.empty ? blk.start : blk.end, pendingKeys: undefined };
    }
    const { start, end } = blk;
    nestedRange = blk.empty
      ? { startLine: start.line, startCol: start.col, endLine: start.line, endCol: start.col - 1, isEmpty: true }
      : { startLine: start.line, startCol: start.col, endLine: end.line, endCol: blk.inclusive ? end.col : end.col - 1 };
  } else {
    nestedRange = isNestedPair && count > 1 ? getNestedPairRange(curState.lines, curState.cursor, objectType, count) : undefined;
  }
  if (nestedRange === null) return { ...curState, bell: true, pendingKeys: undefined };
  // 연산자와 함께 쓴 [count]iw/aw/iW/aW 는 Vim current_word 로 한 번에 범위를 구합니다 (여러 줄에 걸침).
  const isWordObject = operator !== 'v' && /^[ia][wW]$/.test(objectType);
  const wordRange = isWordObject
    ? getCountedWordObjectRange(curState.lines, curState.cursor, objectType[0] === 'a', objectType[1] === 'W', count)
    : undefined;
  if (wordRange && 'failed' in wordRange) return { ...curState, cursor: wordRange.failed, bell: true, pendingKeys: undefined };
  // 문장 객체는 Vim current_sent 이식으로 범위(연산자) 또는 새 선택(비주얼)을 구합니다.
  if (isSentence && operator === 'v') {
    const sel = currentSentence(curState.lines, curState.cursor, count, objectType[0] === 'a', curState.visualAnchor ?? curState.cursor);
    if (sel.kind === 'visual') {
      const fit = (p: CursorPosition) => ({ line: p.line, col: Math.max(0, Math.min(p.col, (curState.lines[p.line] ?? '').length - 1)) });
      return { ...curState, mode: 'VISUAL', visualAnchor: fit(sel.anchor), cursor: fit(sel.cursor), pendingKeys: undefined };
    }
  }
  const sentenceRange = isSentence && operator !== 'v'
    ? (() => {
        const res = currentSentence(curState.lines, curState.cursor, count, objectType[0] === 'a');
        return res.kind === 'operator' ? toOperatorRange(curState.lines, res.start, res.end, res.inclusive) : undefined;
      })()
    : undefined;
  // 따옴표 객체는 Vim current_quote 로 한 번만 구합니다 ([count] 2 이상이면 i" 도 따옴표 포함).
  const isQuote = /^[ia]["'`]$/.test(objectType);
  if (isQuote && operator === 'v') {
    const anchor = curState.visualAnchor ?? curState.cursor;
    // Vim: 비주얼 선택이 여러 줄이면 따옴표 객체는 실패합니다.
    if (anchor.line !== curState.cursor.line) return { ...curState, bell: true, pendingKeys: undefined };
    const line = curState.lines[curState.cursor.line] ?? '';
    const sel = currentQuote(line, curState.cursor.col, count, objectType[0] === 'a', objectType[1], anchor.col);
    if (!sel || sel.kind !== 'visual') return { ...curState, bell: true, pendingKeys: undefined };
    const fit = (c: number) => Math.max(0, Math.min(c, line.length - 1));
    return {
      ...curState,
      mode: 'VISUAL',
      visualAnchor: { line: anchor.line, col: fit(sel.anchorCol ?? anchor.col) },
      cursor: { line: curState.cursor.line, col: fit(sel.cursorCol) },
      pendingKeys: undefined,
    };
  }
  const steps = isSentence || isStructuralBlock || isMiniAi || isNestedPair || isWordObject || isQuote ? 1 : count;

  for (let step = 0; step < steps; step++) {
    const range = sentenceRange ?? (wordRange as TextObjectRange | undefined) ?? nestedRange ?? (isSentence
      ? null
      : isStructuralBlock
        ? getTreesitterObjectRange(curState.lines, curState.cursor, objectType as TreesitterObjectType, count)
        : getTextObjectRange(curState.lines, curState.cursor, objectType, count));
    if (!range) {
      // 빈 줄의 iw / iW / is 는 Vim 에서 빈 범위로 성공합니다 (ciw 는 INSERT 로 들어감).
      const emptyLineWordObject =
        step === 0 &&
        (objectType === 'iw' || objectType === 'iW' || objectType === 'is') &&
        (curState.lines[curState.cursor.line] ?? '') === '';
      if (emptyLineWordObject) {
        if (operator === 'c') return { ...pushUndoSnapshot(curState), mode: 'INSERT', pendingKeys: undefined };
        if (operator === '=') return { ...pushUndoSnapshot(curState), pendingKeys: undefined };
        // Vim: 빈 범위의 복사는 빈 문자열을 레지스터에 씁니다 (삭제는 레지스터를 건드리지 않음).
        if (operator === 'y') return { ...curState, clipboard: { type: 'text', content: '' }, pendingKeys: undefined };
        return { ...curState, pendingKeys: undefined };
      }
      // Vim: 그 밖에 텍스트 객체가 없으면 연산자는 실패합니다 (ca( 가 INSERT 로 들어가지 않음, bell).
      if (isMiniAi || step === 0) {
        return { ...curState, bell: true, pendingKeys: undefined };
      }
      return { ...curState, pendingKeys: undefined };
    }

    const startLine = range.startLine ?? curState.cursor.line;
    const endLine = range.endLine ?? curState.cursor.line;
    const startCol = range.startCol;
    const endCol = range.endCol;

    // 줄 단위 블록 (여러 줄 i{ 등): d / c / y / = / 대소문자 연산은 줄 단위로
    if ((range.linewise || becomesLinewise(curState.lines, range, operator)) && operator !== 'v') {
      return executeLinewiseObjectOperator(curState, operator, { startLine, endLine }, range.linewise ? range.endAdjusted ?? true : false, isStructuralBlock);
    }

    const emptyBracket = range.isEmpty && /^[ia][()[\]{}<>bB]$/.test(objectType);
    // 빈 괄호 객체(`()`, `{` 다음 줄 `}`)의 대소문자 연산은 아무것도 바꾸지 않고 커서만 빈 범위 시작으로 갑니다 (Vim current_block).
    if (emptyBracket && (operator === 'gu' || operator === 'gU' || operator === 'g~' || operator === 'g?')) {
      return { ...curState, cursor: { line: startLine, col: startCol }, pendingKeys: undefined };
    }

    // 대소문자 변환 (gu, gU, g~)
    if (operator === 'gu' || operator === 'gU' || operator === 'g~' || operator === 'g?') {
      const visualState: VimEditorState = {
        ...curState,
        mode: 'VISUAL',
        visualAnchor: {
          line: startLine,
          col: Math.min(startCol, (curState.lines[startLine] ?? '').length),
        },
        cursor: {
          line: endLine,
          col: endCol,
        },
      };
      const caseType = caseTypeForOperator(operator);
      return changeCaseVisual(visualState, caseType);
    }

    // 자동 들여쓰기 정렬 (=)
    if (operator === '=') {
      // Vim op_reindent: 바뀐 줄이 없어도 실행 취소 단위가 생기고, 실행 취소 커서는 객체 시작(oap->start)입니다.
      const stateWithSnapshot = pushUndoSnapshotAt(curState, { line: startLine, col: startCol }, { start: startLine, end: endLine });
      const nextLines = formatLinesRange(curState.lines, startLine, endLine, cindentOptionsFor(curState));
      return {
        ...stateWithSnapshot,
        lines: nextLines,
        cursor: equalOperatorCursor(curState, nextLines, startLine),
        pendingKeys: undefined,
        ...reindentChangeHint(curState.lines, nextLines, startLine),
      };
    }

    // VISUAL 모드 영역 지정 (v)
    if (operator === 'v') {
      const isMulti = startLine !== endLine;
      // 버퍼 끝 빈 줄의 viw: Vim 은 앵커를 빈 줄에 두고 커서를 앞 줄 마지막 글자로 옮깁니다 (VIsual = start_pos).
      const fresh = !curState.visualAnchor || (curState.visualAnchor.line === curState.cursor.line && curState.visualAnchor.col === curState.cursor.col);
      if ('backward' in range && range.backward && fresh) {
        return { ...curState, mode: 'VISUAL', visualAnchor: { line: endLine, col: 0 }, cursor: { line: startLine, col: startCol }, pendingKeys: undefined };
      }
      return {
        ...curState,
        mode: 'VISUAL',
        visualAnchor: {
          line: startLine,
          col: Math.min(startCol, (curState.lines[startLine] ?? '').length),
        },
        cursor: {
          line: endLine,
          // Vim current_block: 여는 괄호가 줄 끝이라 다음 줄부터 고른 i{ / i( 는 끝 줄의 줄바꿈까지 고릅니다 (커서가 NUL 위, vi}d 가 줄을 합침).
          col: range.linewise ? (curState.lines[endLine] ?? '').length : isMulti ? Math.max(0, endCol) : Math.max(startCol, endCol),
        },
        pendingKeys: undefined,
      };
    }

    // 클립보드에 담을 내용 추출
    let content = '';
    if (!range.isEmpty) {
      if (startLine === endLine) {
        content = (curState.lines[startLine] ?? '').slice(startCol, endCol + 1);
      } else {
        const parts: string[] = [];
        parts.push((curState.lines[startLine] ?? '').slice(startCol));
        for (let l = startLine + 1; l < endLine; l++) {
          parts.push(curState.lines[l] ?? '');
        }
        // 끝이 -1 열이면 앞 줄의 줄바꿈까지입니다 (닫는 태그가 줄 처음인 it).
        if (endCol >= 0 || isTag) {
          parts.push((curState.lines[endLine] ?? '').slice(0, endCol + 1));
        }
        content = parts.join('\n');
      }
    }

    // 복사 (y)
    if (operator === 'y') {
      return {
        ...curState,
        // Vim: 복사 후 커서는 복사한 범위의 시작으로 갑니다 (yiw 는 단어 첫 글자).
        // 빈 i" (`""`) 는 Vim 처럼 빈 범위의 시작(닫는 따옴표)으로 갑니다.
        cursor: range.isEmpty && !isQuote && !emptyBracket && !isTag ? curState.cursor : clampCursor(curState.lines, { line: startLine, col: startCol }, 'NORMAL'),
        clipboard: {
          type: 'text',
          content,
        },
        lastBracketMarks: {
          start: { row: startLine, col: startCol },
          end: { row: endLine, col: endCol },
        },
        pendingKeys: undefined,
      };
    }

    // 삭제(d) 또는 수정(c)
    const stateWithSnapshot = pushUndoSnapshot(curState);

    let nextLines: string[];
    if (range.isEmpty) {
      nextLines = [...curState.lines];
    } else if (startLine === endLine) {
      const lineText = curState.lines[startLine] ?? '';
      const newLine = lineText.slice(0, startCol) + lineText.slice(endCol + 1);
      nextLines = [...curState.lines];
      nextLines[startLine] = newLine;
    } else {
      const firstLineText = curState.lines[startLine] ?? '';
      const lastLineText = curState.lines[endLine] ?? '';
      const mergedLine =
        firstLineText.slice(0, startCol) + lastLineText.slice(Math.max(0, endCol + 1));
      nextLines = [
        ...curState.lines.slice(0, startLine),
        mergedLine,
        ...curState.lines.slice(endLine + 1),
      ];
    }

    if (operator === 'c') {
      return {
        ...stateWithSnapshot,
        lines: nextLines,
        cursor: { line: startLine, col: startCol },
        mode: 'INSERT',
        clipboard: {
          type: 'text',
          content,
        },
        pendingKeys: undefined,
      };
    }

    // operator === 'd'
    const clampedCursor = clampCursor(
      nextLines,
      { line: startLine, col: startCol },
      'NORMAL'
    );

    curState = {
      ...stateWithSnapshot,
      lines: nextLines,
      cursor: clampedCursor,
      clipboard: {
        type: 'text',
        content,
      },
      pendingKeys: undefined,
    };
  }

  return curState;
}
