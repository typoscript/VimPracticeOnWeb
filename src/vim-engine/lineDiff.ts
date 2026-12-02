/**
 * 키 하나 전후의 줄 배열에서 앞뒤로 같은 줄 수를 구합니다 (줄 단위 실행 취소 `U`·`'[ ']`·변경 목록이 함께 씀).
 * 줄 배열은 불변이므로 같은 두 배열의 결과를 기억해, 한 키를 처리하는 동안 여러 곳이 큰 버퍼를 다시 훑지 않게 합니다.
 */
export interface LineBounds {
  /** 앞에서부터 같은 줄 수 */
  pre: number;
  /** 뒤에서부터 같은 줄 수 (앞부분과 겹치지 않음: pre + suf ≤ 두 배열의 짧은 길이) */
  suf: number;
}

const CACHE_SIZE = 4;
const cache: { a: readonly string[]; b: readonly string[]; bounds: LineBounds }[] = [];

/** 계산한 줄 비교 횟수 (성능 회귀 테스트용) */
let comparedLines = 0;
export function lineDiffWork(): number {
  return comparedLines;
}

export function commonLineBounds(a: readonly string[], b: readonly string[]): LineBounds {
  if (a === b) return { pre: a.length, suf: 0 };
  for (const entry of cache) if (entry.a === a && entry.b === b) return entry.bounds;
  const min = Math.min(a.length, b.length);
  let pre = 0;
  while (pre < min && a[pre] === b[pre]) pre++;
  let suf = 0;
  const aLast = a.length - 1;
  const bLast = b.length - 1;
  while (suf < min - pre && a[aLast - suf] === b[bLast - suf]) suf++;
  comparedLines += pre + suf + 1;
  const bounds = { pre, suf };
  cache.unshift({ a, b, bounds });
  if (cache.length > CACHE_SIZE) cache.pop();
  return bounds;
}
