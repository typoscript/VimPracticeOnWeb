/**
 * 입력 모드에서 친 Tab 키의 기록.
 *
 * Vim 은 마지막 입력(`".`, i_CTRL-A, i_CTRL-@, `[count]i…<Esc>` 의 반복)을 친 키 그대로 남깁니다. 'expandtab' 으로 공백이 된
 * Tab 도 `".` 에는 Tab 이고, Ctrl-a 로 다시 넣을 때 새 자리에서 다시 ins_tab 을 거쳐 그 열에 맞는 폭의 공백이 됩니다.
 * (Ctrl-v Tab 으로 넣은 Tab 은 마지막 입력에 Ctrl-v 와 함께 남아 Ctrl-a 도 Tab 글자 그대로 넣습니다.)
 * 엔진은 currentInsertText 에 넣은 글자(공백)를 모으므로, Tab 이 만든 공백 구간을 `currentInsertTabs` 에 따로 적어 둡니다.
 */
import type { VimEditorState } from './types';
import { getOptions } from './setOptionsCore';
import { displayCharWidth, tabstopOf } from './virtualColumn';
import { lineDisplayWidth } from './visualBlockColumns';

type TabSpan = { at: number; len: number };

/** 지금 currentInsertText 끝(`startLen`)에 `len` 칸의 공백으로 들어간 Tab 하나를 기록합니다 (BS 로 지워진 옛 기록은 버림). */
export function withTabSpan(state: VimEditorState, startLen: number, len: number): VimEditorState['currentInsertTabs'] {
  return appendTabSpans(state, startLen, len > 0 ? [{ at: 0, len }] : []);
}

/** 친 것처럼 넣은 글자의 Tab 기록을 currentInsertText 의 `base` 위치 뒤에 덧붙입니다. */
export function appendTabSpans(state: VimEditorState, base: number, spans: readonly TabSpan[]): VimEditorState['currentInsertTabs'] {
  if (spans.length === 0) return state.currentInsertTabs;
  const kept = (state.currentInsertTabs ?? []).filter((s) => s.at + s.len <= base);
  return [...kept, ...spans.map((s) => ({ at: base + s.at, len: s.len }))];
}

/**
 * 넣은 글자에서 Tab 이 만든 공백 구간을 다시 Tab 으로 바꿔 친 키 모양으로 돌립니다.
 * `tabs` 는 결과에서 친 Tab 의 자리입니다 (Ctrl-v Tab 처럼 글자 그대로 넣은 Tab 은 빠짐).
 */
export function typedInsertText(text: string, spans: readonly TabSpan[] | undefined): { text: string; tabs: number[] } {
  if (!spans || spans.length === 0) return { text, tabs: [] };
  let out = '';
  let pos = 0;
  const tabs: number[] = [];
  for (const s of [...spans].sort((a, b) => a.at - b.at)) {
    if (s.at < pos || s.at + s.len > text.length || !/^ +$/.test(text.slice(s.at, s.at + s.len))) continue;
    out += text.slice(pos, s.at);
    tabs.push(out.length);
    out += '\t';
    pos = s.at + s.len;
  }
  return { text: out + text.slice(pos), tabs };
}

/**
 * 입력을 끝낼 때 남길 마지막 입력 (`".` 의 글자와 Ctrl-a 가 다시 칠 Tab 자리). 넣은 글자가 없으면 이전 값을 그대로 둡니다.
 * Vim 의 마지막 입력은 친 키(redo 버퍼의 입력 부분)이므로, BS·Ctrl-w 처럼 글자가 아닌 키가 섞였으면 그 키들도
 * `lastInsertKeys` 로 남겨 Ctrl-a / Ctrl-@ 가 다시 칩니다 (`Afoo<C-w><Esc>` 뒤 `Iz<C-a>` 는 z 까지 지움).
 */
export function lastInsertFields(
  state: VimEditorState,
  candidate?: string,
  keepTypedTabs = true
): Pick<VimEditorState, 'lastInsertedText' | 'lastInsertedTabs' | 'lastInsertKeys'> {
  const txt = candidate !== undefined ? candidate : state.currentInsertText;
  const typedKeys =
    keepTypedTabs && state.currentChangeKeys && state.insertKeysStart !== undefined ? state.currentChangeKeys.slice(state.insertKeysStart) : null;
  const withKeys = (fields: Pick<VimEditorState, 'lastInsertedText' | 'lastInsertedTabs'>) => ({
    ...fields,
    lastInsertKeys:
      typedKeys && typedKeys.some(isEditingKey) ? { keys: typedKeys, text: fields.lastInsertedText } : typedKeys && typedKeys.length > 0 ? undefined : state.lastInsertKeys,
  });
  if (!txt) {
    // 글자가 남지 않았어도 친 키가 있으면 그것이 마지막 입력입니다
    if (typedKeys && typedKeys.some(isEditingKey)) return withKeys({ lastInsertedText: '', lastInsertedTabs: undefined });
    return { lastInsertedText: state.lastInsertedText, lastInsertedTabs: state.lastInsertedTabs, lastInsertKeys: state.lastInsertKeys };
  }
  if (!keepTypedTabs) return { lastInsertedText: txt, lastInsertedTabs: undefined, lastInsertKeys: undefined };
  const typed = typedInsertText(txt, state.currentInsertTabs);
  return withKeys({ lastInsertedText: typed.text, lastInsertedTabs: typed.tabs.length > 0 ? typed.tabs : undefined });
}

/** 글자를 넣는 대신 지우거나 움직이는 입력 키 (마지막 입력을 글자로만 다시 넣으면 결과가 달라지는 키) */
function isEditingKey(key: string): boolean {
  return key.length > 1 && key !== 'Tab' && key !== 'Enter' && key !== 'Ctrl-v' && key !== 'Ctrl-a' && key !== 'Ctrl-@';
}

/** Ctrl-a / Ctrl-@ 가 글자 대신 다시 칠 키 (마지막 입력 글자가 그때 남긴 것과 같을 때만) */
export function lastInsertReplayKeys(state: VimEditorState): readonly string[] | null {
  const saved = state.lastInsertKeys;
  if (!saved || saved.text !== (state.lastInsertedText ?? '')) return null;
  return saved.keys.filter((k) => k !== 'Ctrl-a' && k !== 'Ctrl-@' && k !== 'Escape');
}

/**
 * 친 것처럼 넣는 글자(i_CTRL-R, i_CTRL-A)의 Tab 을 'expandtab' 이면 다음 'softtabstop'/'tabstop' 까지의 공백으로 바꿉니다 (Vim ins_tab).
 * `onlyAt` 이 있으면 그 자리의 Tab 만 바꿉니다. 돌려주는 spans 는 결과 문자열 안에서 Tab 이 된 공백 구간입니다.
 */
export function expandTypedTabsWithSpans(
  state: VimEditorState,
  text: string,
  before: string,
  onlyAt?: readonly number[]
): { text: string; spans: TabSpan[] } {
  const opts = getOptions(state);
  if (opts.expandtab === false || !text.includes('\t') || (onlyAt && onlyAt.length === 0)) return { text, spans: [] };
  const ts = tabstopOf(state);
  const sts = opts.softtabstop ?? 0;
  const stop = Math.max(1, sts > 0 ? sts : sts < 0 ? opts.shiftwidth || ts : ts);
  let vcol = lineDisplayWidth(before, ts);
  let out = '';
  const spans: TabSpan[] = [];
  let i = 0;
  for (const ch of text) {
    if (ch === '\t' && (!onlyAt || onlyAt.includes(i))) {
      const n = stop - (vcol % stop);
      spans.push({ at: out.length, len: n });
      out += ' '.repeat(n);
      vcol += n;
    } else {
      out += ch;
      vcol = ch === '\n' ? 0 : vcol + displayCharWidth(ch, vcol, ts);
    }
    i += ch.length;
  }
  return { text: out, spans };
}
