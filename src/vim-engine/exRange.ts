import { VimEditorState } from './types';
import { compileVimRegex } from './vimRegex';
import { msg } from './messages';
import { resolveMarkPosition } from './marks';

/**
 * 버퍼에서 패턴과 매칭되는 줄 번호를 검색합니다 (Vim get_address 의 `/pat/`·`?pat?`).
 * 앞으로 찾기는 현재 줄 끝(MAXCOL)부터라 다음 줄부터, 뒤로 찾기는 현재 줄 처음부터라 이전 줄부터 찾고,
 * 'wrapscan' 이면 버퍼 끝을 돌아 현재 줄까지 찾습니다. 'nowrapscan' 이면 E385/E384 입니다.
 */
function searchPatternLine(
  pattern: string,
  state: VimEditorState,
  fromLine: number,
  forward: boolean
): number | null | 'nowrap' {
  if (state.lines.length === 0) return null;
  let regex: RegExp;
  try {
    regex = compileVimRegex(pattern, { ignorecase: state.options?.ignorecase, smartcase: state.options?.smartcase });
  } catch {
    return null;
  }

  const total = state.lines.length;
  const wrapscan = state.options?.wrapscan !== false;
  for (let offset = 1; offset <= total; offset++) {
    const raw = forward ? fromLine + offset : fromLine - offset;
    if (!wrapscan && (raw < 0 || raw >= total)) return 'nowrap';
    const idx = ((raw % total) + total) % total;
    regex.lastIndex = 0;
    if (regex.test(state.lines[idx])) return idx;
  }
  return null;
}

function patternNotFound(found: number | null | 'nowrap', pat: string, forward: boolean, consumed: number) {
  // 찾지 못해도 패턴은 마지막 검색 패턴이 됩니다 (search_regcomp 가 먼저 저장)
  const searched = { pattern: pat, forward };
  if (found === 'nowrap') {
    return forward
      ? { line: -1, consumed, searched, error: msg('E385: 파일 맨 아래까지 검색했으나 찾지 못했습니다: {pattern}', { pattern: pat }) }
      : { line: -1, consumed, searched, error: msg('E384: 파일 맨 위까지 검색했으나 찾지 못했습니다: {pattern}', { pattern: pat }) };
  }
  return { line: -1, consumed, searched, error: msg('E486: 패턴을 찾을 수 없습니다: {pat}', { pat }) };
}

/**
 * '< '> 의 줄. 비주얼 모드에서 `:` 를 눌러 바로 쓰는 중이면 앵커·커서, 그 밖에는 저장된 '< '> 마크
 * (줄 추가·삭제를 따라 옮겨진 위치, marks.ts 의 resolveMarkPosition)입니다.
 */
function visualRangeLines(state: VimEditorState): { start: number; end: number } | null {
  if (state.visualAnchor) {
    return { start: Math.min(state.visualAnchor.line, state.cursor.line), end: Math.max(state.visualAnchor.line, state.cursor.line) };
  }
  const lt = resolveMarkPosition(state, '<');
  const gt = resolveMarkPosition(state, '>');
  if (!lt || !gt) return null;
  return { start: Math.min(lt.row, gt.row), end: Math.max(lt.row, gt.row) };
}

/**
 * 단일 Ex 주소({address})를 파싱하여 대상 행(0-indexed)과 소비된 문자 길이를 반환합니다.
 */
export function parseSingleAddress(
  input: string,
  state: VimEditorState,
  fromLine?: number
): { line: number; consumed: number; error?: string; searched?: { pattern: string; forward: boolean } } | null {
  const totalLines = state.lines.length;
  const baseFromLine = fromLine ?? state.cursor.line;
  let consumed = 0;
  let baseLine: number | null = null;
  let searched: { pattern: string; forward: boolean } | undefined;

  // 1. 순방향 패턴 검색: /pattern/
  if (input.startsWith('/')) {
    let idx = 1;
    let pat = '';
    while (idx < input.length) {
      if (input[idx] === '\\' && idx + 1 < input.length) {
        if (input[idx + 1] === '/') {
          pat += '/';
          idx += 2;
          continue;
        }
        pat += '\\' + input[idx + 1];
        idx += 2;
        continue;
      }
      if (input[idx] === '/') {
        break;
      }
      pat += input[idx];
      idx++;
    }
    if (idx < input.length && input[idx] === '/') {
      consumed = idx + 1;
      // 빈 패턴(`//`)은 마지막 검색 패턴
      if (pat === '') pat = state.lastSearchQuery ?? '';
      if (pat === '') return { line: -1, consumed, error: msg('E35: 이전 정규식이 없습니다') };
      const matchedLine = searchPatternLine(pat, state, baseFromLine, true);
      if (matchedLine === null || matchedLine === 'nowrap') return patternNotFound(matchedLine, pat, true, consumed);
      baseLine = matchedLine;
      searched = { pattern: pat, forward: true };
    } else {
      return null;
    }
  }
  // 2. 역방향 패턴 검색: ?pattern?
  else if (input.startsWith('?')) {
    let idx = 1;
    let pat = '';
    while (idx < input.length) {
      if (input[idx] === '\\' && idx + 1 < input.length) {
        if (input[idx + 1] === '?') {
          pat += '?';
          idx += 2;
          continue;
        }
        pat += '\\' + input[idx + 1];
        idx += 2;
        continue;
      }
      if (input[idx] === '?') {
        break;
      }
      pat += input[idx];
      idx++;
    }
    if (idx < input.length && input[idx] === '?') {
      consumed = idx + 1;
      // 빈 패턴(`//`)은 마지막 검색 패턴
      if (pat === '') pat = state.lastSearchQuery ?? '';
      if (pat === '') return { line: -1, consumed, error: msg('E35: 이전 정규식이 없습니다') };
      const matchedLine = searchPatternLine(pat, state, baseFromLine, false);
      if (matchedLine === null || matchedLine === 'nowrap') return patternNotFound(matchedLine, pat, false, consumed);
      baseLine = matchedLine;
      searched = { pattern: pat, forward: false };
    } else {
      return null;
    }
  }
  // 3. 마크 주소: 'a~'z, '<, '>
  else if (input.startsWith("'")) {
    if (input.length < 2) return null;
    const m = input[1];
    consumed = 2;
    if (m === '<' || m === '>') {
      const vis = visualRangeLines(state);
      if (!vis) return { line: -1, consumed, error: msg('E20: 마크가 설정되지 않았습니다: \'{m}', { m }) };
      baseLine = m === '<' ? vis.start : vis.end;
    } else if (state.marks && state.marks[m] !== undefined) {
      baseLine = state.marks[m].row;
    } else {
      return { line: -1, consumed, error: msg('E20: 마크가 설정되지 않았습니다: \'{m}', { m }) };
    }
  }
  // 4. 현재 줄: .
  else if (input.startsWith('.')) {
    consumed = 1;
    baseLine = state.cursor.line;
  }
  // 5. 마지막 줄: $
  else if (input.startsWith('$')) {
    consumed = 1;
    baseLine = Math.max(0, totalLines - 1);
  }
  // 6. 절대 줄 번호: [0-9]+
  else if (/^\d+/.test(input)) {
    const m = input.match(/^\d+/)!;
    consumed = m[0].length;
    const n = parseInt(m[0], 10);
    baseLine = n === 0 ? -1 : n - 1;
  }
  // 7. 기준 기호 없는 상대 오프셋: + 또는 -
  else if (/^[+-]/.test(input)) {
    consumed = 0;
    baseLine = baseFromLine;
  } else {
    return null;
  }

  // 상대 오프셋 연속 파싱: (+|-)\d*
  let offset = 0;
  let rest = input.slice(consumed);
  while (rest.length > 0) {
    const offMatch = rest.match(/^\s*([+-])\s*(\d*)/);
    if (!offMatch || offMatch[0].length === 0) break;
    const sign = offMatch[1] === '-' ? -1 : 1;
    const num = offMatch[2] ? parseInt(offMatch[2], 10) : 1;
    offset += sign * num;
    consumed += offMatch[0].length;
    rest = input.slice(consumed);
  }

  return { line: baseLine + offset, consumed, ...(searched ? { searched } : {}) };
}

/**
 * 커맨드 문자열 앞부분에서 [range]와 나머지 명령어 부분을 추출합니다.
 */
export function extractRangeAndCommand(
  rawInput: string,
  state: VimEditorState
): {
  range: { startLine: number; endLine: number } | null;
  hasRange: boolean;
  command: string;
  error?: string;
  isLineZero?: boolean;
  /** 주어진 주소 수 (Vim `addr_count`): `%`·`'<,'>`·`a,b` 는 2, 주소 하나는 1 */
  addrCount?: number;
  /** `;` 가 옮긴 커서 줄 (Vim 은 명령이 실패해도 그대로 둠) */
  cursorLine?: number;
  /** 마지막 `/pat/`·`?pat?` 주소 (Vim do_search: 마지막 검색 패턴·방향이 되고 curswant 를 다시 정함) */
  searched?: { pattern: string; forward: boolean };
} {
  const raw = rawInput.replace(/^:\s*/, '').trimStart();
  const totalLines = state.lines.length;

  if (raw.length === 0) {
    return { range: null, hasRange: false, command: '' };
  }

  // 1. % (전체 버퍼 범위)
  if (raw.startsWith('%')) {
    const cmd = raw.slice(1).trimStart();
    return {
      range: { startLine: 0, endLine: Math.max(0, totalLines - 1) },
      hasRange: true,
      command: cmd,
      addrCount: 2,
    };
  }

  // 2. '<,'> 또는 <,> (비주얼 선택 영역)
  const visMatch = raw.match(/^('<,'>|<,>)/);
  if (visMatch) {
    const vis = visualRangeLines(state);
    if (!vis) return { range: null, hasRange: true, command: '', error: msg('E20: 마크가 설정되지 않았습니다: \'{m}', { m: '<' }) };
    const startLine = Math.max(0, vis.start);
    const endLine = Math.min(Math.max(0, totalLines - 1), vis.end);
    const cmd = raw.slice(visMatch[0].length).trimStart();
    return {
      range: { startLine, endLine },
      hasRange: true,
      command: cmd,
      addrCount: 2,
    };
  }

  // 3. 첫 번째 주소 시도
  const res1 = parseSingleAddress(raw, state, state.cursor.line);
  if (res1?.error) {
    return { range: null, hasRange: true, command: '', error: res1.error, searched: res1.searched };
  }
  if (!res1 || res1.consumed === 0) {
    return { range: null, hasRange: false, command: raw };
  }

  let consumed = res1.consumed;
  let prevLine = res1.line;
  let rangeStart = res1.line;
  let rangeEnd = res1.line;
  let hasSecond = false;
  let workingState = state;
  let cursorLine: number | undefined;
  let searched = res1.searched;

  for (;;) {
    const rest = raw.slice(consumed);
    const sepMatch = rest.match(/^\s*([,;])\s*/);
    if (!sepMatch) break;

    const isSemicolon = sepMatch[1] === ';';
    const clampedPrev = Math.max(0, Math.min(Math.max(0, totalLines - 1), prevLine));
    if (isSemicolon) {
      workingState = { ...workingState, cursor: { line: clampedPrev, col: 0 } };
      cursorLine = clampedPrev;
    }
    const afterSep = rest.slice(sepMatch[0].length);
    const resNext = parseSingleAddress(
      afterSep,
      workingState,
      // Vim: `,` 뒤 주소의 기준은 커서 줄(앞선 `;` 가 옮긴 커서), `;` 뒤는 앞 주소
      isSemicolon ? clampedPrev : workingState.cursor.line
    );
    if (resNext?.error) {
      return { range: null, hasRange: true, command: '', error: resNext.error, cursorLine, searched: resNext.searched ?? searched };
    }
    if (!resNext || resNext.consumed === 0) {
      return { range: null, hasRange: true, command: '', error: msg('E16: 유효하지 않은 범위입니다'), cursorLine, searched };
    }
    consumed += sepMatch[0].length + resNext.consumed;
    if (resNext.searched) searched = resNext.searched;
    rangeStart = prevLine;
    rangeEnd = resNext.line;
    prevLine = resNext.line;
    hasSecond = true;
  }

  // Vim invalid_range(): 범위를 받는 명령에서 주소가 마지막 줄을 넘으면 E16 (명령 없는 줄 이동 `:100` 은 마지막 줄로).
  const cmdAfterRange = raw.slice(consumed).trimStart();
  const highest = hasSecond ? Math.max(rangeStart, rangeEnd) : res1.line;
  if (cmdAfterRange !== '' && highest > totalLines - 1) {
    return { range: null, hasRange: true, command: '', error: msg('E16: 유효하지 않은 범위입니다'), cursorLine, searched };
  }
  // Vim: 거꾸로 된 범위는 바꿀지 묻는데(입력이 없으면 취소), 엔진은 :silent 처럼 E493 으로 멈춥니다.
  if (cmdAfterRange !== '' && hasSecond && rangeStart > rangeEnd) {
    return { range: null, hasRange: true, command: '', error: msg('E493: 거꾸로 된 범위입니다'), cursorLine, searched };
  }

  if (hasSecond) {
    const startLine = Math.max(0, Math.min(rangeStart, rangeEnd));
    const endLine = Math.min(Math.max(0, totalLines - 1), Math.max(rangeStart, rangeEnd));
    const cmd = raw.slice(consumed).trimStart();
    return {
      range: { startLine, endLine },
      hasRange: true,
      command: cmd,
      addrCount: 2,
      cursorLine,
      searched,
    };
  } else {
    // 단일 주소 범위
    const targetLine = Math.max(0, Math.min(Math.max(0, totalLines - 1), res1.line));
    const cmd = raw.slice(consumed).trimStart();
    return {
      range: { startLine: targetLine, endLine: targetLine },
      hasRange: true,
      command: cmd,
      isLineZero: res1.line === -1,
      addrCount: 1,
      searched,
    };
  }
}

/**
 * Ex 커맨드 주소({address}) 문자열을 해석하여 대상 행 인덱스(-1 ~ lines.length - 1)를 반환합니다.
 * -1은 0번째 행 이전(파일 최상단)을 나타냅니다.
 */
export function parseAddress(
  addrStr: string,
  state: VimEditorState
): number | null {
  const trimmed = addrStr.trim();
  const totalLines = state.lines.length;

  if (trimmed === '0') {
    return -1;
  }

  const res = parseSingleAddress(trimmed, state, state.cursor.line);
  if (!res || res.error) {
    return null;
  }

  if (res.line === -1) {
    return -1;
  }
  if (res.line >= 0 && res.line < totalLines) {
    return res.line;
  }

  return null;
}

/**
 * Ex 커맨드 범위(range) 문자열을 0-indexed 시작/끝 행으로 해석합니다.
 */
export function parseRange(
  rawRange: string,
  state: VimEditorState
): { startLine: number; endLine: number } | null {
  const trimmed = rawRange.trim();
  if (trimmed === '.' || trimmed === '') {
    return { startLine: state.cursor.line, endLine: state.cursor.line };
  }
  const extracted = extractRangeAndCommand(trimmed, state);
  return extracted.range;
}

/**
 * Ex 커맨드라인에서 파이프(|)로 구분된 다중 명령어를 분할합니다 (:help :bar).
 * 따옴표('...', "..."), 람다/블록({ ... }), 괄호, 정규식 치환(:s/.../.../), 역슬래시 이스케이프(\|) 및 || 연산자 내부의 | 는 구분자로 처리하지 않습니다.
 * 단, 글로벌 명령(:g, :v)은 행마다 실행할 명령 자체에 | 를 포함하므로 최상위에서 분할하지 않습니다.
 */
export function splitPipedCommands(input: string): string[] {
  const trimmed = input.trimStart().replace(/^:\s*/, '');
  if (!trimmed) return [];

  // :g 또는 :v 글로벌 명령은 줄 단위 명령으로 전체를 넘김
  if (/^(g|global|v|vglobal)(!?)\s*[\/|\W]/.test(trimmed)) {
    return [trimmed];
  }

  // :argdo, :bufdo, :cdo, :cfdo, :ldo, :lfdo, :tabdo, :windo 등은 파이프(|)를 자체 인자로 포함하여 순회 실행함
  if (/^(argdo|bufdo|cdo|cfdo|ldo|lfdo|tabdo|windo)(!?)\s+/.test(trimmed)) {
    return [trimmed];
  }

  const commands: string[] = [];
  let cur = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  let regexDelimiter: string | null = null;
  let regexDelimCount = 0;

  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];

    // 역슬래시 이스케이프 (\| 등)
    if (ch === '\\' && i + 1 < trimmed.length) {
      cur += ch + trimmed[i + 1];
      i += 2;
      continue;
    }

    // 작은따옴표 내부
    if (inSingleQuote) {
      if (ch === "'") {
        if (i + 1 < trimmed.length && trimmed[i + 1] === "'") {
          cur += "''";
          i += 2;
          continue;
        }
        inSingleQuote = false;
      }
      cur += ch;
      i++;
      continue;
    }

    // 큰따옴표 내부
    if (inDoubleQuote) {
      if (ch === '"') {
        inDoubleQuote = false;
      }
      cur += ch;
      i++;
      continue;
    }

    // 치환 정규식 구분자 추적 (s/pat/repl/flags)
    if (regexDelimiter !== null) {
      if (ch === regexDelimiter) {
        regexDelimCount++;
        if (regexDelimCount >= 3) {
          regexDelimiter = null;
          regexDelimCount = 0;
        }
      }
      cur += ch;
      i++;
      continue;
    }

    // 따옴표 진입
    if (ch === "'") {
      inSingleQuote = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      cur += ch;
      i++;
      continue;
    }

    // 괄호 깊이 추적
    if (ch === '{') {
      braceDepth++;
      cur += ch;
      i++;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
      cur += ch;
      i++;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      cur += ch;
      i++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      cur += ch;
      i++;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      cur += ch;
      i++;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
      cur += ch;
      i++;
      continue;
    }

    // :s 치환 명령의 구분자 시작 감지 (예: %s/, s/, 1,5s/)
    if (
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      regexDelimiter === null
    ) {
      const matchSub = cur.match(/(?:^|\s)(?:%|\d+(?:,\d+)?)?\s*s(?:ubstitute)?$/);
      if (matchSub && !/[A-Za-z0-9_\s]/.test(ch)) {
        regexDelimiter = ch;
        regexDelimCount = 1;
        cur += ch;
        i++;
        continue;
      }
    }

    // 논리 연산자 || (logical OR) 건너뛰기
    if (ch === '|' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      cur += '||';
      i += 2;
      continue;
    }

    // 최상위 파이프 명령 구분자 (단, :!, :[range]!, :r !, :w ! 셸 명령 내부의 | 는 셸 파이프로 유지)
    if (
      ch === '|' &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      regexDelimiter === null &&
      !isExShellSegment(cur)
    ) {
      const cmd = cur.trim();
      if (cmd.length > 0) {
        commands.push(cmd);
      }
      cur = '';
      i++;
      continue;
    }

    cur += ch;
    i++;
  }

  const finalCmd = cur.trim();
  if (finalCmd.length > 0) {
    commands.push(finalCmd);
  }

  return commands;
}

/** Ex 명령 세그먼트가 셸 파이프/필터 명령(:!, :[range]!, :r !, :w !)인지 판별합니다. */
export function isExShellSegment(segment: string): boolean {
  const s = segment.trimStart().replace(/^:\s*/, '');
  const rangePrefix = String.raw`(?:%|\d+|\.|\$|'<,'>|<,>|'[a-zA-Z]|\/(?:\\.|[^/])*\/|\?(?:\\.|[^?])*\?|[+-]\d*|\s|[,;])*`;
  const shellRe = new RegExp(
    `^${rangePrefix}(?:!|r(?:e(?:ad?)?)?\\s*!|w(?:r(?:i(?:te?)?)?)?\\s+!)`
  );
  return shellRe.test(s);
}
