// 마크 조정: Neovim mark.c 의 mark_adjust() / mark_col_adjust() 와 undo.c 의 u_undoredo() 마크 복원.
//
// Vim 은 줄을 넣고(appended_lines_mark) 지울(deleted_lines_mark) 때마다 버퍼의 위치들을 함께 옮깁니다.
// 엔진은 changelist.ts 가 키 하나 전후의 버퍼를 비교해 찾은 줄 추가·삭제·잇기·이동을 그대로 이 파일의 함수로
// 넘겨, 변경 목록과 같은 규칙으로 아래 위치들을 옮깁니다.
//
// - 소문자 마크(`ma`)·`'^`(마지막 입력 위치)·`''`(직전 점프 위치): 지운 줄에 있으면 사라짐 (ONE_ADJUST)
// - 현재 파일의 대문자 마크(`mA`)·`'<`/`'>`(gv)·점프 목록: 지운 줄에 있으면 지운 첫 줄로 (ONE_ADJUST_NODEL)
// - 퀵픽스·로케이션 목록 항목(현재 파일): 지운 줄의 항목은 줄 번호 그대로 (qf_mark_adjust 의 qf_cleared)
// - `'[`/`']` 는 Vim 도 옮기지 않습니다 (변경마다 다시 정함).
//
// 실행 취소·다시 실행(u_undoredo)은 바뀐 줄의 마크를 지운 뒤, 변경을 시작할 때 저장해 둔 소문자 마크와 비주얼 선택
// (uh_namedm·uh_visual)을 되살립니다. 그 기록은 pushUndoSnapshot 이 StateSnapshot.undoMarks 에 남깁니다.
import type { MarkPosition, QuickfixState, StateSnapshot, VimEditorState } from './types';

type AdjustMode = 'del' | 'nodel' | 'qf';

type Slot =
  | { kind: 'mark'; name: string }
  | { kind: 'insert' }
  | { kind: 'pcmark' }
  | { kind: 'prevPcmark' }
  | { kind: 'visual'; end: 'anchor' | 'cursor' }
  | { kind: 'dotVisual'; end: 'anchor' | 'cursor' }
  | { kind: 'jump'; index: number }
  | { kind: 'qf'; index: number }
  | { kind: 'loc'; index: number };

export interface TrackedMark {
  slot: Slot;
  mode: AdjustMode;
  /** 0 기준 줄. null 이면 지워진 마크 */
  row: number | null;
  col: number;
}

const isFileMark = (name: string) => /^[A-Z0-9]$/.test(name);

function currentFile(state: VimEditorState): string {
  return state.primaryFilename || 'source.ts';
}

function inCurrentFile(state: VimEditorState, pos: { filename?: string; bufferId?: number }): boolean {
  if (pos.filename) return pos.filename === currentFile(state);
  return pos.bufferId === undefined || pos.bufferId === (state.currentBufferId ?? pos.bufferId);
}

/**
 * 키 하나가 버퍼를 바꿀 때 함께 옮길 위치들을 모읍니다. `prev` 는 키를 처리하기 전 상태입니다:
 * 이번 키가 변경 뒤에 새로 정한 `'^`(입력을 끝낸 Esc)는 이미 변경 뒤 좌표이므로 옮기지 않습니다.
 */
export function collectTrackedMarks(prev: VimEditorState, next: VimEditorState): TrackedMark[] {
  const out: TrackedMark[] = [];
  const pc = next.lastJumpPos as (MarkPosition & { row: number; col: number }) | null | undefined;
  if (pc && inCurrentFile(next, pc)) out.push({ slot: { kind: 'pcmark' }, mode: 'del', row: pc.row, col: pc.col });
  // w_prev_pcmark: 이번 명령이 setpcmark 했으면(:d, :>, :g) 그 전 '' 도 옮깁니다 (checkpcmark 가 씀)
  const prevPc = next.prevJumpPos;
  if (prevPc) out.push({ slot: { kind: 'prevPcmark' }, mode: 'del', row: prevPc.row, col: prevPc.col });
  // :lockmarks 는 '' 만 옮깁니다
  if (next.exCmdMod?.lockMarks) return out;
  const insertSetNow = next.lastInsertPos !== prev.lastInsertPos;
  for (const [name, pos] of Object.entries(next.marks ?? {})) {
    if (isFileMark(name)) {
      if (inCurrentFile(next, pos)) out.push({ slot: { kind: 'mark', name }, mode: 'nodel', row: pos.row, col: pos.col });
    } else if (!(name === '^' && insertSetNow)) {
      out.push({ slot: { kind: 'mark', name }, mode: 'del', row: pos.row, col: pos.col });
    }
  }
  if (next.lastInsertPos && !insertSetNow) out.push({ slot: { kind: 'insert' }, mode: 'del', row: next.lastInsertPos.row, col: next.lastInsertPos.col });
  const vis = next.lastVisualSelection;
  if (vis) {
    out.push({ slot: { kind: 'visual', end: 'anchor' }, mode: 'nodel', row: vis.anchor.line, col: vis.anchor.col });
    out.push({ slot: { kind: 'visual', end: 'cursor' }, mode: 'nodel', row: vis.cursor.line, col: vis.cursor.col });
  }
  const saved = next.dotSavedVisual?.sel;
  if (saved) {
    out.push({ slot: { kind: 'dotVisual', end: 'anchor' }, mode: 'nodel', row: saved.anchor.line, col: saved.anchor.col });
    out.push({ slot: { kind: 'dotVisual', end: 'cursor' }, mode: 'nodel', row: saved.cursor.line, col: saved.cursor.col });
  }
  (next.jumpList ?? []).forEach((j, index) => {
    if (inCurrentFile(next, j)) out.push({ slot: { kind: 'jump', index }, mode: 'nodel', row: j.row, col: j.col });
  });
  const lists: ['qf' | 'loc', QuickfixState | null | undefined][] = [['qf', next.quickfix], ['loc', next.locationList]];
  for (const [kind, list] of lists) {
    (list?.items ?? []).forEach((item, index) => {
      if (inCurrentFile(next, item)) out.push({ slot: { kind, index }, mode: 'qf', row: item.line - 1, col: item.col });
    });
  }
  return out;
}

/**
 * mark_adjust(): line1..line2 줄(0 기준, 포함)을 amount 만큼 옮기거나(amount === null 이면 지움) line2 뒤 줄을
 * after 만큼 옮깁니다.
 */
export function adjustTrackedLines(items: TrackedMark[], line1: number, line2: number, amount: number | null, after: number): void {
  for (const m of items) {
    if (m.row === null) continue;
    if (m.row >= line1 && m.row <= line2) {
      if (amount !== null) m.row += amount;
      else if (m.mode === 'del') m.row = null;
      else if (m.mode === 'nodel') m.row = line1;
    } else if (after && m.row > line2) {
      m.row += after;
    }
  }
}

/**
 * mark_col_adjust(lnum, 0, toRow - row, colAmount, spacesRemoved): `row` 줄의 위치를 `toRow` 줄로 옮기고 열에 colAmount 를
 * 더합니다. 지운 앞 공백(spacesRemoved) 안에 있던 위치는 colAmount + spacesRemoved 로 갑니다. 퀵픽스는 옮기지 않습니다.
 */
export function adjustTrackedCols(items: TrackedMark[], row: number, toRow: number, colAmount: number, spacesRemoved = 0): void {
  for (const m of items) {
    if (m.row !== row || m.mode === 'qf') continue;
    m.row = toRow;
    if (colAmount < 0 && m.col <= -colAmount) m.col = 0;
    else if (m.col < spacesRemoved) m.col = colAmount + spacesRemoved;
    else m.col += colAmount;
  }
}

/** 옮긴 위치를 상태에 다시 씁니다. 바뀐 것만 새 객체로 만듭니다. */
export function writeTrackedMarks(state: VimEditorState, items: TrackedMark[]): VimEditorState {
  let marks = state.marks;
  let insert = state.lastInsertPos;
  let pcmark = state.lastJumpPos;
  let prevPcmark = state.prevJumpPos;
  let visual = state.lastVisualSelection;
  let dotVisual = state.dotSavedVisual?.sel ?? null;
  let jumps = state.jumpList;
  const lists: { qf?: QuickfixState['items']; loc?: QuickfixState['items'] } = {};
  for (const m of items) {
    const s = m.slot;
    if (s.kind === 'mark') {
      const old = state.marks?.[s.name];
      if (!old || (old.row === m.row && old.col === m.col)) continue;
      marks = { ...marks };
      if (m.row === null) delete marks[s.name];
      else marks[s.name] = { ...old, row: m.row, col: m.col };
    } else if (s.kind === 'insert') {
      if (!insert || (insert.row === m.row && insert.col === m.col)) continue;
      insert = m.row === null ? null : { ...insert, row: m.row, line: m.row, col: m.col };
    } else if (s.kind === 'pcmark') {
      if (!pcmark || (pcmark.row === m.row && pcmark.col === m.col)) continue;
      pcmark = m.row === null ? null : { ...pcmark, row: m.row, col: m.col };
    } else if (s.kind === 'prevPcmark') {
      if (prevPcmark && (prevPcmark.row !== m.row || prevPcmark.col !== m.col)) prevPcmark = m.row === null ? null : { ...prevPcmark, row: m.row, col: m.col };
    } else if (s.kind === 'visual' || s.kind === 'dotVisual') {
      const sel = s.kind === 'visual' ? visual : dotVisual;
      if (!sel || m.row === null) continue;
      // Vim 처럼 버퍼 끝을 넘은 줄도 그대로 둡니다 (gv·'< 가 쓸 때 줄을 맞춤)
      const old = sel[s.end];
      if (old.line === m.row && old.col === m.col) continue;
      const moved = { ...sel, [s.end]: { line: m.row, col: m.col } };
      if (s.kind === 'visual') visual = moved;
      else dotVisual = moved;
    } else if (s.kind === 'jump') {
      const old = jumps?.[s.index];
      if (!old || m.row === null || (old.row === m.row && old.col === m.col)) continue;
      jumps = [...(jumps ?? [])];
      jumps[s.index] = { ...old, row: m.row, col: m.col };
    } else {
      const source = s.kind === 'qf' ? state.quickfix : state.locationList;
      const old = source?.items[s.index];
      if (!old || m.row === null || old.line === m.row + 1) continue;
      const arr = (lists[s.kind] ??= [...(source?.items ?? [])]);
      arr[s.index] = { ...old, line: m.row + 1 };
    }
  }
  if (marks && Object.keys(marks).length === 0) marks = undefined;
  const changed =
    marks !== state.marks ||
    insert !== state.lastInsertPos ||
    pcmark !== state.lastJumpPos ||
    prevPcmark !== state.prevJumpPos ||
    visual !== state.lastVisualSelection ||
    dotVisual !== (state.dotSavedVisual?.sel ?? null) ||
    jumps !== state.jumpList ||
    lists.qf ||
    lists.loc;
  if (!changed) return state;
  return {
    ...state,
    marks,
    lastInsertPos: insert,
    lastJumpPos: pcmark,
    ...(prevPcmark !== state.prevJumpPos ? { prevJumpPos: prevPcmark } : {}),
    lastVisualSelection: visual,
    ...(state.dotSavedVisual ? { dotSavedVisual: { sel: dotVisual } } : {}),
    jumpList: jumps,
    ...(lists.qf && state.quickfix ? { quickfix: { ...state.quickfix, items: lists.qf } } : {}),
    ...(lists.loc && state.locationList ? { locationList: { ...state.locationList, items: lists.loc } } : {}),
  };
}

/** 실행 취소 기록에 남길 마크 (Vim u_savecommon 의 uh_namedm·uh_visual): 소문자 마크와 직전 비주얼 선택 */
export function undoMarksOf(state: VimEditorState): StateSnapshot['undoMarks'] {
  const named: Record<string, MarkPosition> = {};
  for (const [name, pos] of Object.entries(state.marks ?? {})) if (/^[a-z]$/.test(name)) named[name] = pos;
  const hasNamed = Object.keys(named).length > 0;
  if (!hasNamed && !state.lastVisualSelection) return undefined;
  return { ...(hasNamed ? { named } : {}), ...(state.lastVisualSelection ? { visual: state.lastVisualSelection } : {}) };
}

/**
 * u_undoredo() 끝: 저장해 둔 소문자 마크와 비주얼 선택을 되살립니다 (저장 때 없던 마크는 조정된 값 그대로).
 */
export function restoreUndoMarks(state: VimEditorState, saved: StateSnapshot['undoMarks']): VimEditorState {
  if (!saved) return state;
  const named = saved.named ?? {};
  const marks = Object.keys(named).length > 0 ? { ...(state.marks ?? {}), ...named } : state.marks;
  return { ...state, marks, ...(saved.visual ? { lastVisualSelection: saved.visual } : {}) };
}

/**
 * 비주얼 연산이 만든 실행 취소 기록의 uh_visual 은 이번 선택입니다(end_visual_mode 뒤 u_save). 처리기가 선택을 남기지 않아
 * applyCurswant 가 끝내기 직전 선택을 저장한 경우(`vu`, `v~` …)도 이번 키가 새로 만든 기록에 그 선택을 적습니다.
 */
export function syncVisualUndoMark(prev: VimEditorState, next: VimEditorState): VimEditorState {
  const vis = next.lastVisualSelection;
  if (!/^(VISUAL|SELECT)/.test(prev.mode) || /^(VISUAL|SELECT)/.test(next.mode)) return next;
  if (!vis || vis === prev.lastVisualSelection || next.dotSavedVisual) return next;
  const stack = next.undoStack ?? [];
  const top = stack[stack.length - 1];
  if (!top || top === prev.undoStack?.[prev.undoStack.length - 1] || top.undoMarks?.visual === vis) return next;
  // 처리기가 남긴 선택은 changelist.ts 의 withVisualUndoMark 가 조정 전 좌표로 이미 적었습니다
  if (top.undoMarks?.visual && top.undoMarks.visual !== prev.lastVisualSelection) return next;
  return { ...next, undoStack: [...stack.slice(0, -1), { ...top, undoMarks: { ...top.undoMarks, visual: vis } }] };
}

/**
 * checkpcmark(): 명령이 끝나면 setpcmark 가 남긴 그 전 '' (w_prev_pcmark)를 확인하고 지웁니다. 이번 명령의 '' 가 지워졌거나
 * (mark_adjust) 커서와 같은 자리면(이미 그 자리에 있던 gg) 그 전 '' 로 되돌립니다.
 */
export function checkPcmark(state: VimEditorState): VimEditorState {
  if (state.prevJumpPos === undefined) return state;
  const prev = state.prevJumpPos;
  const pc = state.lastJumpPos;
  const back = prev && (pc === null || (pc && pc.row === state.cursor.line && pc.col === state.cursor.col));
  return { ...state, prevJumpPos: undefined, ...(back ? { lastJumpPos: prev } : {}) };
}
