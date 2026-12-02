import { VimEditorState } from './types';
import { clampCursor } from './cursor';
import { getOptions } from './setEngine';
import { columnForVirtual, cursorVirtualColumn, tabstopOf } from './virtualColumn';

/** curswant 는 Vim 처럼 화면 열입니다 (탭이 있는 줄에서는 바이트 열과 다름, virtualColumn.ts). */
/** `$` 뒤의 curswant: 세로 이동이 항상 줄 끝으로 갑니다 (Vim MAXCOL). */
export const CURSWANT_EOL = Number.MAX_SAFE_INTEGER;

const CURSWANT_MODES = new Set(['NORMAL', 'VISUAL', 'VISUAL_LINE', 'VISUAL_BLOCK']);
const VISUAL_SELECT_MODES = new Set(['VISUAL', 'VISUAL_LINE', 'VISUAL_BLOCK', 'SELECT', 'SELECT_LINE', 'SELECT_BLOCK']);
const ALWAYS_VERTICAL_KEYS = new Set(['j', 'k', 'ArrowDown', 'ArrowUp', 'Ctrl-e', 'Ctrl-y']);
/** 'nostartofline' 일 때만 열을 유지하는 세로 이동 */
const NOSOL_VERTICAL_KEYS = new Set(['G', 'H', 'L', 'M', 'Ctrl-d', 'Ctrl-u', 'Ctrl-f', 'Ctrl-b']);

/** 연산자 대기 접두 ("a2d3, gU, >, = …): 이어서 모션·텍스트 객체를 기다리는 상태 */
const OPERATOR_PENDING = /^("[^"]?)?([1-9][0-9]*)?(d|c|y|>|<|=|!|g[uU~?qw@]|zf|gc)([1-9][0-9]*)?$/;

/** 이번 키가 curswant 를 유지하는 세로 이동(또는 커서를 옮기지 않는 화면 정렬)인지 */
function keepsCurswant(prev: VimEditorState, key: string): boolean {
  const pending = prev.pendingKeys ?? '';
  // 사용자가 매핑한 키(:nmap H ^ 등)는 기본 세로 이동이 아닙니다.
  const lhs = pending.replace(/^[1-9][0-9]*/, '') + key;
  const maps = prev.userKeymaps ?? {};
  if (Object.keys(maps).some((m) => m === lhs || m.endsWith(':' + lhs))) return false;
  const countOnly = /^([1-9][0-9]*)?$/.test(pending);
  const nosol = !getOptions(prev).startofline;
  if (countOnly && ALWAYS_VERTICAL_KEYS.has(key)) return true;
  if (countOnly && nosol && NOSOL_VERTICAL_KEYS.has(key)) return true;
  // {count}% 는 줄로 가는 세로 이동입니다 (nv_percent → beginline(BL_SOL|BL_FIX), 'nostartofline' 이면 기억한 열).
  if (nosol && key === '%' && /^[1-9][0-9]*$/.test(pending)) return true;
  if (/^([1-9][0-9]*)?g$/.test(pending)) return key === 'j' || key === 'k' || (key === 'g' && nosol);
  if (/^([1-9][0-9]*)?z$/.test(pending)) return key === 'z' || key === 't' || key === 'b';
  return false;
}

/**
 * Vim curswant 규칙을 적용합니다.
 * - 세로 이동(j k G gg Ctrl-d … , 'nostartofline' 기준)은 기억한 열로 가고(줄이 짧으면 줄 끝까지) 그 열을 유지합니다.
 * - 실패한 모션(bell, 커서 그대로)도 기억한 열을 유지합니다.
 * - `$` 는 '줄 끝'을 기억하고, 그 밖의 명령이 끝나면 현재 열을 새로 기억합니다.
 */
export function applyCurswant(prev: VimEditorState, next: VimEditorState, key: string): VimEditorState {
  const out = applyCurswantRule(prev, next, key);
  const flag = out[1] === 'keep' ? out[0].setCurswant : out[1] === 'set' ? true : undefined;
  return out[0].setCurswant === flag ? out[0] : { ...out[0], setCurswant: flag };
}

/**
 * 규칙을 적용한 상태와 Vim w_set_curswant (명령이 curswant 를 다시 정하라고 표시했는지): 'set' 은 켬, 'clear' 는 끔(세로 이동·
 * `$`·`|`·실패처럼 curswant 를 쓰거나 그대로 둔 명령, 명령 전에 update_curswant 가 이미 껐음), 'keep' 은 아직 명령 중이거나 안쪽 키가 정한 값.
 * Vim 은 명령 사이(main_loop·exec_normal)에 이 표시를 보고 curswant 를 갱신하므로 엔진의 즉시 갱신과 같고, 범위 :normal 이
 * 줄마다 커서를 0열에 둘 때만 차이가 납니다 (exRangeOps.ts 의 runNormalKeysOnLine).
 */
function applyCurswantRule(prev: VimEditorState, next: VimEditorState, key: string): [VimEditorState, 'set' | 'clear' | 'keep'] {
  const remembered = prev.curswant ?? cursorVirtualColumn(prev);
  // Vim end_visual_mode 는 비주얼을 끝내는 모든 길(>, <, J, : …)에서 선택('<, '>)과 그때의 curswant(b_visual.vi_curswant)를
  // 남기고, gv(nv_gv_cmd)가 둘 다 되살립니다. 처리기가 따로 남기지 않았으면 끝내기 직전 선택을 저장합니다.
  if (VISUAL_SELECT_MODES.has(prev.mode) && !VISUAL_SELECT_MODES.has(next.mode)) {
    const saved =
      next.lastVisualSelection && next.lastVisualSelection !== prev.lastVisualSelection
        ? next.lastVisualSelection
        : prev.visualAnchor
          ? {
              mode: prev.mode.endsWith('LINE') ? ('VISUAL_LINE' as const) : prev.mode.endsWith('BLOCK') ? ('VISUAL_BLOCK' as const) : ('VISUAL' as const),
              anchor: { ...prev.visualAnchor },
              cursor: { ...prev.cursor },
              ...(prev.visualBlockEndOfLine ? { endOfLine: true } : {}),
            }
          : undefined;
    // 블록을 `$` 로 늘린 채(curswant MAXCOL) 끝냈으면 gv 도 줄 끝까지 다시 고릅니다 (<C-v>j$A…<Esc>gv).
    const eol = saved?.mode === 'VISUAL_BLOCK' && remembered === CURSWANT_EOL ? { endOfLine: true } : {};
    if (saved) next = { ...next, lastVisualSelection: { ...saved, ...eol, curswant: remembered } };
  }
  if (prev.mode === 'NORMAL' && key === 'v' && /^([1-9][0-9]*)?g$/.test(prev.pendingKeys ?? '') && next.mode.startsWith('VISUAL')) {
    const saved = next.lastVisualSelection?.curswant;
    if (saved !== undefined) return [next.curswant === saved ? next : { ...next, curswant: saved }, 'clear'];
  }
  // 입력 모드 Ctrl-o: Vim 은 커서를 줄 끝 다음 칸에 둔 채 명령을 받으므로 curswant 는 입력하던 열입니다 (A…<C-o>j).
  // 다시 시작한 입력에서 아직 아무것도 넣지 않았으면 이전 curswant(`<C-o>$` 의 줄 끝)를 그대로 씁니다.
  if (prev.mode === 'INSERT' && next.insertNormalSession && next.mode === 'NORMAL' && !prev.insertNormalSession) {
    const want = prev.insertRestartPending ? remembered : prev.cursor.col;
    return [next.curswant === want ? next : { ...next, curswant: want }, 'keep'];
  }
  // Ctrl-o 명령이 끝나 입력으로 돌아왔으면 finishInsertNormalSession 이 정한 curswant 를 유지합니다.
  if (prev.insertNormalSession && next.mode === 'INSERT' && next.insertRestartPending) return [next, 'keep'];
  // Ex 명령이 Vim 처럼 curswant 를 건드리지 않고 커서를 옮긴 경우 (`:N`, `:>`, `:t`, `:m`, `:y` …, keepCurswantAt)
  if (next.keepCurswantAt) {
    const { keepCurswantAt: kept, ...rest } = next;
    const honored =
      !rest.pendingKeys && CURSWANT_MODES.has(rest.mode) && kept.line === rest.cursor.line && kept.col === rest.cursor.col;
    if (honored) return [{ ...rest, curswant: kept.own ? (rest.curswant ?? remembered) : remembered }, kept.own ? 'keep' : 'clear'];
    next = rest;
  }
  // @{reg} 매크로 재생: 안쪽 키들이 정한 curswant 를 그대로 둡니다 (A!<Esc>j 매크로 뒤 3dk 가 그 열로).
  if (prev.mode === 'NORMAL' && /^([1-9][0-9]*)?@$/.test(prev.pendingKeys ?? '') && !next.pendingKeys && CURSWANT_MODES.has(next.mode) && next.curswant !== undefined) {
    return [next, 'keep'];
  }
  // 비주얼 `:`·`!` 는 연산자(OP_COLON)라 연산 시작으로 옮긴 커서 열을 기억합니다 (V:t$ 가 0열로).
  if (VISUAL_SELECT_MODES.has(prev.mode) && next.mode === 'COMMAND' && (key === ':' || key === '!')) {
    return [{ ...next, curswant: cursorVirtualColumn(next) }, 'clear'];
  }
  // 아직 명령이 끝나지 않았거나(대기 키), 입력·명령줄 모드 중에는 기억한 열을 그대로 둡니다.
  if (next.pendingKeys || !CURSWANT_MODES.has(next.mode)) {
    return [next.curswant === remembered ? next : { ...next, curswant: remembered }, 'keep'];
  }
  const sameText = next.lines === prev.lines;
  const sameCursor = next.cursor.line === prev.cursor.line && next.cursor.col === prev.cursor.col;
  if (CURSWANT_MODES.has(prev.mode) && sameText && keepsCurswant(prev, key)) {
    // 실패한 세로 이동(마지막 줄의 j, 첫 줄의 k)은 Vim cursor_down/cursor_up 이 coladvance 전에 FAIL 을 돌려 열이 그대로입니다.
    if (next.bell && next.cursor.line === prev.cursor.line && next.cursor.col === prev.cursor.col) {
      return [next.curswant === remembered ? next : { ...next, curswant: remembered }, 'clear'];
    }
    const line = next.lines[next.cursor.line] ?? '';
    // 비주얼 모드는 줄 끝 다음 칸(NUL)까지 갈 수 있습니다 (Vim coladvance 의 one_more).
    const lastCol = next.mode.startsWith('VISUAL') ? line.length : Math.max(0, line.length - 1);
    const col = Math.min(columnForVirtual(line, remembered, tabstopOf(next)), lastCol);
    const cursor = col === next.cursor.col ? next.cursor : clampCursor(next.lines, { line: next.cursor.line, col }, next.mode);
    return [{ ...next, cursor, curswant: remembered }, 'clear'];
  }
  // v / V / Ctrl-v 로 비주얼 모드를 시작해도 Vim(n_start_visual_mode)은 curswant 를 바꾸지 않습니다.
  const startsVisual =
    prev.mode === 'NORMAL' && !prev.pendingKeys && (key === 'v' || key === 'V' || key === 'Ctrl-v') && next.mode.startsWith('VISUAL');
  const pending = prev.pendingKeys ?? '';
  const isDollar = key === '$' && /^([1-9][0-9]*)?$/.test(pending) && CURSWANT_MODES.has(prev.mode);
  // Vim nv_dollar: 줄이 모자라 [count]$ 가 실패해도 curswant 는 먼저 줄 끝으로 정해집니다 (3$ 뒤 G 가 줄 끝으로).
  // nv_g_cmd 의 g_ 도 같습니다: [count]g_ 가 줄이 모자라 실패하면 curswant 는 줄 끝입니다.
  const isGUnderscore = key === '_' && /^([1-9][0-9]*)?g$/.test(pending) && CURSWANT_MODES.has(prev.mode);
  // 연산자 뒤 $ / g_ 와 D / C 도 같습니다 (2D 가 마지막 줄에서 실패해도 curswant 는 줄 끝).
  const opDollar =
    CURSWANT_MODES.has(prev.mode) &&
    ((key === '$' && OPERATOR_PENDING.test(pending)) ||
      (key === '_' && pending.endsWith('g') && OPERATOR_PENDING.test(pending.slice(0, -1))) ||
      ((key === 'D' || key === 'C') && /^("[^"]?)?([1-9][0-9]*)?$/.test(pending)));
  if ((isDollar || isGUnderscore || opDollar) && next.bell && sameText && sameCursor) return [{ ...next, curswant: CURSWANT_EOL }, 'clear'];
  // Vim nv_object: 텍스트 객체는 성공·실패와 상관없이 curswant 를 현재 열로 다시 정합니다 (실패한 >i" 뒤 4>l).
  const textObject =
    /[ia][nl]?$/.test(pending) &&
    ((prev.mode.startsWith('VISUAL') && /^([1-9][0-9]*)?[ia][nl]?$/.test(pending)) ||
      (prev.mode === 'NORMAL' && OPERATOR_PENDING.test(pending.replace(/[ia][nl]?$/, ''))));
  if (textObject) {
    const objWant = cursorVirtualColumn(next);
    return [next.curswant === objWant ? next : { ...next, curswant: objWant }, 'set'];
  }
  // 매크로 녹화 시작·끝(q{reg}, q)과 마크(m{a}), 레지스터 지정("x)은 Vim 에서 curswant 를 건드리지 않습니다.
  const keepsForRecordOrMark =
    (prev.mode === 'NORMAL' && ((key === 'q' && !pending && !!prev.recordingMacro) || pending === 'q' || pending === 'm')) ||
    (CURSWANT_MODES.has(prev.mode) && /^([1-9][0-9]*)?"$/.test(pending) && !!next.activeRegister);
  // Vim nv_wordcmd / nv_bck_word: w W e E b B 는 실패해도 먼저 w_set_curswant 를 켭니다 (버퍼 끝 E 뒤 비주얼 = 가 그 열로).
  const wordMotion = /^[wWeEbB]$/.test(key) && /^([1-9][0-9]*)?$/.test(pending) && CURSWANT_MODES.has(prev.mode);
  if (((next.bell && !wordMotion) || startsVisual || keepsForRecordOrMark) && sameText && sameCursor) {
    return [next.curswant === remembered ? next : { ...next, curswant: remembered }, 'clear'];
  }
  // Vim nv_pipe: [count]| 는 줄이 짧아 덜 가도 가려던 열(count-1)을 기억합니다 (2| 뒤 gg 가 1열로).
  const pipeMatch = key === '|' && CURSWANT_MODES.has(prev.mode) ? /^([1-9][0-9]*)?$/.exec(pending) : null;
  if (pipeMatch) {
    const pipeWant = pipeMatch[1] ? parseInt(pipeMatch[1], 10) - 1 : 0;
    return [next.curswant === pipeWant ? next : { ...next, curswant: pipeWant }, 'clear'];
  }
  const want = isDollar ? CURSWANT_EOL : cursorVirtualColumn(next);
  return [next.curswant === want ? next : { ...next, curswant: want }, isDollar ? 'clear' : 'set'];
}
