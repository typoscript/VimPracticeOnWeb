/**
 * `npm run fuzz:neovim -- --profile ex` 가 기본 생성기에 더하는 명령·텍스트·옵션입니다.
 * Ex 명령(:s 플래그·특수 치환·\= 식, :&& g&, :t :co :m, :d :y :pu, :let @a), 레지스터 덧붙이기(" A),
 * 검색 오프셋(/pat/e+1, ?pat?s-1, /a/;/b/)과 \v \V \M \< \{-} 패턴, 입력 모드 Ctrl-v·Ctrl-k·Ctrl-a·Ctrl-@ 를 섞습니다.
 * 기본·wide 프로필은 이 파일을 쓰지 않으므로 seed 별 결과가 예전과 같습니다.
 */
import type { FuzzRng } from './neovimFuzzWide';

export interface ExContext {
  sawInsert: boolean;
  sawSubstitute: boolean;
  sawVisual: boolean;
  sawSearch: boolean;
}

export const EX_TEXTS: readonly string[] = [
  'foo bar foo\nbaz foo qux\nFoo BAR\nlast foo line',
  'a1 b22 c333\nx = 10; y = 20;\nfoo(1, 2)\n',
  'one two three\nfour five six\nseven eight nine\nten',
  'The Cat sat\nthe cat ran\nCAT nap\ncatalog',
];

/** 엔진과 nvim 에 똑같이 `:set` 으로 적용하는 옵션 묶음 */
export const EX_OPTION_SETS: readonly string[] = ['nows', 'ic', 'ic scs', 'nows ic', 'ic scs nows', 'ai'];

// 거꾸로 된 범위(/o/,/a/ 가 위로 감)는 nvim 이 바꿀지 묻는 프롬프트에서 다음 명령의 키를 먹어 비교할 수 없어 넣지 않습니다.
const RANGES = ['', '%', '.,+1', '.,$', '1,2', '2,$', '.-1,.', '/o/', '/o/,$', '/o/;+1', '1;/e/', '$-1,$', '\'<,\'>'];
const PATTERNS = ['o', 'a', 'foo', '\\<\\w', '\\w\\+', '\\v(\\w+) (\\w+)', '\\V.', '\\Ma*', 'a\\{-}b', '\\(o\\)\\(.\\)', '[aeiou]', 'cat', 'c\\zsa', '^\\s*', '\\d\\+', '$'];
const REPLACEMENTS = ['X', '&&', '[&]', '\\0\\0', '~', '\\u&', '\\U&\\E!', '\\2\\1', '\\r', '\\=submatch(0).submatch(0)', '\\=toupper(submatch(0))', '\\=line(".")', '\\=submatch(0)*2', '', '\\n', 'a\\tb'];
const FLAGS = ['', 'g', 'gi', 'gI', 'i', 'I', 'n', 'gn', 'e', 'ge', '#', 'g&'];

function count(rng: FuzzRng): string {
  return rng.chance(0.35) ? String(2 + Math.floor(rng.next() * 3)) : '';
}

function substitute(rng: FuzzRng, ctx: ExContext): string {
  const range = rng.pick(RANGES);
  if (range.startsWith("'<") && !ctx.sawVisual) return substitute(rng, ctx);
  ctx.sawSubstitute = true;
  const sep = rng.chance(0.85) ? '/' : '#';
  return `:${range}s${sep}${rng.pick(PATTERNS)}${sep}${rng.pick(REPLACEMENTS)}${sep}${rng.pick(FLAGS)}${rng.chance(0.2) ? ' ' + (2 + Math.floor(rng.next() * 3)) : ''}<CR>`;
}

function exLineCommand(rng: FuzzRng): string {
  const cmd = rng.pick(['t', 'co', 'm', 'd', 'y', 'pu', 'pu!', 'd a', 'y a', 'y A', 'd A', 'd 2', 'y b 2', 'pu a', 'pu! b', '>', '<', 'j', 'j!']);
  if (cmd === 't' || cmd === 'co' || cmd === 'm') return `:${rng.pick(['', '.', '1,2', '.,+1', '2', '$', '/o/'])}${cmd}${rng.pick(['0', '$', '.', '.-1', '/e/', '+1', "'a"])}<CR>`;
  return `:${rng.pick(['', '.', '%', '1,2', '.,+1', '2', '$', '/e/'])}${cmd}<CR>`;
}

function search(rng: FuzzRng, ctx: ExContext): string {
  ctx.sawSearch = true;
  return rng.pick([
    '/o/e+1<CR>', '/o/e<CR>', '/o/s-1<CR>', '/a/b+1<CR>', '/a/+1<CR>', '/foo/-1<CR>', '?o?e<CR>', '?a?s-1<CR>', '?o?b+2<CR>',
    '/o/;/a/<CR>', '/\\v(o|a)<CR>', '/\\Vfoo<CR>', '/\\<c<CR>', '/a\\{-}r<CR>', '/Cat<CR>', '/cat<CR>', '/\\cFOO<CR>', '/\\CFoo<CR>',
    '2/o/e<CR>', 'd/o/e<CR>', 'c/a/e<CR>X<Esc>', 'y?o?e<CR>', 'd/a/s+1<CR>', '/o<CR>', '/e<CR>', '//e<CR>', '/<CR>',
  ]);
}

function insertSpecial(rng: FuzzRng, ctx: ExContext): string {
  const enter = rng.pick(['i', 'a', 'A', 'o', 'I']);
  const body = rng.pick([
    '<C-v>065', '<C-v>u0041b', '<C-v><Tab>', '<C-v>x41', '<C-v>o101', 'x<C-v>9z', '<C-k>a:', '<C-k>e\'', '<C-k>Eu',
    '<Tab>', 'a<Tab>b', '<C-v>35', '<C-v>u00e9',
  ]);
  if (ctx.sawInsert && rng.chance(0.4)) {
    // 마지막 입력 텍스트 다시 넣기 (i_CTRL-A, i_CTRL-@ 는 넣고 바로 나감)
    return enter + rng.pick(['<C-a>', 'z<C-a>', '<C-@>', '<C-a><C-a>']) + '<Esc>';
  }
  ctx.sawInsert = true;
  return enter + body + '<Esc>';
}

function registerCommand(rng: FuzzRng): string {
  return rng.pick([
    '"Ayw', '"Ayy', '"ayw"Ayw"ap', '"ayy"Ayy"ap', '"ayw"Ayy"ap', '"ayy"Ayw"ap', '"Ap', '"AP', '"Add', '"Adw"ap', 'qaxq"Ap', 'qaxqqAxq@a',
    ':let @a = "zz"<CR>"ap', ':let @a .= "!"<CR>"ap', ':let @b = "x\\ny"<CR>"bp', ':let @" = "q"<CR>p', ':let @/ = "o"<CR>n', ':let @a = "dw"<CR>@a',
  ]);
}

export function randomExCommand(rng: FuzzRng, ctx: ExContext): string {
  const r = rng.next();
  if (r < 0.32) return substitute(rng, ctx);
  if (r < 0.4) {
    if (!ctx.sawSubstitute) return substitute(rng, ctx);
    return rng.pick([':&&<CR>', ':&<CR>', 'g&', '&', ':%&&<CR>', ':s<CR>', ':~<CR>', ':%s//Y/g<CR>', ':&g<CR>', '2&']);
  }
  if (r < 0.58) return exLineCommand(rng);
  if (r < 0.72) return search(rng, ctx);
  if (r < 0.86) return insertSpecial(rng, ctx);
  if (r < 0.95) return registerCommand(rng);
  ctx.sawVisual = true;
  return rng.pick(['Vj', 'vj', 'V', 'vjl']) + rng.pick([':s/o/0/g<CR>', ':s/\\<./\\u&/g<CR>', ':t$<CR>', ':m0<CR>', ':d<CR>', '<Esc>']);
}
