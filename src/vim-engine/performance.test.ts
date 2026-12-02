import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configureVimEngine, getVimEngineConfig, handleKey } from './index';
import type { VimEditorState } from './index';
import { commonLineBounds, lineDiffWork } from './lineDiff';

/**
 * 큰 버퍼 성능 회귀 검사 (자세한 측정은 `npm run bench:engine`).
 * 시간 상한은 CI 가 바빠도 흔들리지 않게 실제 값보다 수십 배 넉넉히 두고, 나머지는 알고리즘 성질
 * (이동 키는 줄을 훑지 않음, 실행 취소 기록은 줄 배열을 복사하지 않음)로 검사합니다.
 */

const SNIPPET = [
  'export function compute(input: number[]): number {',
  '  const total = input.reduce((acc, v) => acc + v, 0);',
  '  if (total > 10) return total / input.length;',
  '  return Math.max(...input);',
  '}',
];

function bigState(count: number): VimEditorState {
  const lines = Array.from({ length: count }, (_, i) => SNIPPET[i % SNIPPET.length]);
  return { lines, cursor: { line: Math.floor(count / 2), col: 0 }, mode: 'NORMAL', primaryFilename: 'src/big.ts' };
}

const press = (s: VimEditorState, keys: string[]) => keys.reduce((acc, k) => handleKey(acc, k), s);

describe('큰 버퍼 성능', () => {
  let saved: ReturnType<typeof getVimEngineConfig>;
  beforeEach(() => {
    saved = getVimEngineConfig();
    // 앱 프로덕션과 같게 deepFreeze·불변성 검사(키마다 O(n))를 끄고 잽니다
    configureVimEngine({ devChecks: false });
  });
  afterEach(() => configureVimEngine({ devChecks: saved.devChecks }));

  it('이동 키는 줄 배열을 훑지 않는다 (j k w b 300번에 줄 비교 0회)', () => {
    let s = press(bigState(10_000), ['x', 'u']);
    const before = lineDiffWork();
    for (let i = 0; i < 75; i++) s = press(s, ['j', 'w', 'k', 'b']);
    expect(lineDiffWork() - before).toBe(0);
  });

  it('한 키의 줄 비교는 여러 곳(U·\'[·변경 목록)이 같은 결과를 나눠 쓴다', () => {
    const s = bigState(10_000);
    const next = handleKey(s, 'x');
    const before = lineDiffWork();
    commonLineBounds(s.lines, next.lines);
    expect(lineDiffWork() - before).toBe(0);
  });

  it('실행 취소 기록은 줄 배열을 복사하지 않고, 되살린 버퍼는 새 배열이다', () => {
    const s = bigState(10_000);
    const changed = handleKey(s, 'x');
    const top = changed.undoStack?.[changed.undoStack.length - 1];
    expect(top?.lines).toBe(s.lines);
    const undone = handleKey(changed, 'u');
    expect(undone.lines).toEqual(s.lines);
    expect(undone.lines).not.toBe(s.lines);
    const redone = handleKey(undone, 'Ctrl-r');
    expect(redone.lines).toEqual(changed.lines);
    expect(redone.lines).not.toBe(changed.lines);
  });

  it('20,000 줄에서 이동·입력·편집 키가 넉넉한 시간 상한 안에 끝난다', () => {
    let s = bigState(20_000);
    const keys: string[] = [];
    for (let i = 0; i < 100; i++) keys.push('j', 'w', 'k');
    keys.push('o');
    for (let i = 0; i < 150; i++) keys.push('abc'[i % 3]);
    keys.push('Escape');
    for (let i = 0; i < 20; i++) keys.push('d', 'd', 'x', 'j', '.', 'u');
    const t0 = performance.now();
    s = press(s, keys);
    const elapsed = performance.now() - t0;
    // 실제로는 약 30ms (키당 0.1ms 미만). 예전처럼 키마다 버퍼를 여러 번 복사·비교하면 몇 배로 늘어납니다.
    expect(elapsed).toBeLessThan(3000);
    expect(s.lines.length).toBeGreaterThan(19_000);
  });
});
