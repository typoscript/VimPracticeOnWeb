/// <reference types="vitest/config" />
import { configDefaults } from 'vitest/config';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Vite/Rollup 프로덕션 번들의 엔진 청크 계층 정의 (하위 → 상위 단방향 비순환).
 * 어떤 계층도 자신보다 뒤(상위) 계층의 파일을 import 하지 않습니다.
 */
export const ENGINE_CHUNK_LAYERS: ReadonlyArray<{ name: string; files: readonly string[] }> = [
  {
    name: 'vim-engine-data',
    files: ['spellData.ts', 'helpData.ts', 'messagesEn.ts', 'wildmenuCatalog.ts'],
  },
  {
    name: 'vim-engine-core',
    files: [
      'config.ts',
      'types.ts',
      'messages.ts',
      'cursor.ts',
      'virtualColumn.ts',
      'visualBlockColumns.ts',
      'joinComments.ts',
      'vimRegex.ts',
      'operators.ts',
      'undoHistory.ts',
      'undoTreeEngine.ts',
      'digraphs.ts',
      'registerText.ts',
      'registerDisplay.ts',
      'invariants.ts',
      'bracketMatch.ts',
      'wordMotion.ts',
      'vfs.ts',
      'setOptionsCore.ts',
      'windowTreeLayout.ts',
      'windowTree.ts',
      'bufferLocalState.ts',
      // 변경 목록(g; g, :changes)·'. 마크 (Vim changed_common)와 마크 조정(mark_adjust, markAdjust.ts) — 코어 파일만 import
      'lineDiff.ts',
      'changelist.ts',
      'markAdjust.ts',
      // 입력 모드에서 친 Tab 의 기록 (`".`·Ctrl-a, 변경 목록의 반복 입력 묶음)
      'insertTabSpans.ts',
      // `=` 의 C 들여쓰기 (다른 엔진 파일을 import 하지 않는 순수 로직)
      'cindentScan.ts',
      'cindentRules.ts',
      'cindent.ts',
      // `=` 의 JS/TS 파일타입 들여쓰기 (runtime/indent/{javascript,typescript}.vim 포팅, cindent 만 import)
      'jsIndentSyntax.ts',
      'tsIndent.ts',
      'jsIndent.ts',
      'filetypeIndent.ts',
      // Replace·Virtual Replace 모드(R gR gr) 편집 로직 (코어 파일만 import)
      'replaceMode.ts',
      // 닫힌 폴드 위 j/k·dd/yy, 폴드 요약, 줄 변경에 맞춘 폴드 이동 (operators 만 import)
      'foldLines.ts',
    ],
  },
  {
    // Vim script 인터프리터(표현식 평가·내장 함수·:function/:let/:if 실행)는 코어 다음 계층으로 분리합니다
    name: 'vim-engine-script',
    files: [
      'vimscriptValues.ts',
      'vimscriptEditorBuiltins.ts',
      'vimscriptBuiltinsExtra.ts',
      'vimscriptBuiltinsText.ts',
      'vimscriptBuiltinsCollections.ts',
      'vimscriptBuiltins.ts',
      'vimscriptLexer.ts',
      'vimscriptEval.ts',
      'vimscriptFunctions.ts',
      'vimscriptStatements.ts',
      'vimscriptEngine.ts',
      'expressionParser.ts',
    ],
  },
  {
    name: 'vim-engine-services',
    files: [
      'syntaxEngine.ts',
      'ftpluginEngine.ts',
      'setOptionAssigners.ts',
      'setEngine.ts',
      'registers.ts',
      'blockPut.ts',
      'bufferEngine.ts',
      'bufferLifecycle.ts',
      'tabEngine.ts',
      'splitWindowCore.ts',
      'splitWindow.ts',
      'sessionEngine.ts',
      'argEngine.ts',
      'errorformat.ts',
      'errorListCore.ts',
      'quickfixEngine.ts',
      'locationListEngine.ts',
      'keymapEngine.ts',
      'abbrevEngine.ts',
      'userCommandEngine.ts',
      'sourceEngine.ts',
      'autocmdEngine.ts',
      'completion.ts',
      'helpEngine.ts',
      // 키 처리 뒤 curswant(기억한 열) 규칙 (setEngine 만 더 import)
      'curswant.ts',
      // 주석 토글(gcc gc)·commentstring (setEngine·ftplugin·syntax 만 import)
      'commentEngine.ts',
      // 폴드 감지(foldexpr 는 Vim script)와 열기·닫기 명령 (편집 계층에서 내림)
      'foldingDetection.ts',
      'foldCommands.ts',
    ],
  },
  {
    name: 'vim-engine-editing',
    files: [
      'motions.ts',
      'findChar.ts',
      'search.ts',
      'visual.ts',
      'visualUtilities.ts',
      // 문자·줄 단위 비주얼 I / A (v_visop → op_insert)
      'visualInsert.ts',
      'marks.ts',
      'advancedMotions.ts',
      'tagEngine.ts',
      'gotoFileEngine.ts',
      'viewport.ts',
      'dialEngine.ts',
      'abolishEngine.ts',
      'autopairsEngine.ts',
      'snippetEngine.ts',
      'numberOperators.ts',
      'lineOperators.ts',
      'vimPosition.ts',
      'sentenceVim.ts',
      'quoteTextObject.ts',
      'wordObjectCount.ts',
      'textObjectsExtended.ts',
      'visualParagraph.ts',
      'treesitterTextObjects.ts',
      'miniAiTextObjects.ts',
      'miniMoveEngine.ts',
      'tagTextObject.ts',
      'textObjects.ts',
      'extraMotions.ts',
      'operatorMotion.ts',
      'operatorWordMotion.ts',
      'markOperator.ts',
      'formatEngine.ts',
      'folding.ts',
      'engineHelpers.ts',
      'surroundEngine.ts',
      // 비주얼 연산 `.` 반복의 영역 재선택 (모드 디스패처에서 내림)
      'visualRedo.ts',
    ],
  },
  {
    name: 'vim-engine-neovim',
    files: [
      'diffEngine.ts',
      'gitSignsEngine.ts',
      'gitFugitiveEngine.ts',
      'gitConflictEngine.ts',
      'dapEngine.ts',
      'dapTrace.ts',
      'oilEngine.ts',
      'neotreeEngine.ts',
      'neotreeTree.ts',
      'neotreePrompts.ts',
      'harpoonEngine.ts',
      'yankRingEngine.ts',
      'spectreEngine.ts',
      'troubleEngine.ts',
      'lspEngine.ts',
      'lspRefactorEngine.ts',
      'cmpEngine.ts',
      'flashJumpEngine.ts',
      'multiCursorEngine.ts',
      'treesjEngine.ts',
      'testRunnerEngine.ts',
      'luaEngine.ts',
      'luaValues.ts',
      'luaRuntime.ts',
      'fuzzyFinder.ts',
    ],
  },
  {
    name: 'vim-engine-ex',
    files: [
      'netrwEngine.ts',
      'spellEngine.ts',
      'cmdlineWindow.ts',
      'exSubstitute.ts',
      'exSubstituteReplace.ts',
      'exSubstituteConfirm.ts',
      'exSubstitutePreview.ts',
      'exRange.ts',
      'exLineFormatOps.ts',
      'exRangeOps.ts',
      'shellBuiltins.ts',
      'shellStreamFilters.ts',
      'shellEngine.ts',
      'terminalEngine.ts',
      'exBufferOps.ts',
      'exWorkspaceCommands.ts',
      'exBatchAndUndoCommands.ts',
      'exQuickfixCommands.ts',
      'exListAndToolCommands.ts',
      'commandLine.ts',
      // 명령줄 편집·와일드메뉴와, Ex 실행기를 쓰는 노멀 모드 명령 묶음(Ctrl-w, 매크로·`.`, 뷰포트·점프)
      'cmdlineEdit.ts',
      'wildmenu.ts',
      'ctrlWCommands.ts',
      'normalMacroAndDot.ts',
      'normalViewportNav.ts',
    ],
  },
];

const ENGINE_FILE_TO_CHUNK = new Map<string, string>(
  ENGINE_CHUNK_LAYERS.flatMap((layer) => layer.files.map((file) => [file, layer.name] as const))
);

/**
 * Vite/Rollup 프로덕션 번들의 청크 분리 규칙.
 * 대용량 정적 데이터('vim-engine-data'), 순수 코어('vim-engine-core'),
 * 작업공간/옵션 서비스('vim-engine-services'), 모션·편집·텍스트 객체('vim-engine-editing'),
 * 모던 Neovim 확장('vim-engine-neovim'), Ex·셸 명령('vim-engine-ex'),
 * 최상위 모드 디스패처('vim-engine')를 순환 참조 없이 160 kB 미만의 청크로 분리합니다.
 */
/** `app-panels` 청크로 묶는 첫 화면 보조 패널 컴포넌트 폴더 */
export const APP_PANEL_DIRS: readonly string[] = [
  'RegisterInspector',
  'ActionTimelinePanel',
  'ViewPanelsDropdown',
  'VirtualKeyboard',
  'QuickfixPanel',
  'DiffViewer',
  'Keycaster',
];

export function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/');
  if (/node_modules\/(react|react-dom|scheduler)\//.test(normalized)) return 'react-vendor';

  const engineMatch = normalized.match(/\/src\/vim-engine\/([^/]+\.ts)$/);
  if (engineMatch) {
    return ENGINE_FILE_TO_CHUNK.get(engineMatch[1]) ?? 'vim-engine';
  }
  if (normalized.includes('/src/vim-engine/')) return 'vim-engine';

  // 영어 사전은 UI 사전(i18n-en-ui)과 레슨/콘텐츠 사전(i18n-en-content)으로 분리해 300 kB 상한 여유를 유지합니다
  if (/\/src\/i18n\/en\.ts$/.test(normalized)) return 'i18n-en-ui';
  if (/\/src\/i18n\/enContent\.ts$/.test(normalized)) return 'i18n-en-content';
  // 레슨 번역 본문은 둘로 나눠 각 청크가 300 kB 상한에서 충분히 떨어지게 합니다
  if (/\/src\/i18n\/enContentLessons1to79\.ts$/.test(normalized)) return 'i18n-en-content-1';
  if (/\/src\/i18n\/enContentLessons80Plus\.ts$/.test(normalized)) return 'i18n-en-content-2';
  // 레슨 커리큘럼 데이터는 앱 로직과 별도 캐시 청크로 분리합니다
  if (/\/src\/data\/missions(?:\/.*)?\.ts$/.test(normalized)) return 'curriculum';
  // 첫 화면 보조 패널(레지스터 인스펙터·액션 타임라인·패널 메뉴·가상 키보드·퀵픽스·Diff)은 앱 셸과 따로 캐시합니다
  if (APP_PANEL_DIRS.some((dir) => normalized.includes(`/src/components/${dir}/`))) return 'app-panels';
  // 실무 캡스톤 프로젝트 데이터(멀티파일 VFS·테스트 명세)는 레슨과 따로 캐시합니다
  if (/\/src\/data\/capstoneProjects\.ts$/.test(normalized)) return 'capstone-data';
  return undefined;
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  // 프로덕션 빌드(GitHub Pages 배포) 시 '/VimPracticeOnWeb/', 로컬 개발/테스트 시에는 '/' 사용
  base: mode === 'production' ? '/VimPracticeOnWeb/' : '/',
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        // React·엔진 계층별 서브청크·커리큘럼·영문 사전을 장기 캐시용 청크로 분리합니다.
        // Vite 8(Rolldown)은 그룹이 의존 모듈까지 끌어오는 것이 기본이라, 엔진 파일이 이를 import 하는
        // app-panels 로 빨려 들어가지 않도록 includeDependenciesRecursively 를 끕니다.
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [{ name: (id: string) => resolveManualChunk(id) ?? null }],
        },
      },
    },
  },
  test: {
    globals: true,
    // 에이전트 작업용 git worktree(.claude/worktrees)의 복사본 테스트를 함께 줍지 않게 합니다.
    exclude: [...configDefaults.exclude, '.claude/**'],
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
    // 바쁜 CI 에서도 지연 로딩 화면을 기다릴 수 있게 (setup.ts 의 asyncUtilTimeout 5초보다 길게)
    testTimeout: 15000,
  },
}));
