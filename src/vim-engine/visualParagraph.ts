import type { VimEditorState } from './types';
import { getParagraphObjectRange } from './textObjectsExtended';

/**
 * 비주얼 모드의 `ip` / `ap` (Neovim textobject.c current_par 의 비주얼 부분).
 *
 * - 선택이 여러 줄이면 앵커 반대쪽으로 문단(또는 빈 줄 묶음)을 count 개 더 넓힙니다 (extend). 끝에 닿으면 커서는 거기까지
 *   옮긴 채 실패(bell)합니다. 모드(v / V)는 그대로입니다.
 * - 아니면 보통 범위를 구해 줄 단위(V)로 고르고(앵커 줄이 범위 시작과 다를 때만 앵커를 시작 줄 0열로), 커서는 끝 줄 0열입니다.
 *   다만 이미 V 모드이고 범위 시작이 커서 줄이면(한 줄짜리 문단·빈 줄에서 "Vipip" 가 멈추지 않게) extend 로 넘어갑니다.
 */
export function selectParagraphVisual(state: VimEditorState, include: boolean, count: number): VimEditorState {
  const { lines } = state;
  const last = lines.length - 1;
  const white = (l: number) => (lines[l] ?? '').trim().length === 0;
  const anchor = state.visualAnchor ?? state.cursor;
  const cur = state.cursor.line;

  const extend = (from: number): VimEditorState => {
    let start = from;
    const dir = start < anchor.line ? -1 : 1;
    const boundary = dir < 0 ? 0 : last;
    let failed = false;
    for (let i = Math.max(1, count); --i >= 0; ) {
      if (start === boundary) {
        failed = true;
        break;
      }
      let prevWhite: boolean | null = null;
      for (let t = 0; t < 2; t++) {
        start += dir;
        const startWhite = white(start);
        if (prevWhite === startWhite) {
          start -= dir;
          break;
        }
        while (start !== boundary && startWhite === white(start + dir)) start += dir;
        if (!include || start === boundary) break;
        prevWhite = startWhite;
      }
    }
    const moved: VimEditorState = { ...state, cursor: { line: start, col: 0 }, pendingKeys: undefined };
    return failed ? { ...moved, bell: true } : moved;
  };

  if (anchor.line !== cur) return extend(cur);
  const range = getParagraphObjectRange(lines, cur, include ? 'ap' : 'ip', count);
  if (!range) return { ...state, bell: true, pendingKeys: undefined };
  if (state.mode === 'VISUAL_LINE' && range.startLine === cur) return extend(range.startLine);
  return {
    ...state,
    mode: 'VISUAL_LINE',
    visualAnchor: anchor.line !== range.startLine ? { line: range.startLine, col: 0 } : { ...anchor },
    cursor: { line: range.endLine, col: 0 },
    pendingKeys: undefined,
  };
}
