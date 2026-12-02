import { describe, expect, it } from 'vitest';
import { formatMarksList, handleKey } from './index';
import type { VimEditorState } from './index';

const TEXT = ['a1 one', 'b2 two', 'c3 three', 'd4 four', 'e5 five'];

const press = (state: VimEditorState, keys: string[]): VimEditorState => keys.reduce<VimEditorState>((s, k) => handleKey(s, k), state);
const start = (extra: Partial<VimEditorState> = {}, cursor = { line: 2, col: 1 }): VimEditorState => ({
  lines: [...TEXT],
  cursor,
  mode: 'NORMAL',
  primaryFilename: 'source.ts',
  ...extra,
});

describe('마크 조정 (Vim mark_adjust / mark_col_adjust)', () => {
  it('위에 줄을 넣거나 지우면 소문자 마크가 줄을 따라가고 :marks 에도 반영된다', () => {
    let s = press(start(), ['m', 'a', 'g', 'g', 'O', 'x', 'Escape']);
    expect(s.marks?.a).toMatchObject({ row: 3, col: 1 });
    expect(formatMarksList(s, 'a')).toContain(' a       4    1 c3 three');
    s = press(s, ['g', 'g', '"', '_', '2', 'd', 'd']);
    expect(s.marks?.a).toMatchObject({ row: 1, col: 1 });
  });

  it('지운 줄의 소문자 마크는 사라져 `a 가 E20 이 되고, u 가 되살린다', () => {
    let s = press(start(), ['m', 'a', '"', '_', 'd', 'd']);
    expect(s.marks?.a).toBeUndefined();
    const jumped = press(s, ['`', 'a']);
    expect(jumped.bell).toBe(true);
    expect(jumped.commandMessage).toContain('E20');
    s = press(s, ['u']);
    expect(s.marks?.a).toMatchObject({ row: 2, col: 1 });
  });

  it('현재 파일의 대문자 마크는 지운 줄이면 지운 첫 줄로 가고, 다른 파일의 마크는 그대로', () => {
    const s = press(start({ marks: { B: { row: 3, col: 0, filename: 'other.ts' } } }), ['m', 'A', 'k', '"', '_', '3', 'd', 'd']);
    expect(s.marks?.A).toMatchObject({ row: 1, filename: 'source.ts' });
    expect(s.marks?.B).toMatchObject({ row: 3, filename: 'other.ts' });
  });

  it('J 로 이은 줄의 마크는 이음 자리로 옮겨 가고 지운 앞 공백 안의 마크는 붙은 글자 앞으로 간다', () => {
    const s = press(start({ lines: ['one', '   two three', 'four'] }, { line: 1, col: 4 }), ['m', 'a', '0', 'm', 'b', 'k', 'J']);
    expect(s.lines[0]).toBe('one two three');
    expect(s.marks?.a).toMatchObject({ row: 0, col: 5 });
    expect(s.marks?.b).toMatchObject({ row: 0, col: 3 });
    expect(s.lines[1]).toBe('four');
  });

  it(':m 으로 옮긴 줄의 마크는 줄을 따라간다', () => {
    const s = press(start(), ['m', 'a', ':', '3', 'm', '0', 'Enter']);
    expect(s.marks?.a).toMatchObject({ row: 0, col: 1 });
  });

  it('점프 목록·직전 비주얼 선택(gv)·퀵픽스 목록도 현재 파일 줄 변경을 따라간다', () => {
    const quickfix = {
      items: [
        { filename: 'source.ts', line: 3, col: 1, text: 'c3' },
        { filename: 'source.ts', line: 5, col: 1, text: 'e5' },
        { filename: 'other.ts', line: 5, col: 1, text: 'x' },
      ],
      currentIndex: 0,
      isOpen: false,
    };
    let s = press(start({ quickfix }), ['v', 'j', 'Escape', 'G', 'g', 'g']);
    expect(s.jumpList?.map((j) => j.row)).toEqual([3, 4]);
    s = press(s, ['j', 'j', '"', '_', 'd', 'd']);
    // Vim qf_mark_adjust: 지운 줄의 항목은 줄 번호를 그대로 두고, 아래 항목은 올라감
    expect(s.quickfix?.items.map((q) => q.line)).toEqual([3, 4, 5]);
    expect(s.jumpList?.map((j) => j.row)).toEqual([2, 3]);
    // '< 는 지운 줄의 첫 줄(nodel), '> 는 한 줄 올라감
    expect(s.lastVisualSelection?.anchor.line).toBe(2);
    expect(s.lastVisualSelection?.cursor.line).toBe(2);
  });

  it('`.` 로 비주얼 연산을 반복해도 직전 비주얼 선택은 바뀌지 않는다 (redo_VIsual)', () => {
    let s = press(start({}, { line: 0, col: 0 }), ['V', 'j', 'd']);
    expect(s.lastVisualSelection?.anchor.line).toBe(0);
    s = press(s, ['j', '.']);
    expect(s.lines).toEqual(['c3 three']);
    expect(s.lastVisualSelection?.anchor.line).toBe(0);
    expect(s.lastVisualSelection?.cursor.line).toBe(0);
  });
});
