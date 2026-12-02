// :s 치환 문자열 파싱·전개와 공통 헬퍼 (exSubstitute.ts 에서 분리)
import { VimEditorState } from './types';
import { translateVimPattern } from './vimRegex';
import { EvalContext, VimScriptError, evaluateVimScript, isList, toVimString } from './vimscriptEval';
import { callUserFunction } from './vimscriptEngine';
import { msg } from './messages';

export type KeyRunner = (
  state: VimEditorState,
  key: string,
  isReplayingDot?: boolean
) => VimEditorState;

export type ReplaceToken =
  | { type: 'char'; char: string }
  | { type: 'group'; index: number }
  | { type: 'modifier'; mod: 'u' | 'U' | 'l' | 'L' | 'E' };

/**
 * 치환 문자열(replacement)을 파싱하여 토큰 목록으로 분해합니다.
 * \1~\9 (캡처 그룹 역참조), & 및 \0 (전체 매칭), \u, \U, \l, \L, \E (대소문자 제어)
 */
export function parseReplacementTokens(rep: string): ReplaceToken[] {
  const tokens: ReplaceToken[] = [];
  let i = 0;

  while (i < rep.length) {
    const ch = rep[i];

    if (ch === '&') {
      tokens.push({ type: 'group', index: 0 });
      i++;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= rep.length) {
        tokens.push({ type: 'char', char: '\\' });
        i++;
        continue;
      }

      const next = rep[i + 1];

      if (next === '&') {
        tokens.push({ type: 'char', char: '&' });
        i += 2;
      } else if (next === '\\') {
        tokens.push({ type: 'char', char: '\\' });
        i += 2;
      } else if (next === '0') {
        tokens.push({ type: 'group', index: 0 });
        i += 2;
      } else if (next >= '1' && next <= '9') {
        tokens.push({ type: 'group', index: parseInt(next, 10) });
        i += 2;
      } else if (next === 'u' || next === 'U' || next === 'l' || next === 'L') {
        tokens.push({ type: 'modifier', mod: next });
        i += 2;
      } else if (next === 'e' || next === 'E') {
        tokens.push({ type: 'modifier', mod: 'E' });
        i += 2;
      } else if (next === 'n') {
        // Vim: 치환 문자열의 \n 은 줄 나누기가 아니라 <NUL> 글자 (\r 이 줄 나누기)
        tokens.push({ type: 'char', char: '\x00' });
        i += 2;
      } else if (next === 'r') {
        tokens.push({ type: 'char', char: '\n' });
        i += 2;
      } else if (next === 't') {
        tokens.push({ type: 'char', char: '\t' });
        i += 2;
      } else {
        tokens.push({ type: 'char', char: next });
        i += 2;
      }
      continue;
    }

    tokens.push({ type: 'char', char: ch });
    i++;
  }

  return tokens;
}

/**
 * 매칭 결과와 캡처 그룹을 바탕으로 치환 문자열 토큰을 전개합니다.
 * \u: 다음 1글자만 대문자
 * \l: 다음 1글자만 소문자
 * \U: 이후 모든 문자 대문자 (또는 \E까지)
 * \L: 이후 모든 문자 소문자 (또는 \E까지)
 */
export function evaluateReplacement(
  tokens: ReplaceToken[],
  match: string,
  groups: (string | undefined)[]
): string {
  let streamCase: 'none' | 'upper' | 'lower' = 'none';
  let nextCharCase: 'none' | 'upper' | 'lower' = 'none';
  let result = '';

  const applyCase = (c: string): string => {
    let res = c;
    if (nextCharCase === 'upper') {
      res = res.toUpperCase();
      nextCharCase = 'none';
    } else if (nextCharCase === 'lower') {
      res = res.toLowerCase();
      nextCharCase = 'none';
    } else if (streamCase === 'upper') {
      res = res.toUpperCase();
    } else if (streamCase === 'lower') {
      res = res.toLowerCase();
    }
    return res;
  };

  for (const token of tokens) {
    if (token.type === 'char') {
      result += applyCase(token.char);
    } else if (token.type === 'modifier') {
      if (token.mod === 'u') {
        nextCharCase = 'upper';
      } else if (token.mod === 'l') {
        nextCharCase = 'lower';
      } else if (token.mod === 'U') {
        streamCase = 'upper';
      } else if (token.mod === 'L') {
        streamCase = 'lower';
      } else if (token.mod === 'E') {
        streamCase = 'none';
      }
    } else if (token.type === 'group') {
      const text = token.index === 0 ? match : (groups[token.index - 1] ?? '');
      for (let j = 0; j < text.length; j++) {
        result += applyCase(text[j]);
      }
    }
  }

  return result;
}

/**
 * :s/old/new/flags 커맨드를 구분자(/ 또는 기타) 기준으로 분해합니다.
 */
export function parseSubstitutionCommand(cmd: string): {
  oldText: string;
  newText: string;
  flags: string;
} | null {
  const m = cmd.match(/^(?:s|substitute)(?![a-zA-Z])\s*/);
  if (!m) return null;
  const afterS = cmd.slice(m[0].length);
  if (afterS.length === 0) return null;

  const delim = afterS[0];
  if (/[a-zA-Z0-9\s]/.test(delim)) {
    return null;
  }

  let idx = 1;
  let oldText = '';
  while (idx < afterS.length) {
    if (afterS[idx] === '\\' && idx + 1 < afterS.length) {
      if (afterS[idx + 1] === delim) {
        oldText += '\\' + delim;
        idx += 2;
        continue;
      }
      oldText += '\\' + afterS[idx + 1];
      idx += 2;
      continue;
    }
    if (afterS[idx] === delim) {
      break;
    }
    oldText += afterS[idx];
    idx++;
  }

  if (idx >= afterS.length || afterS[idx] !== delim) {
    return null;
  }

  idx++;
  let newText = '';
  while (idx < afterS.length) {
    if (afterS[idx] === '\\' && idx + 1 < afterS.length) {
      if (afterS[idx + 1] === delim) {
        newText += delim;
        idx += 2;
        continue;
      }
      newText += '\\' + afterS[idx + 1];
      idx += 2;
      continue;
    }
    if (afterS[idx] === delim) {
      break;
    }
    newText += afterS[idx];
    idx++;
  }

  let flags = '';
  if (idx < afterS.length && afterS[idx] === delim) {
    flags = afterS.slice(idx + 1).trim();
  }

  return { oldText, newText, flags };
}

/**
 * :s 의 대소문자 무시 여부: I 플래그는 구분, i 플래그는 무시, 그 밖에는 'ignorecase' + 'smartcase' (:help :s_i)
 * 패턴 안의 \c / \C 는 compileVimRegex 에서 이 값보다 우선합니다.
 */
export function resolveSubstituteIgnoreCase(pattern: string, flags: string, state: VimEditorState): boolean {
  if (flags.includes('I')) return false;
  if (flags.includes('i')) return true;
  const ignorecase = !!state.options?.ignorecase;
  return ignorecase && !(state.options?.smartcase && translateVimPattern(pattern).hasUppercase);
}

/** 치환 문자열의 ~ 를 직전 치환 문자열로 펼칩니다. (\~ 는 리터럴 ~, \= 치환식은 그대로) */
export function expandReplacementTilde(replacement: string, previous: string | undefined): string {
  if (replacement.startsWith('\\=')) return replacement;
  let out = '';
  for (let i = 0; i < replacement.length; i++) {
    const ch = replacement[i];
    if (ch === '\\' && i + 1 < replacement.length) {
      out += ch + replacement[i + 1];
      i++;
    } else if (ch === '~') {
      // Vim regtilde: 직전 치환 문자열을 그대로 넣습니다 (그 안의 & \1 도 다시 특수 문자)
      out += previous ?? '';
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * 치환 문자열을 "일치 → 바꿀 문자열" 함수로 만듭니다.
 * \=expr 이면 Vim script 식으로 평가하며 submatch(n) 으로 그룹을 읽습니다. (리스트는 줄 단위로 이어 붙임)
 */
export function makeReplacer(
  replacement: string,
  state: VimEditorState,
  runExOverride?: (state: VimEditorState, cmd: string) => VimEditorState
): (match: string, groups: (string | undefined)[], line?: number) => string {
  if (!replacement.startsWith('\\=')) {
    const tokens = parseReplacementTokens(replacement);
    return (match, groups) => evaluateReplacement(tokens, match, groups);
  }
  const expr = replacement.slice(2);
  const runEx = runExOverride ?? ((s: VimEditorState) => s);
  return (match, groups, line) => {
    // Vim 처럼 치환 중인 줄이 line('.') 이 되도록 커서를 그 줄 첫 칸에 둡니다
    const ctx: EvalContext = {
      state: line === undefined ? state : { ...state, cursor: { line, col: 0 } },
      submatches: [match, ...groups.map((g) => g ?? '')],
      callUserFunction: (c, name, args) => {
        const r = callUserFunction(c.state, name, args, runEx);
        if (r.error) throw new VimScriptError(r.error);
        return r.value;
      },
    };
    const value = evaluateVimScript(expr, ctx);
    if (isList(value)) return value.map(toVimString).join('\n');
    return toVimString(value);
  };
}

/** 치환 결과에 들어간 줄바꿈(\r, \n, \= 식의 "\n")으로 줄을 나눕니다. */
export function splitReplacedLines(lines: string[]): string[] {
  return lines.some((l) => l.includes('\n')) ? lines.flatMap((l) => l.split('\n')) : lines;
}

export function substituteError(state: VimEditorState, message: string): VimEditorState {
  return {
    ...state,
    mode: 'NORMAL',
    visualAnchor: undefined,
    commandBuffer: undefined,
    commandType: undefined,
    commandMessage: message,
    bell: true,
  };
}

/**
 * `:s` 플래그와 count 를 Vim do_sub 처럼 해석합니다: `&`(직전 플래그 유지)는 맨 앞에서만, `g` 는 켰다 끄기(`gg` 는 끔),
 * 그 뒤 공백·count, 남는 글자가 있으면 E488. 반환하는 flags 에는 `&` 가 없고 `g` 는 켜졌을 때 맨 앞에 한 번만 들어갑니다.
 */
export function parseSubstituteFlags(raw: string, lastFlags = ''): { flags: string; count?: number; error?: string } {
  let i = 0;
  let flags = '';
  if (raw[0] === '&') {
    flags = lastFlags.replace(/&/g, '');
    i = 1;
  }
  let global = flags.includes('g');
  flags = flags.replace(/g/g, '');
  while (i < raw.length && /[cegiInp#lr]/.test(raw[i])) {
    if (raw[i] === 'g') global = !global;
    else flags += raw[i];
    i++;
  }
  if (global) flags = 'g' + flags;
  const rest = raw.slice(i).trim();
  const m = rest.match(/^(\d+)\s*(.*)$/);
  let count: number | undefined;
  let tail = rest;
  if (m) {
    count = parseInt(m[1], 10);
    if (count <= 0) return { flags, error: msg('E939: 양수 카운트가 필요합니다') };
    tail = m[2];
  }
  if (tail !== '' && !tail.startsWith('"')) return { flags, error: msg('E488: 불필요한 문자가 있습니다: {word}', { word: tail }) };
  return { flags, count };
}

/** `:s … {count}` 는 범위 마지막 줄부터 count 줄 (버퍼 끝에서 자름, do_sub) */
export function applySubstituteCount(
  range: { startLine: number; endLine: number },
  count: number | undefined,
  lineTotal: number
): { startLine: number; endLine: number } {
  if (count === undefined) return range;
  return { startLine: range.endLine, endLine: Math.min(lineTotal - 1, range.endLine + count - 1) };
}

/** `~` 가 쓰는 직전 치환 문자열 (Vim reg_prev_sub: `\=` 식 치환은 이 값을 바꾸지 않음) */
export function previousTildeText(state: VimEditorState): string | undefined {
  const last = state.lastSubstitute;
  if (!last) return undefined;
  if (last.tildeText !== undefined) return last.tildeText;
  return last.replacement.startsWith('\\=') ? '' : last.replacement;
}
