import { CursorPosition, VimEditorState } from './types';
import { clampCursor, settleCursorPastEnd } from './cursor';
import { pushUndoSnapshot } from './operators';
import { beginlineSolCol, pushUndoSnapshotAt, setLastUndoCursor } from './undoHistory';
import { compileVimRegex } from './vimRegex';
import { msg } from './messages';
import { getRegisterContent, isControlChar, registerTextToKeys, syncRegisters } from './registers';
import { recordChangeList } from './changelist';
import { recordJump } from './marks';
import { cursorVirtualColumn } from './virtualColumn';
import type { KeyRunner } from './exSubstitute';
import type { ExCommandRunner } from './exWorkspaceCommands';

// 줄 정렬·결합·들여쓰기·출력 명령(:center :j :> :p)은 exLineFormatOps.ts 로 나눴고, 기존 import 경로를 위해 다시 export 합니다.
export { executeAlignRange, executeJoinRange, executeShiftRange, executePrintRange } from './exLineFormatOps';

/**
 * :g 및 :v 글로벌 명령을 실행합니다.
 */
export function executeGlobalCommand(
  state: VimEditorState,
  gMatch: RegExpMatchArray,
  _commandStr: string,
  keyRunner?: KeyRunner,
  runEx?: ExCommandRunner
): VimEditorState {
  const gType = gMatch[1];
  const bang = gMatch[2];
  const pattern = gMatch[3];
  let action = gMatch[4].trim();
  if (action.endsWith('/')) {
    action = action.slice(0, -1).trim();
  }

  const isInverse = gType.startsWith('v') || bang === '!';

  let regex: RegExp;
  try {
    regex = compileVimRegex(pattern, { ignorecase: state.options?.ignorecase, smartcase: state.options?.smartcase });
  } catch {
    return {
      ...state,
      mode: 'NORMAL',
      visualAnchor: undefined,
      commandBuffer: undefined,
      commandType: undefined,
      commandMessage: msg('E486: 잘못된 정규식 패턴입니다: {pattern}', { pattern }),
    };
  }

  // Vim ex_global: 패턴은 마지막 검색·치환 패턴이 됩니다 (`n`, `:s//X/` 가 이어서 씀).
  state = {
    ...state,
    lastSearchQuery: pattern,
    hlsearchSuppressed: undefined,
    ...(state.lastSubstitute ? { lastSubstitute: { ...state.lastSubstitute, pattern } } : {}),
  };

  const matchedIndices: number[] = [];
  state.lines.forEach((lineText, idx) => {
    const matched = regex.test(lineText);
    if (isInverse ? !matched : matched) {
      matchedIndices.push(idx);
    }
  });

  if (matchedIndices.length === 0) {
    return {
      ...state,
      mode: 'NORMAL',
      visualAnchor: undefined,
      commandBuffer: undefined,
      commandType: undefined,
      commandMessage: msg('E486: 패턴을 찾을 수 없습니다: {pattern}', { pattern }),
      bell: true,
    };
  }

  // global_exe: setpcmark 는 처음 한 번만 하고, 줄마다 실행하는 명령 안에서는 막습니다 (global_busy)
  state = recordJump(state);
  const outerMod = state.exCmdMod;
  const busy = (s: VimEditorState): VimEditorState => ({ ...s, exCmdMod: { ...outerMod, globalBusy: true } });
  const done = (s: VimEditorState): VimEditorState => ({ ...s, exCmdMod: outerMod });

  // 1. :g/pattern/d (매칭 줄 일괄 삭제)
  if (action === 'd' || action === 'delete' || action === '') {
    // Vim global_exe → ex_operators: 첫 일치 줄의 curswant 열(beginline(BL_SOL))에서 실행 취소 기록이 시작됩니다.
    const firstMatch = matchedIndices[0];
    const stateWithUndo = pushUndoSnapshotAt(state, {
      line: firstMatch,
      col: beginlineSolCol(state, state.lines[firstMatch] ?? ''),
    });
    const deleteSet = new Set(matchedIndices);
    const yanked = state.lines.filter((_, idx) => deleteSet.has(idx));
    const newLines = state.lines.filter((_, idx) => !deleteSet.has(idx));
    const finalLines = newLines.length === 0 ? [''] : newLines;
    // Vim: 마지막 :d 뒤 커서 줄(마지막 일치 줄이 앞선 삭제만큼 올라온 자리)의 첫 비공백
    const lastMatch = matchedIndices[matchedIndices.length - 1];
    const gLine = Math.min(lastMatch - (matchedIndices.length - 1), finalLines.length - 1);
    const nextCursor = clampCursor(
      finalLines,
      { line: gLine, col: Math.max(0, (finalLines[gLine] ?? '').search(/\S/)) },
      'NORMAL'
    );

    // Vim 은 줄마다 :d 를 실행하므로 무명 레지스터에는 마지막으로 지운 줄만 남습니다.
    const deletedState: VimEditorState = {
      ...stateWithUndo,
      lines: finalLines, changeListHint: { kind: 'deletedLines', lines: matchedIndices },
      cursor: nextCursor,
      mode: 'NORMAL',
      visualAnchor: undefined,
      clipboard: {
        type: 'line',
        content: yanked[yanked.length - 1] ?? '',
      },
      commandBuffer: undefined,
      commandType: undefined,
      commandMessage: msg('{matchedIndicesCount}개 줄이 일괄 삭제되었습니다.', { matchedIndicesCount: matchedIndices.length }),
    };
    return syncRegisters(state, deletedState, false);
  }

  // 2. :g/pattern/norm {cmd} (매칭 줄마다 Normal 명령어 일괄 실행)
  const normMatch = action.match(/^(normal|norm)(!?)\s*(.*)$/);
  if (normMatch) {
    const bang = normMatch[2] === '!';
    const normKeys = normMatch[3];
    let curState = busy(pushUndoSnapshot(state));

    // Vim 처럼 위에서부터 실행하고, 지워지거나 바뀐 줄의 표시는 버립니다 (`:g/x/norm dd` 의 레지스터는 마지막으로 지운 줄).
    let pending = [...matchedIndices];
    let firstUndoCursor: FirstUndoCursor | undefined;
    while (pending.length > 0) {
      const idx = pending.shift() as number;
      const before = curState.lines;
      ({ state: curState, firstUndoCursor } = runNormalKeysOnLine(curState, idx, normKeys, keyRunner, bang, firstUndoCursor));
      pending = remapMarkedLines(before, curState.lines, pending);
    }
    if (firstUndoCursor) curState = setLastUndoCursor(curState, state, firstUndoCursor, undefined, firstUndoCursor.changeListUndoLine);
    // 안쪽 키가 아무것도 바꾸지 않았으면(u_save 없음) Vim 처럼 실행 취소 항목을 남기지 않습니다.
    else curState = withUndoFieldsOf(curState, state);

    return settleCursorPastEnd({
      ...done(curState),
      keepCurswantAt: { ...curState.cursor, own: true },
      mode: 'NORMAL',
      visualAnchor: undefined,
      commandBuffer: undefined,
      commandType: undefined,
      commandMessage: msg('{matchedIndicesCount}개 줄에 normal 명령을 실행했습니다.', { matchedIndicesCount: matchedIndices.length }),
    });
  }

  // 3. 그 밖의 Ex 명령 (:g/pat/s//X/, :g/^/m0, :g/pat/t$, :g/pat/j …)
  if (runEx) return done(executeGlobalExCommand(busy(state), matchedIndices, action, runEx));

  return {
    ...state,
    mode: 'NORMAL',
    visualAnchor: undefined,
    commandBuffer: undefined,
    commandType: undefined,
    commandMessage: msg('지원하지 않는 글로벌 작업입니다: {action}', { action }),
  };
}

/** 실행 취소 기록 관련 값을 `from` 의 것으로 되돌립니다 (안쪽 명령이 만든 기록을 버림). */
function withUndoFieldsOf(state: VimEditorState, from: VimEditorState): VimEditorState {
  return {
    ...state,
    undoStack: from.undoStack,
    redoStack: from.redoStack,
    undoTreeNodes: from.undoTreeNodes,
    currentUndoSeq: from.currentUndoSeq,
    maxUndoSeq: from.maxUndoSeq,
    undoTimeHistory: from.undoTimeHistory,
    undoTimeIndex: from.undoTimeIndex,
    undoJoinMerged: from.undoJoinMerged,
    changeListNewChange: from.changeListNewChange,
  };
}

/**
 * 명령 하나를 실행한 뒤 아직 처리하지 않은 표시 줄 번호를 새 버퍼 기준으로 옮깁니다. Vim 은 줄마다 표시(ml_setmarked)를
 * 하므로 지워지거나 바뀐 줄의 표시는 사라집니다. 바뀐 구간은 뒤쪽 공통 부분을 먼저 맞춰 찾습니다(남은 표시는 모두 뒤쪽).
 */
function remapMarkedLines(before: string[], after: string[], pending: number[]): number[] {
  if (before === after) return pending;
  let suffix = 0;
  while (suffix < before.length && suffix < after.length && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  let prefix = 0;
  const maxPrefix = Math.min(before.length, after.length) - suffix;
  while (prefix < maxPrefix && before[prefix] === after[prefix]) prefix++;
  const delta = after.length - before.length;
  const out: number[] = [];
  for (const idx of pending) {
    if (idx < prefix) out.push(idx);
    else if (idx >= before.length - suffix) out.push(idx + delta);
  }
  return out;
}

/**
 * Vim global_exe: 표시한 줄마다 커서를 그 줄 0열에 두고 Ex 명령을 실행합니다. 전체가 실행 취소 한 단위이고,
 * 오류가 나면 멈춥니다 (`:s` 의 '패턴 없음'은 :g 안에서 오류가 아님).
 */
function executeGlobalExCommand(
  state: VimEditorState,
  matchedIndices: number[],
  action: string,
  runEx: ExCommandRunner
): VimEditorState {
  let cur: VimEditorState = { ...state, mode: 'NORMAL', visualAnchor: undefined, commandBuffer: undefined, commandType: undefined, changeListNewChange: true, changeListUndoJoin: true };
  let pending = [...matchedIndices];
  let firstUndoCursor: CursorPosition | undefined;
  let lastMessage: string | undefined;
  while (pending.length > 0) {
    const idx = pending.shift() as number;
    if (idx < 0 || idx >= cur.lines.length) continue;
    const before = cur;
    const next = runEx({ ...cur, cursor: { line: idx, col: 0 }, bell: false }, action);
    const baseTop = before.undoStack?.[before.undoStack.length - 1];
    const top = next.undoStack?.[next.undoStack.length - 1];
    if (!firstUndoCursor && top && top !== baseTop) firstUndoCursor = top.cursor;
    pending = remapMarkedLines(before.lines, next.lines, pending);
    cur = recordChangeList(before, withUndoFieldsOf(next, before));
    if (next.commandMessage) lastMessage = next.commandMessage;
    if (next.bell && !/^E486:/.test(next.commandMessage ?? '')) break;
  }
  const finished: VimEditorState = {
    ...cur,
    mode: 'NORMAL',
    bell: false,
    commandBuffer: undefined,
    commandType: undefined,
    commandMessage: lastMessage, changeListUndoJoin: state.changeListUndoJoin,
  };
  // Vim global_exe 는 끝에 check_cursor() 하므로 `:g/pat/>` 가 줄 끝 다음 칸에 둔 커서도 마지막 글자로 돌아옵니다.
  if (areSameLines(cur.lines, state.lines)) return settleCursorPastEnd({ ...finished, changeListNewChange: state.changeListNewChange });
  const withUndo = pushUndoSnapshot({ ...withUndoFieldsOf(cur, state), lines: state.lines, cursor: firstUndoCursor ?? state.cursor });
  return settleCursorPastEnd({ ...withUndo, ...finished, ...undoFieldsOnly(withUndo) });
}

function undoFieldsOnly(s: VimEditorState): Partial<VimEditorState> {
  const { undoStack, redoStack, undoTreeNodes, currentUndoSeq, maxUndoSeq, undoTimeHistory, undoTimeIndex, undoJoinMerged, pendingUndoJoin, lastActionWasUndo } = s;
  return { undoStack, redoStack, undoTreeNodes, currentUndoSeq, maxUndoSeq, undoTimeHistory, undoTimeIndex, undoJoinMerged, pendingUndoJoin, lastActionWasUndo };
}

function areSameLines(a: string[], b: string[]): boolean {
  return a === b || (a.length === b.length && a.every((l, i) => l === b[i]));
}

/** `:d x 3`, `:y 3` 의 [x] [count] 인자를 파싱합니다. 형식이 맞지 않으면 null */
export function parseRegisterCountArgs(rest: string): { register?: string; count?: number } | null {
  const m = rest.trim().match(/^([A-Za-z"_+*])?\s*(\d+)?$/);
  if (!m) return null;
  return { register: m[1], count: m[2] ? parseInt(m[2], 10) : undefined };
}

/** `:d [x] {count}` 는 범위의 마지막 줄부터 count 줄을 대상으로 합니다. */
export function applyRangeCount(
  range: { startLine: number; endLine: number },
  count: number | undefined,
  lineTotal: number
): { startLine: number; endLine: number } {
  if (count === undefined) return range;
  const startLine = Math.min(range.endLine, lineTotal - 1);
  return { startLine, endLine: Math.min(lineTotal - 1, startLine + Math.max(1, count) - 1) };
}

/**
 * :[range]d [x] [count] 줄 삭제를 실행합니다. (레지스터 x 에 저장, `_` 는 블랙홀, 대문자는 누적)
 */
export function executeRangeDelete(
  origState: VimEditorState,
  range: { startLine: number; endLine: number },
  _commandStr: string,
  register?: string
): VimEditorState {
  // ex_operators: :d 는 지우기 전에 setpcmark (지운 줄에 있던 '' 는 mark_adjust 가 그 전 '' 로 되돌림)
  const state = recordJump(origState);
  // Vim ex_operators: 첫 줄의 curswant 열(beginline(BL_SOL))로 커서를 옮긴 뒤 지우므로 실행 취소는 그 자리로 돌아갑니다.
  const stateWithUndo = pushUndoSnapshotAt(state, {
    line: range.startLine,
    col: beginlineSolCol(state, state.lines[range.startLine] ?? ''),
  });
  const yanked = state.lines.slice(range.startLine, range.endLine + 1);
  const remaining = [
    ...state.lines.slice(0, range.startLine),
    ...state.lines.slice(range.endLine + 1),
  ];
  const newLines = remaining.length === 0 ? [''] : remaining;
  // op_delete 줄 단위: beginline(BL_WHITE | BL_FIX) — 첫 비공백, curswant 도 그 열
  const delLine = Math.min(range.startLine, newLines.length - 1);
  const nextCursor = clampCursor(
    newLines,
    { line: delLine, col: Math.max(0, (newLines[delLine] ?? '').search(/\S/)) },
    'NORMAL'
  );

  const res: VimEditorState = {
    ...stateWithUndo,
    lines: newLines,
    cursor: nextCursor,
    mode: 'NORMAL',
    visualAnchor: undefined,
    clipboard: {
      type: 'line',
      content: yanked.join('\n'),
    },
    commandBuffer: undefined,
    commandType: undefined,
    commandMessage: msg('{v}개 줄이 삭제되었습니다.', { v: range.endLine - range.startLine + 1 }),
  };
  return syncRegisters({ ...state, activeRegister: register ?? undefined }, res, false);
}

/**
 * :[range]y [x] [count] 줄 복사를 실행합니다.
 */
export function executeRangeYank(
  state: VimEditorState,
  range: { startLine: number; endLine: number },
  register?: string
): VimEditorState {
  const yanked = state.lines.slice(range.startLine, range.endLine + 1);
  // Vim ex_operators: `:y` 는 커서를 옮기지 않으므로 curswant 도 그대로입니다.
  const res: VimEditorState = {
    ...state,
    keepCurswantAt: { line: state.cursor.line, col: state.cursor.col },
    mode: 'NORMAL',
    visualAnchor: undefined,
    clipboard: {
      type: 'line',
      content: yanked.join('\n'),
    },
    commandBuffer: undefined,
    commandType: undefined,
    commandMessage: msg('{v}개 줄이 복사되었습니다.', { v: range.endLine - range.startLine + 1 }),
  };
  return syncRegisters({ ...state, activeRegister: register ?? undefined }, res, true);
}

/** ex_put 이 레지스터를 보기 전에 옮기는 커서: 주소의 줄(:0pu 는 첫 줄), 열은 줄 길이에만 맞춤 */
function putUndoCursor(state: VimEditorState, insertAfterLine: number): CursorPosition {
  const line = Math.max(0, Math.min(insertAfterLine, state.lines.length - 1));
  return { line, col: Math.max(0, Math.min(state.cursor.col, (state.lines[line] ?? '').length - 1)) };
}

/**
 * :[line]pu[t][!] [x] — 레지스터 내용을 항상 줄 단위로 줄 아래(`!` 는 위)에 삽입합니다.
 * `insertAfterLine` 이 -1 이면 `:0put` (맨 위). 커서는 마지막으로 넣은 줄의 첫 비공백 문자로 갑니다.
 */
export function executeExPut(
  state: VimEditorState,
  insertAfterLine: number,
  before: boolean,
  register?: string
): VimEditorState {
  const reg = register ?? '"';
  // Vim: 한 번도 쓰지 않은 레지스터는 E353, 빈 문자열로 설정된 레지스터는 빈 줄 하나를 넣습니다.
  const clip = getRegisterContent(state, reg);
  if (!clip || clip.content === undefined || clip.content === null) {
    // Vim ex_put: 레지스터를 보기 전에 커서를 주소의 줄로 옮기고 열은 check_cursor_col 로만 맞춥니다
    // (:0pu → 첫 줄, 열은 그대로; curswant 는 바뀌지 않음).
    const { line, col } = putUndoCursor(state, insertAfterLine);
    // do_put 은 레지스터 검사 전에 u_save 하므로 빈 실행 취소 항목이 남습니다.
    return {
      ...pushUndoSnapshot({ ...state, cursor: { line, col } }), changeListHint: { kind: 'undoOnly', undoLine: line + 1 },
      cursor: { line, col },
      mode: 'NORMAL',
      visualAnchor: undefined,
      commandBuffer: undefined,
      commandType: undefined,
      commandMessage: msg('E353: 레지스터 {reg} 가 비어 있습니다', { reg }),
      bell: true,
      keepCurswantAt: { line, col },
    };
  }
  const rawContent = clip.content;
  const content = Array.isArray(rawContent) ? rawContent.join('\n') : rawContent;
  // 줄 단위 레지스터는 끝 줄바꿈 없이 저장됩니다. 문자 단위 "x\n" 은 Vim 처럼 "x" 와 빈 줄 두 줄입니다.
  const inserted = content.split('\n');
  const idx = insertAfterLine < 0 ? 0 : before ? insertAfterLine : insertAfterLine + 1;
  const newLines = [...state.lines.slice(0, idx), ...inserted, ...state.lines.slice(idx)];
  const lastLine = idx + inserted.length - 1;
  // beginline(BL_WHITE | BL_FIX): 첫 비공백, 공백뿐인 줄이면 마지막 글자.
  const lastText = newLines[lastLine] ?? '';
  const firstNonBlank = lastText.search(/\S/);
  return {
    // ex_put 은 커서를 주소의 줄로 옮긴 뒤(열은 그대로) do_put 이 u_save 하므로 실행 취소는 그 자리로 돌아옵니다 (:/pat/pu 뒤 u)
    ...pushUndoSnapshot({ ...state, cursor: putUndoCursor(state, insertAfterLine) }), changeListHint: { kind: 'at', line: idx, col: 0, undoLine: Math.max(0, insertAfterLine) + 1 },
    lines: newLines,
    cursor: clampCursor(newLines, { line: lastLine, col: firstNonBlank >= 0 ? firstNonBlank : Math.max(0, lastText.length - 1) }, 'NORMAL'),
    mode: 'NORMAL',
    visualAnchor: undefined,
    commandBuffer: undefined,
    commandType: undefined,
    commandMessage: undefined,
  };
}

/**
 * :[range]norm {keys}를 실행합니다.
 */
export function executeRangeNorm(
  state: VimEditorState,
  range: { startLine: number; endLine: number },
  normKeys: string,
  _commandStr: string,
  keyRunner?: KeyRunner,
  bang = false,
  keepCursor = false
): VimEditorState {
  let curState = pushUndoSnapshot(state);
  const count = range.endLine - range.startLine + 1;

  let firstUndoCursor: FirstUndoCursor | undefined;
  for (let l = range.startLine; l <= range.endLine; l++) {
    // Vim ex_normal 은 줄 번호를 지운 줄만큼 당기지 않으므로, 줄이 줄어 범위를 넘으면 마지막 줄에서 실행합니다 (:1,3norm dd 가 세 줄을 지움).
    const lineIdx = Math.min(l, curState.lines.length - 1);
    ({ state: curState, firstUndoCursor } = runNormalKeysOnLine(curState, lineIdx, normKeys, keyRunner, bang, firstUndoCursor, l > range.startLine, keepCursor));
  }
  if (firstUndoCursor) curState = setLastUndoCursor(curState, state, firstUndoCursor, undefined, firstUndoCursor.changeListUndoLine);
  // 안쪽 키가 아무것도 바꾸지 않았으면(u_save 없음) Vim 처럼 실행 취소 항목을 남기지 않습니다.
  else curState = withUndoFieldsOf(curState, state);

  return {
    ...curState,
    mode: 'NORMAL',
    visualAnchor: undefined,
    commandBuffer: undefined,
    commandType: undefined,
    commandMessage: msg('{count}개 줄에 normal 명령을 실행했습니다.', { count }),
    // ex_normal 끝의 update_curswant: 안쪽 마지막 명령이 정한 curswant 를 그대로 둡니다 (실패한 f( 뒤에는 앞 줄의 값)
    keepCurswantAt: { ...curState.cursor, own: true },
  };
}

/** :norm 안쪽 키가 처음 남긴 실행 취소 기록의 커서와 변경 목록용 실행 취소 줄 */
type FirstUndoCursor = CursorPosition & { changeListUndoLine?: number };

/**
 * 특정 줄 번호에 Normal 모드 키 시퀀스를 실행합니다.
 */
export function executeNormalKeysOnLine(
  state: VimEditorState,
  lineIdx: number,
  keysStr: string,
  keyRunner?: KeyRunner,
  bang = false
): VimEditorState {
  return runNormalKeysOnLine(state, lineIdx, keysStr, keyRunner, bang, undefined).state;
}

/**
 * executeNormalKeysOnLine 과 같고, 아직 기록이 없으면(`firstUndoCursor` 가 없으면) 안쪽 키가 처음 남긴
 * 실행 취소 기록의 커서(변경을 시작한 위치)를 함께 돌려줍니다. Vim 은 `:norm` 전체를 한 번의 실행 취소로 묶고,
 * 그 안의 첫 변경이 시작될 때의 커서를 uh_cursor 로 저장합니다.
 */
function runNormalKeysOnLine(
  state: VimEditorState,
  lineIdx: number,
  keysStr: string,
  keyRunner: KeyRunner | undefined,
  bang: boolean,
  firstUndoCursor: FirstUndoCursor | undefined,
  resetCurswant = false,
  keepCursor = false
): { state: VimEditorState; firstUndoCursor: FirstUndoCursor | undefined } {
  if (lineIdx < 0 || lineIdx >= state.lines.length) {
    return { state, firstUndoCursor };
  }

  const prevDisabled = state.keymapsDisabled;
  // 매크로 녹화 중이어도 :norm 안의 키는 녹화에 넣지 않습니다 (녹화에는 :norm 명령 자체가 들어감).
  const prevRecording = state.recordingMacro;
  let curState: VimEditorState = {
    ...state,
    cursor: keepCursor ? state.cursor : { line: lineIdx, col: 0 },
    // [range]:norm 은 둘째 줄부터 커서만 0열로 옮기고, 앞 줄의 마지막 명령이 w_set_curswant 를 켰으면 exec_normal 의
    // update_curswant 가 curswant 를 그 0열(탭이면 탭 끝 화면 열)로 다시 정합니다 (:1,2norm dd 는 0열, :2,3norm j 는 유지).
    ...(resetCurswant && state.setCurswant ? { curswant: cursorVirtualColumn({ ...state, mode: 'NORMAL', visualAnchor: undefined, cursor: { line: lineIdx, col: 0 } }), setCurswant: undefined } : {}),
    mode: 'NORMAL',
    pendingKeys: undefined,
    recordingMacro: null, changeListUndoJoin: true,
    ...(bang ? { keymapsDisabled: true } : {}),
  };

  const tokens = parseKeyTokens(keysStr);
  if (!keyRunner) {
    return { state: { ...curState, keymapsDisabled: prevDisabled, recordingMacro: prevRecording }, firstUndoCursor };
  }

  // Vim 처럼 :norm 안에서 한 변경은 `.` 로 반복할 수 있게 기록합니다 (반복 재생이 아닌 일반 입력으로 실행).
  for (const token of tokens) {
    curState = keyRunner(curState, token, false);
    // 실제 Vim과 동일하게 키가 실패하면 해당 줄의 남은 키를 버립니다.
    if (curState.bell) break;
  }

  // 명령어 수행 후 여전히 INSERT 모드인 경우 자동으로 Escape 호출하여 완료
  if (curState.mode !== 'NORMAL') {
    curState = keyRunner(curState, 'Escape', false);
  }

  // 안쪽 키가 처음 남긴 실행 취소 기록 = 첫 변경을 시작한 커서
  let found = firstUndoCursor;
  if (!found) {
    const base = state.undoStack ?? [];
    const stack = curState.undoStack ?? [];
    // 첫 기록의 '실행 취소 때 마지막으로 기록할 줄'(변경 목록)도 함께 넘깁니다 (Vim 은 가장 먼저 u_save 한 항목을 마지막에 되돌림)
    const first = stack.length > base.length ? stack[base.length] : stack.length > 0 && stack[stack.length - 1] !== base[base.length - 1] ? stack[stack.length - 1] : undefined;
    if (first) found = { ...first.cursor, changeListUndoLine: first.changeListUndoLine };
  }

  // :norm 전체가 한 번의 실행 취소 단위가 되도록, 안쪽 키가 만든 실행 취소 기록은 버리고 시작 시점의 기록을 둡니다.
  return {
    state: {
      ...curState,
      keymapsDisabled: prevDisabled,
      recordingMacro: prevRecording, changeListUndoJoin: state.changeListUndoJoin,
      undoStack: state.undoStack,
      redoStack: state.redoStack,
      undoTreeNodes: state.undoTreeNodes,
      currentUndoSeq: state.currentUndoSeq,
      maxUndoSeq: state.maxUndoSeq,
      undoTimeHistory: state.undoTimeHistory,
      undoTimeIndex: state.undoTimeIndex,
      undoJoinMerged: state.undoJoinMerged,
    },
    firstUndoCursor: found,
  };
}

/**
 * 키 시퀀스 문자열을 개별 토큰 목록으로 파싱합니다. (<Esc>, <Enter> 등 지원)
 */
export function parseKeyTokens(keysStr: string): string[] {
  const tokens: string[] = [];
  const regex = /<Esc>|<CR>|<Enter>|<Space>|./gi;
  let match: RegExpExecArray | null = null;

  while ((match = regex.exec(keysStr)) !== null) {
    const tok = match[0];
    const lower = tok.toLowerCase();
    if (lower === '<esc>') {
      tokens.push('Escape');
    } else if (lower === '<cr>' || lower === '<enter>') {
      tokens.push('Enter');
    } else if (lower === '<space>') {
      tokens.push(' ');
    } else if (isControlChar(tok)) {
      // `:exe "norm A\<Esc>"` 처럼 실제 제어 글자는 그 키입니다.
      tokens.push(...registerTextToKeys(tok));
    } else {
      tokens.push(tok);
    }
  }

  return tokens;
}
