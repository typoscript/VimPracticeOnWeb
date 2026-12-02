import { VimEditorState } from './types';
import { clampCursor } from './cursor';
import { getRegisterContent, macroKeyToRegisterText } from './registers';
import { lookupDigraph } from './digraphs';
import { insertTextAtCursor } from './engineHelpers';
import { getOptions } from './setOptionsCore';
import { rebuildIndent } from './operators';
import { appendTabSpans, expandTypedTabsWithSpans, lastInsertFields, typedInsertText } from './insertTabSpans';

function insertLiteralChar(
  targetState: VimEditorState,
  ch: string,
  extraChangeKeys: string[],
  isReplayingDot: boolean
): VimEditorState {
  const tLine = targetState.cursor.line;
  const tCol = targetState.cursor.col;
  const lineStr = targetState.lines[tLine] ?? '';
  const nextBlock = targetState.blockInsertSession
    ? { ...targetState.blockInsertSession, typedChars: [...targetState.blockInsertSession.typedChars, ch] }
    : undefined;
  const nextLines = [...targetState.lines];
  nextLines[tLine] = lineStr.slice(0, tCol) + ch + lineStr.slice(tCol);
  const nextChangeKeys =
    !isReplayingDot && targetState.currentChangeKeys
      ? [...targetState.currentChangeKeys, ...extraChangeKeys]
      : targetState.currentChangeKeys;
  return {
    ...targetState,
    lines: nextLines,
    cursor: { line: tLine, col: tCol + ch.length },
    literalNextPending: undefined,
    blockInsertSession: nextBlock,
    currentChangeKeys: nextChangeKeys,
    currentInsertText: (targetState.currentInsertText ?? '') + ch,
  };
}

/** Vim get_literal 의 숫자 입력 방식: 접두 글자·최대 자릿수·진법 */
const LITERAL_KINDS = {
  hex4: { prefix: 'u', max: 4, radix: 16, digit: /^[0-9a-fA-F]$/ },
  hex8: { prefix: 'U', max: 8, radix: 16, digit: /^[0-9a-fA-F]$/ },
  hex2: { prefix: 'x', max: 2, radix: 16, digit: /^[0-9a-fA-F]$/ },
  oct: { prefix: 'o', max: 3, radix: 8, digit: /^[0-7]$/ },
  dec: { prefix: '', max: 3, radix: 10, digit: /^[0-9]$/ },
} as const;
type LiteralKind = keyof typeof LITERAL_KINDS;

/** 입력한 숫자를 글자로 (u/U 가 아니면 Vim 처럼 255 로 자름, 잘못된 코드 포인트는 null) */
function decodeLiteralDigits(kind: LiteralKind, digits: string): string | null {
  if (!digits) return null;
  let cp = parseInt(digits, LITERAL_KINDS[kind].radix);
  if (kind !== 'hex4' && kind !== 'hex8') cp = Math.min(cp, 255);
  if (Number.isNaN(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
  return String.fromCodePoint(cp);
}

/**
 * Ctrl+v 리터럴 삽입과 숫자 코드 입력 (Vim get_literal): `065`(10진 3자리), `o101`(8진), `x41`(16진 2자리),
 * `uXXXX`, `UXXXXXXXX`. 자릿수가 차기 전에 숫자가 아닌 키가 오면 거기까지로 글자를 넣고 그 키는 이어서 처리합니다.
 */
export function handleInsertLiteralNext(
  state: VimEditorState,
  key: string,
  isReplayingDot: boolean
): { handled: boolean; state: VimEditorState } {
  if (state.literalNextPending) {
    if (typeof state.literalNextPending === 'object') {
      const { kind, digits } = state.literalNextPending;
      const spec = LITERAL_KINDS[kind];
      const prefixKeys = spec.prefix ? [spec.prefix] : [];

      if (spec.digit.test(key)) {
        const nextDigits = digits + key;
        if (nextDigits.length >= spec.max) {
          const ch = decodeLiteralDigits(kind, nextDigits);
          return {
            handled: true,
            state: ch
              ? insertLiteralChar(state, ch, ['Ctrl-v', ...prefixKeys, ...nextDigits], isReplayingDot)
              : { ...state, literalNextPending: undefined },
          };
        }
        return {
          handled: true,
          state: {
            ...state,
            literalNextPending: { kind, digits: nextDigits },
          },
        };
      }

      const resolved = decodeLiteralDigits(kind, digits);
      const afterHex: VimEditorState = resolved
        ? insertLiteralChar(
            state,
            resolved,
            ['Ctrl-v', ...prefixKeys, ...digits],
            isReplayingDot
          )
        : { ...state, literalNextPending: undefined };

      // 숫자가 아닌 키(Space·Enter·Esc 포함)는 Vim get_literal 의 vungetc 처럼 이어서 정상 처리
      return { handled: false, state: afterHex };
    }

    if (key === 'u') {
      return { handled: true, state: { ...state, literalNextPending: { kind: 'hex4', digits: '' } } };
    }
    if (key === 'U') {
      return { handled: true, state: { ...state, literalNextPending: { kind: 'hex8', digits: '' } } };
    }
    if (key === 'x' || key === 'X') {
      return { handled: true, state: { ...state, literalNextPending: { kind: 'hex2', digits: '' } } };
    }
    if (key === 'o' || key === 'O') {
      return { handled: true, state: { ...state, literalNextPending: { kind: 'oct', digits: '' } } };
    }
    if (/^[0-9]$/.test(key)) {
      return { handled: true, state: { ...state, literalNextPending: { kind: 'dec', digits: key } } };
    }
    // Vim i_CTRL-V: Esc·Enter·Ctrl-x 는 실제 제어 글자(화면에 `^[`·`^M`·`^W`)를 넣습니다.
    const controlKey = key === 'Escape' || key === 'Enter' || /^Ctrl-[a-z[\]\\^_]$/.test(key);
    if (key.length === 1 || key === 'Tab' || controlKey) {
      const ch = key === 'Tab' ? '\t' : controlKey ? macroKeyToRegisterText(key) : key;
      return { handled: true, state: insertLiteralChar(state, ch, ['Ctrl-v', key], isReplayingDot) };
    }
    return { handled: false, state: { ...state, literalNextPending: undefined } };
  }

  if (key === 'Ctrl-v' || key === 'Ctrl+v' || key === 'ctrl-v' || key === '<C-v>') {
    return {
      handled: true,
      state: {
        ...state,
        literalNextPending: true,
      },
    };
  }

  return { handled: false, state };
}

/**
 * Ctrl+k 다이그래프 입력 (Ctrl-k {c1}{c2} -> 특수/유니코드 문자 삽입, :help i_CTRL-K)
 */
export function handleInsertDigraph(
  state: VimEditorState,
  key: string,
  isReplayingDot: boolean
): { handled: boolean; state: VimEditorState } {
  if (state.digraphPending !== undefined && state.digraphPending !== null) {
    if (key === 'Escape' || key === 'Ctrl-c' || key === 'Ctrl+c') {
      return { handled: true, state: { ...state, digraphPending: undefined } };
    }
    if (state.digraphPending === '') {
      if (key.length === 1) {
        return { handled: true, state: { ...state, digraphPending: key } };
      }
      if (key === 'Backspace') {
        return { handled: true, state: { ...state, digraphPending: undefined } };
      }
      return { handled: false, state: { ...state, digraphPending: undefined } };
    } else {
      const c1 = state.digraphPending;
      if (key.length === 1) {
        const { char: ch } = lookupDigraph(c1, key, state.userDigraphs);
        const inserted = insertTextAtCursor({ ...state, digraphPending: undefined }, ch);
        const nextChangeKeys =
          !isReplayingDot && state.currentChangeKeys
            ? [...state.currentChangeKeys, 'Ctrl-k', c1, key]
            : state.currentChangeKeys;
        return {
          handled: true,
          state: {
            ...inserted,
            currentChangeKeys: nextChangeKeys,
          },
        };
      }
      if (key === 'Backspace') {
        return { handled: true, state: { ...state, digraphPending: undefined } };
      }
      return { handled: false, state: { ...state, digraphPending: undefined } };
    }
  }

  if (key === 'Ctrl-k' || key === 'Ctrl+k' || key === 'ctrl-k' || key === '<C-k>') {
    return {
      handled: true,
      state: {
        ...state,
        digraphPending: '',
        completionSession: state.completionSession ? null : state.completionSession,
      },
    };
  }

  return { handled: false, state };
}

function formatIndentAdjustedRegisterText(text: string, currentLine: string, col: number): string {
  const curIndent = currentLine.match(/^[ \t]*/)?.[0] ?? '';
  const beforeCursor = currentLine.slice(0, col);
  const rawLines = text.split('\n');
  if (rawLines.length === 1) {
    return beforeCursor.trim() === '' ? rawLines[0].replace(/^[ \t]+/, '') : rawLines[0];
  }
  const nonEmptyIndents = rawLines
    .filter((l) => l.trim().length > 0)
    .map((l) => l.match(/^[ \t]*/)?.[0].length ?? 0);
  const minIndent = nonEmptyIndents.length > 0 ? Math.min(...nonEmptyIndents) : 0;
  return rawLines
    .map((line, idx) => {
      if (idx === 0) {
        const leadLen = line.match(/^[ \t]*/)?.[0].length ?? 0;
        return line.slice(Math.min(minIndent, leadLen));
      }
      if (line.trim().length === 0) return '';
      const leadLen = line.match(/^[ \t]*/)?.[0].length ?? 0;
      return curIndent + line.slice(Math.min(minIndent, leadLen));
    })
    .join('\n');
}

/**
 * 'autoindent' 일 때 여러 줄 레지스터를 Ctrl-r 로 넣으면 Vim 은 친 것처럼 줄바꿈마다 open_line 을 부릅니다:
 * 새 줄은 커서 앞 부분의 들여쓰기를 받고(같은 폭으로 다시 만듦), 커서 뒤에 있던 글자는 앞 공백을 지우고 마지막 줄 끝에 붙으며,
 * 자동 들여쓰기만 있는 줄(did_ai)에서 줄을 바꾸면 그 줄 끝 공백을 지웁니다(truncate_spaces).
 */
function insertRegisterWithAutoindent(state: VimEditorState, text: string): VimEditorState {
  const opts = getOptions(state);
  const { line, col } = state.cursor;
  const currentLine = state.lines[line] ?? '';
  const after = currentLine.slice(col).replace(/^[ \t]+/, '');
  const segs = text.split('\n');
  let cur = currentLine.slice(0, col) + segs[0];
  let didAi = Boolean(state.autoIndentPending) && segs[0] === '';
  const out: string[] = [];
  for (let i = 1; i < segs.length; i++) {
    const indent = rebuildIndent(cur.match(/^[ \t]*/)?.[0] ?? '', opts);
    out.push(didAi ? cur.replace(/[ \t]+$/, '') : cur);
    cur = indent + segs[i];
    didAi = segs[i] === '';
  }
  const lines = [...state.lines.slice(0, line), ...out, cur + after, ...state.lines.slice(line + 1)];
  return {
    ...state,
    lines,
    cursor: { line: line + segs.length - 1, col: cur.length },
    currentInsertText: (state.currentInsertText ?? '') + text,
  };
}

/**
 * Ctrl+r / Ctrl+r Ctrl+o / Ctrl+r Ctrl+r / Ctrl+r Ctrl+p 레지스터 삽입 및 대기 상태
 */
export function handleInsertRegister(
  state: VimEditorState,
  key: string,
  isReplayingDot: boolean
): VimEditorState | null {
  if (state.insertRegisterPending) {
    if (key === 'Escape' || key === 'Ctrl-c' || key === 'Ctrl+c') {
      return { ...state, insertRegisterPending: undefined, insertRegisterMode: undefined };
    }

    const regMode = state.insertRegisterMode ?? 'normal';

    // Ctrl-r Ctrl-o / Ctrl-r Ctrl-r: 리터럴(자동 들여쓰기·약어 미적용) 삽입 모드
    if (
      regMode === 'normal' &&
      (key === 'Ctrl-o' ||
        key === 'Ctrl+o' ||
        key === 'ctrl-o' ||
        key === '<C-o>' ||
        key === 'Ctrl-r' ||
        key === 'Ctrl+r' ||
        key === 'ctrl-r' ||
        key === '<C-r>')
    ) {
      return {
        ...state,
        insertRegisterPending: true,
        insertRegisterMode: 'literal',
      };
    }

    // Ctrl-r Ctrl-p: 현재 줄 들여쓰기에 맞춰 리터럴 삽입 모드
    if (
      regMode === 'normal' &&
      (key === 'Ctrl-p' || key === 'Ctrl+p' || key === 'ctrl-p' || key === '<C-p>')
    ) {
      return {
        ...state,
        insertRegisterPending: true,
        insertRegisterMode: 'indent',
      };
    }

    // Ctrl+r = (표현식 레지스터 입력 프롬프트)
    if (key === '=') {
      return {
        ...state,
        mode: 'COMMAND',
        commandType: '=',
        commandBuffer: '',
        insertRegisterPending: undefined,
        insertRegisterMode: undefined,
        expressionReturnContext: {
          mode: 'INSERT',
          cursor: state.cursor,
        },
      };
    }

    // 레지스터 키 입력 (", 0~9, a~z, %, /, _, =)
    const regKey = key.length === 1 ? key : undefined;
    if (regKey) {
      const regClip = getRegisterContent(state, regKey);
      // Vim: 줄 단위 레지스터는 내용 뒤에 줄바꿈까지 넣어 커서가 다음 줄 시작에 옵니다 (i_CTRL-R).
      const rawText = (regClip?.content ?? '') + (regClip?.type === 'line' ? '\n' : '');
      const currentLine = state.lines[state.cursor.line] ?? '';
      let textToInsert = rawText;

      if (rawText.length > 0) {
        if (regMode === 'indent') {
          textToInsert = formatIndentAdjustedRegisterText(rawText, currentLine, state.cursor.col);
        }
      }
      // i_CTRL-R 는 글자를 친 것처럼 넣으므로 'expandtab' 이면 Tab 이 공백이 되고 `".` 에는 Tab 으로 남습니다 (Vim ins_tab)
      const expanded = regMode !== 'indent' && rawText.length > 0 ? expandTypedTabsWithSpans(state, textToInsert, currentLine.slice(0, state.cursor.col)) : null;
      if (expanded) textToInsert = expanded.text;

      let nextState: VimEditorState = {
        ...state,
        insertRegisterPending: undefined,
        insertRegisterMode: undefined,
      };

      if (textToInsert.length > 0) {
        const autoindentLines = regMode === 'normal' && getOptions(state).autoindent && textToInsert.includes('\n') && !state.blockInsertSession;
        const base = (nextState.currentInsertText ?? '').length;
        nextState = autoindentLines ? insertRegisterWithAutoindent(nextState, textToInsert) : insertTextAtCursor(nextState, textToInsert);
        if (expanded && !autoindentLines) nextState = { ...nextState, currentInsertTabs: appendTabSpans(nextState, base, expanded.spans) };
        if (!isReplayingDot && state.currentChangeKeys) {
          const modeKey =
            regMode === 'literal' ? ['Ctrl-o'] : regMode === 'indent' ? ['Ctrl-p'] : [];
          // Vim insert_reg → stuffescaped: 보통 Ctrl-r 은 글자를 친 것처럼 넣으므로 `.` 는 레지스터가 아니라 넣은 글자를 반복합니다
          // (cc<C-r>" 뒤 . 는 그때의 무명 레지스터가 아닌 처음 넣은 내용).
          const typed = regMode === 'normal' ? [...rawText].map((ch) => (ch === '\n' ? 'Enter' : ch === '\t' ? 'Tab' : ch)) : ['Ctrl-r', ...modeKey, regKey];
          nextState.currentChangeKeys = [...state.currentChangeKeys, ...typed];
        }
      }

      return nextState;
    }

    return { ...state, insertRegisterPending: undefined, insertRegisterMode: undefined };
  }

  // Ctrl+r: 레지스터 즉시 삽입 대기 상태 진입
  if (key === 'Ctrl-r' || key === 'Ctrl+r' || key === 'ctrl-r' || key === '<C-r>') {
    return {
      ...state,
      insertRegisterPending: true,
      insertRegisterMode: 'normal',
    };
  }

  return null;
}

function exitInsertToNormal(state: VimEditorState, isReplayingDot: boolean): VimEditorState {
  let targetState = state;
  // Vim ins_esc: 'autoindent' 가 만든 들여쓰기만 있는 줄이면 들여쓰기를 지웁니다 (o<Esc> 는 빈 줄을 남김).
  if (state.autoIndentPending) {
    const cur = state.lines[state.cursor.line] ?? '';
    if (cur.length > 0 && /^[ \t]*$/.test(cur)) {
      const lines = [...state.lines];
      lines[state.cursor.line] = '';
      targetState = { ...state, lines, cursor: { line: state.cursor.line, col: 0 } };
    }
  }
  const repeatCount = state.insertRepeatCount ?? 1;
  const repeatNewline = Boolean(state.insertRepeatNewline);
  const rawInserted = state.currentInsertText ?? '';

  if (repeatCount > 1) {
    const extraCount = repeatCount - 1;
    if (repeatNewline) {
      const curRow = targetState.cursor.line;
      const lineToDuplicate = targetState.lines[curRow] ?? '';
      const duplicated = Array.from({ length: extraCount }, () => lineToDuplicate);
      const nextLines = [
        ...targetState.lines.slice(0, curRow + 1),
        ...duplicated,
        ...targetState.lines.slice(curRow + 1),
      ];
      targetState = {
        ...targetState,
        lines: nextLines,
        cursor: { line: curRow + extraCount, col: targetState.cursor.col },
      };
    } else if (rawInserted.length > 0) {
      const typed = typedInsertText(rawInserted, state.currentInsertTabs);
      if (typed.tabs.length === 0) {
        targetState = insertTextAtCursor(targetState, rawInserted.repeat(extraCount));
      } else {
        // Vim 은 친 키를 다시 넣으므로 Tab 은 반복할 때마다 그 자리의 'expandtab' 폭이 됩니다
        for (let i = 0; i < extraCount; i++) {
          const before = (targetState.lines[targetState.cursor.line] ?? '').slice(0, targetState.cursor.col);
          targetState = insertTextAtCursor(targetState, expandTypedTabsWithSpans(targetState, typed.text, before, typed.tabs).text);
        }
      }
    }
  }

  const { line, col } = targetState.cursor;
  const nextCol = Math.max(0, col - 1);
  let nextLastChange = targetState.lastChangeKeys;
  if (!isReplayingDot && targetState.currentChangeKeys) {
    nextLastChange = [...targetState.currentChangeKeys, 'Escape'];
  }
  const lastPos = { line, col, row: line };

  return {
    ...targetState,
    mode: 'NORMAL',
    cursor: clampCursor(targetState.lines, { line, col: nextCol }, 'NORMAL'),
    pendingKeys: undefined,
    digraphPending: undefined,
    insertCtrlGPending: undefined,
    insertStartCol: undefined,
    insertRepeatCount: undefined,
    insertRepeatNewline: undefined,
    autoIndentPending: undefined,
    lastChangeKeys: nextLastChange,
    currentChangeKeys: undefined,
    ...lastInsertFields(state),
    currentInsertText: undefined,
    currentInsertTabs: undefined,
    lastInsertPos: lastPos,
    marks: { ...(targetState.marks ?? {}), '^': { row: line, col } },
  };
}

/**
 * ESC: NORMAL 모드로 복귀 (비주얼 블록 삽입 세션 일괄 반영 포함)
 */
export function handleInsertEscape(state: VimEditorState, isReplayingDot: boolean): VimEditorState {
  const { col } = state.cursor;
  if (state.blockInsertSession) {
    const {
      typedChars,
      lines: targetLines,
      col: insertCol,
      insertMode,
      endOfLine,
      minCol = 0,
      count = 1,
      skippedLines,
    } = state.blockInsertSession;
    const unitText = typedChars.join('');
    const repeatCount = Math.max(1, count);
    const insertedText = repeatCount > 1 ? unitText.repeat(repeatCount) : unitText;
    const skippedSet = skippedLines ? new Set(skippedLines) : null;
    const nextLines = [...state.lines];

    const firstLineIdx = targetLines[0];
    if (repeatCount > 1 && unitText.length > 0 && !skippedSet?.has(firstLineIdx)) {
      const firstLineText = nextLines[firstLineIdx] ?? '';
      const extraFirst = unitText.repeat(repeatCount - 1);
      nextLines[firstLineIdx] =
        firstLineText.slice(0, col) + extraFirst + firstLineText.slice(col);
    }

    const { linePlans, startCol } = state.blockInsertSession;
    for (let i = 1; i < targetLines.length; i++) {
      const lineIdx = targetLines[i];
      if (skippedSet?.has(lineIdx)) continue;
      let lineText = nextLines[lineIdx] ?? '';
      if (linePlans) {
        const plan = linePlans[i];
        if (plan && insertedText.length > 0) {
          nextLines[lineIdx] = lineText.slice(0, plan.offset) + ' '.repeat(plan.pre) + insertedText + ' '.repeat(plan.post) + lineText.slice(plan.offset + plan.skip);
        }
      } else if (endOfLine) {
        nextLines[lineIdx] = lineText + insertedText;
      } else if (insertMode === 'A') {
        if (insertedText.length > 0) {
          if (lineText.length < insertCol) {
            lineText = lineText.padEnd(insertCol, ' ');
          }
          nextLines[lineIdx] = lineText.slice(0, insertCol) + insertedText + lineText.slice(insertCol);
        }
      } else if (insertMode === 'I') {
        if (insertCol === 0 || lineText.length >= insertCol) {
          nextLines[lineIdx] = lineText.slice(0, insertCol) + insertedText + lineText.slice(insertCol);
        } else if (insertedText.length > 0 && !skippedSet?.has(lineIdx)) {
          lineText = lineText.padEnd(insertCol, ' ');
          nextLines[lineIdx] = lineText.slice(0, insertCol) + insertedText + lineText.slice(insertCol);
        }
      } else {
        const cCol = Math.min(minCol, lineText.length);
        nextLines[lineIdx] = lineText.slice(0, cCol) + insertedText + lineText.slice(cCol);
      }
    }

    const finalFirstCol = col + (repeatCount > 1 ? unitText.length * (repeatCount - 1) : 0);
    // Vim op_insert: 블록 I / A 로 글자를 넣었으면 커서는 블록 왼쪽 위(oap->start.col)로 돌아갑니다.
    const nextCol =
      insertMode === 'A' && unitText.length > 0 ? (startCol ?? minCol) : insertMode === 'I' && unitText.length > 0 ? (startCol ?? insertCol) : Math.max(0, finalFirstCol - 1);
    const lastPos = { line: firstLineIdx, col: insertCol, row: firstLineIdx };
    const nextLastChange =
      !isReplayingDot && state.currentChangeKeys
        ? [...state.currentChangeKeys, 'Escape']
        : state.lastChangeKeys;

    return {
      ...state,
      lines: nextLines,
      mode: 'NORMAL',
      cursor: clampCursor(nextLines, { line: firstLineIdx, col: nextCol }, 'NORMAL'),
      blockInsertSession: null,
      pendingKeys: undefined,
      digraphPending: undefined,
      lastChangeKeys: nextLastChange,
      currentChangeKeys: undefined,
      ...lastInsertFields(state, insertedText, false),
      currentInsertText: undefined,
      currentInsertTabs: undefined,
      lastInsertPos: lastPos,
      // Vim block_insert(): 나머지 줄에 넣은 뒤 changed_lines(start + 1, 0) 로 변경 목록에 남깁니다
      // (블록 c 는 여러 줄일 때만, op_change)
      ...(insertMode !== 'c' || targetLines.length > 1
        ? { changeListHint: { kind: 'at' as const, line: firstLineIdx + 1, col: 0, force: unitText.length > 0 } }
        : {}),
      marks: { ...(state.marks ?? {}), '^': { row: firstLineIdx, col: insertCol } },
    };
  }

  return exitInsertToNormal(state, isReplayingDot);
}

/**
 * Ctrl+a / Ctrl+@: 직전 INSERT 세션에서 삽입한 텍스트 재삽입 (:help i_CTRL-A / i_CTRL-@)
 */
export function handleInsertLastInserted(
  state: VimEditorState,
  key: string,
  isReplayingDot: boolean
): VimEditorState | null {
  if (
    key !== 'Ctrl-a' &&
    key !== 'Ctrl+a' &&
    key !== 'ctrl-a' &&
    key !== '<C-a>' &&
    key !== 'Ctrl-@' &&
    key !== 'Ctrl+@' &&
    key !== 'ctrl-@' &&
    key !== '<C-@>'
  ) {
    return null;
  }

  const text = state.lastInsertedText ?? '';
  const isExitInsert = key.endsWith('@');
  let nextState = state;
  if (text.length > 0) {
    // Vim stuff_inserted: 마지막 입력을 친 키처럼 다시 넣으므로 Tab 은 새 자리에서 다시 'expandtab' 공백이 됩니다
    const line = state.lines[state.cursor.line] ?? '';
    const expanded = expandTypedTabsWithSpans(state, text, line.slice(0, state.cursor.col), state.lastInsertedTabs ?? []);
    const base = (state.currentInsertText ?? '').length;
    nextState = insertTextAtCursor(state, expanded.text);
    if (expanded.spans.length > 0) nextState = { ...nextState, currentInsertTabs: appendTabSpans(nextState, base, expanded.spans) };
    if (!isReplayingDot && state.currentChangeKeys) {
      // 친 Tab 은 Tab 키로, Ctrl-v 로 넣었던 Tab 은 `.` 에서도 Ctrl-v Tab 으로 다시 넣습니다
      const typedTabs = state.lastInsertedTabs ?? [];
      const insertedKeys: string[] = [];
      for (let i = 0; i < text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) {
        const ch = String.fromCodePoint(text.codePointAt(i) ?? 0);
        if (ch === '\n') insertedKeys.push('Enter');
        else if (ch === '\t') insertedKeys.push(...(typedTabs.includes(i) ? ['Tab'] : ['Ctrl-v', 'Tab']));
        else insertedKeys.push(ch);
      }
      nextState = {
        ...nextState,
        currentChangeKeys: [...state.currentChangeKeys, ...insertedKeys],
      };
    }
  }
  if (isExitInsert) {
    return exitInsertToNormal(nextState, isReplayingDot);
  }
  return nextState;
}
