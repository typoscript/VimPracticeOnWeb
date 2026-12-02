/**
 * 큰 버퍼에서 handleKey 키 하나(또는 명령 하나)에 걸리는 시간을 잽니다 (`npm run bench:engine`).
 * 앱 프로덕션과 같게 devChecks 를 끄고, 1k / 10k / 20k 줄의 코드 같은 버퍼(.ts 파일)에서 흔한 명령을 반복합니다.
 *
 *   npm run bench:engine                 # 모든 시나리오, 1k/10k/20k
 *   npm run bench:engine -- --sizes 20000 --only j,x
 *   npm run bench:engine -- --dev        # devChecks(deepFreeze·불변성 검사) 를 켠 채로
 *   npm run bench:engine -- --json out.json
 */
import fs from 'fs';
import { performance } from 'perf_hooks';
import { configureVimEngine, handleKey } from '../src/vim-engine';
import type { VimEditorState } from '../src/vim-engine';
import { toEngineKeys } from './neovimFuzzKeys';

interface Scenario {
  name: string;
  /** 시작 상태에서 먼저 누를 키 (시간에 넣지 않음) */
  setup?: string;
  /** 한 번 잴 명령 (Neovim 키 표기) */
  op: string;
  reps: number;
  /** 버퍼가 이 줄 수보다 크면 건너뜀 */
  maxLines?: number;
}

const SCENARIOS: Scenario[] = [
  { name: 'j', op: 'j', reps: 300 },
  { name: 'k', setup: '300j', op: 'k', reps: 300 },
  { name: 'w', op: 'w', reps: 300 },
  { name: 'x (then j)', op: 'xj', reps: 200 },
  { name: 'dd', op: 'dd', reps: 100 },
  { name: 'p (after yy)', setup: 'yy', op: 'p', reps: 100 },
  { name: 'o+type+Esc', op: 'oconst value = compute(a, b);<Esc>', reps: 30 },
  { name: 'insert typing (per key)', setup: 'A', op: 'x', reps: 3000 },
  { name: 'u', setup: '60x', op: 'u', reps: 50 },
  { name: 'Ctrl-r', setup: '60x60u', op: '<C-r>', reps: 60 },
  { name: '. (after dw)', setup: 'dw', op: '.', reps: 100 },
  { name: '>>', op: '>>', reps: 100 },
  { name: 'Vjjd', op: 'Vjjd', reps: 50 },
  { name: 'ma + x (then j)', setup: 'majjjmbjjj', op: 'xj', reps: 100 },
  { name: ':s/a/b/', op: ':s/a/b/<CR>', reps: 30 },
  { name: ':%s/a/b/g', op: ':%s/a/b/g<CR>', reps: 5 },
  { name: '@q (50 lines)', setup: 'qqI// <Esc>jq', op: '50@q', reps: 5 },
  { name: '/pat', op: '/return<CR>', reps: 50 },
  { name: 'gg=G', op: 'gg=G', reps: 3, maxLines: 1000 },
];

const SNIPPETS = [
  'export function compute{n}(input: number[]): number {',
  '  const total = input.reduce((acc, v) => acc + v, 0);',
  '  if (total > {n}) {',
  '    return total / input.length; // average for case {n}',
  '  }',
  '  for (let i = 0; i < input.length; i++) {',
  "    console.log('value', i, input[i]);",
  '  }',
  '  return Math.max(...input, {n});',
  '}',
  '',
];

function makeLines(count: number): string[] {
  const lines: string[] = [];
  for (let i = 0; lines.length < count; i++) {
    for (const s of SNIPPETS) {
      if (lines.length >= count) break;
      lines.push(s.replace(/\{n\}/g, String(i)));
    }
  }
  return lines;
}

function press(s: VimEditorState, notation: string): VimEditorState {
  for (const k of toEngineKeys(notation)) s = handleKey(s, k);
  return s;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

interface Row {
  scenario: string;
  lines: number;
  keysPerOp: number;
  medianMs: number;
  p95Ms: number;
}

function runScenario(sc: Scenario, size: number): Row | null {
  if (sc.maxLines && size > sc.maxLines) return null;
  let s: VimEditorState = {
    lines: makeLines(size),
    cursor: { line: Math.floor(size / 2), col: 0 },
    mode: 'NORMAL',
    primaryFilename: 'src/big.ts',
  };
  if (sc.setup) s = press(s, sc.setup);
  const keys = toEngineKeys(sc.op);
  // 워밍업 (JIT)
  let warm = s;
  for (let i = 0; i < 3; i++) for (const k of keys) warm = handleKey(warm, k);
  const times: number[] = [];
  for (let r = 0; r < sc.reps; r++) {
    const t0 = performance.now();
    for (const k of keys) s = handleKey(s, k);
    times.push(performance.now() - t0);
    if (s.mode !== 'NORMAL' && !sc.setup?.startsWith('A')) s = handleKey(s, 'Escape');
  }
  times.sort((a, b) => a - b);
  return { scenario: sc.name, lines: size, keysPerOp: keys.length, medianMs: quantile(times, 0.5), p95Ms: quantile(times, 0.95) };
}

function main() {
  const args = process.argv.slice(2);
  const arg = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const sizes = (arg('--sizes') ?? '1000,10000,20000').split(',').map(Number);
  const only = arg('--only')?.split(',');
  const dev = args.includes('--dev');
  configureVimEngine({ devChecks: dev, locale: 'en' });
  const scenarios = only ? SCENARIOS.filter((s) => only.includes(s.name)) : SCENARIOS;

  const rows: Row[] = [];
  for (const sc of scenarios) for (const size of sizes) {
    const row = runScenario(sc, size);
    if (row) rows.push(row);
  }

  const fmt = (n: number) => n.toFixed(3).padStart(9);
  console.log(`handleKey latency (devChecks ${dev ? 'on' : 'off'}); ms per op, median / p95`);
  console.log(`${'scenario'.padEnd(26)}${'keys'.padStart(5)}  ${sizes.map((n) => `${String(n).padStart(9)} med ${''.padStart(5)}p95`).join('  ')}`);
  for (const sc of scenarios) {
    const mine = rows.filter((r) => r.scenario === sc.name);
    if (mine.length === 0) continue;
    const cells = sizes.map((n) => {
      const r = mine.find((x) => x.lines === n);
      return r ? `${fmt(r.medianMs)} ${fmt(r.p95Ms)}` : `${'-'.padStart(9)} ${'-'.padStart(9)}`;
    });
    console.log(`${sc.name.padEnd(26)}${String(mine[0].keysPerOp).padStart(5)}  ${cells.join('  ')}`);
  }
  const out = arg('--json');
  if (out) fs.writeFileSync(out, JSON.stringify(rows, null, 2));
}

main();
