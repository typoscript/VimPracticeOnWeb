import { expect, test } from '@playwright/test';
import { openApp, openLesson, pressKeys, toPlaywrightKey } from './helpers';

/**
 * 최근 Neovim 에 맞춘 엔진 동작이 실제 화면에서도 그대로 보이는지 검사합니다.
 * (줄 끝 다음 칸 커서, 매크로 실행 취소, 변경 목록·따옴표 객체·매크로 레지스터를 쓰는 레슨, 휴대폰 폭 헤더)
 */

/** 레슨 모범 답안(엔진 키 이름)을 누르고 클리어 배너를 기다립니다. */
async function solveLesson(page: import('@playwright/test').Page, id: number, keys: string[]): Promise<void> {
  await openLesson(page, id);
  await pressKeys(page, keys.map(toPlaywrightKey));
  await expect(page.getByTestId('mission-success-banner')).toBeVisible();
}

test('휴대폰 폭에서는 보조 버튼을 ⋯ 더보기로 접어 에디터가 첫 화면에 보인다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = await openApp(page);

  const more = page.getByTestId('toggle-more-actions-btn');
  await expect(more).toBeVisible();
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('open-lesson-modal-btn')).toBeVisible();
  await expect(page.getByTestId('open-cheatsheet-modal-btn')).toBeVisible();
  await expect(page.getByTestId('toggle-locale-btn')).toBeVisible();
  await expect(page.getByTestId('open-daily-modal-btn')).toBeHidden();
  await expect(page.getByTestId('open-analytics-modal-btn')).toBeHidden();

  // 에디터 첫 줄이 스크롤 없이 첫 화면 안에 있고, 가로로 넘치지 않습니다.
  const row = await page.getByTestId('editor-row-1').boundingBox();
  expect(row).not.toBeNull();
  expect((row?.y ?? 0) + (row?.height ?? 0)).toBeLessThan(844);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('open-daily-modal-btn')).toBeVisible();
  await expect(page.getByTestId('open-analytics-modal-btn')).toBeVisible();
  await more.click();
  await expect(page.getByTestId('open-daily-modal-btn')).toBeHidden();
  expect(errors).toEqual([]);
});

test('비주얼 v$ 는 줄 끝 다음 칸까지 고르고, Esc 뒤 커서는 마지막 글자로 돌아온다', async ({ page }) => {
  await openApp(page);
  const row = page.getByTestId('editor-row-1'); // "Welcome to Vim Lesson 1!" (24 글자)

  await pressKeys(page, ['v', '$']);
  await expect(page.getByTestId('status-mode')).toContainText('VISUAL');
  // 글자 24개가 모두 선택되고, 커서는 그 뒤 칸(줄바꿈 자리)에 따로 그려집니다.
  await expect(row.getByTestId('visual-selected-char')).toHaveCount(24);
  await expect(row.getByTestId('vim-cursor')).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('status-mode')).toContainText('NORMAL');
  await expect(page.getByTestId('status-cursor-pos')).toHaveText('1:24');
});

test('공백만 있는 줄의 :> 뒤 커서는 줄 끝 다음 칸에 서고, 다음 키는 마지막 글자에서 동작한다', async ({ page }) => {
  const errors = await openApp(page);
  const row = page.getByTestId('editor-row-2');

  await page.keyboard.press('o');
  await page.keyboard.type('  ');
  await page.keyboard.press('Escape');
  await page.keyboard.press(':');
  await page.keyboard.type('>');
  await page.keyboard.press('Enter');
  // sw=2 라 공백 4개가 되고, Vim 처럼 커서는 첫 비공백 자리 = 줄 끝 다음 칸(5번째 칸)입니다.
  await expect(page.getByTestId('status-cursor-pos')).toHaveText('2:5');
  await expect(row.getByTestId('vim-cursor')).toHaveCount(1);

  // x 는 먼저 마지막 글자(4번째 공백)로 돌아와 그 공백을 지우므로, 줄은 공백 3개가 됩니다.
  await page.keyboard.press('x');
  await expect(page.getByTestId('status-cursor-pos')).toHaveText('2:3');
  await page.keyboard.press('0');
  await page.keyboard.press('$');
  await expect(page.getByTestId('status-cursor-pos')).toHaveText('2:3');
  expect(errors).toEqual([]);
});

test('레슨 53: 매크로로 목록을 만든 뒤 u 한 번은 마지막 3@@ 실행 전체를 되돌린다', async ({ page }) => {
  const errors = await openApp(page);
  await solveLesson(page, 53, ['q', 'a', 'I', '-', ' ', '[', ' ', ']', ' ', 'Escape', 'j', 'q', '@', 'a', '3', '@', '@']);
  await expect(page.getByTestId('editor-row-5')).toContainText('- [ ] bump version');

  await page.keyboard.press('u');
  await expect(page.getByTestId('editor-row-1')).toContainText('- [ ] fix login bug');
  await expect(page.getByTestId('editor-row-2')).toContainText('- [ ] update README');
  for (const [n, text] of [[3, 'add unit tests'], [4, 'refactor parser'], [5, 'bump version']] as const) {
    await expect(page.getByTestId(`editor-row-${n}`)).toContainText(text);
    await expect(page.getByTestId(`editor-row-${n}`)).not.toContainText('- [ ]');
  }
  expect(errors).toEqual([]);
});

test('레슨 37: g; 로 변경 위치를 따라가 고치는 모범 풀이로 클리어한다', async ({ page }) => {
  const errors = await openApp(page);
  await solveLesson(page, 37, ['g', ';', 'r', '1', '2', 'g', ';', '.']);
  await expect(page.getByTestId('editor-row-1')).toContainText('val1 = 1;');
  await expect(page.getByTestId('editor-row-2')).toContainText('val2 = 1;');
  expect(errors).toEqual([]);
});

test('레슨 66: "ap 로 붙인 매크로의 ESC 는 ^[ 로 보이고, 고쳐서 다시 쓴 매크로로 클리어한다', async ({ page }) => {
  const errors = await openApp(page);
  await openLesson(page, 66);
  await pressKeys(page, ['"', 'a', 'p']);
  const special = page.getByTestId('editor-row-2').locator('.special-key-char');
  await expect(special).toHaveCount(1);
  await expect(special).toHaveText('^[');

  await pressKeys(page, ['0', 'f', ',', 'r', ';', '0', '"', 'a', 'y', '$', 'j', '@', 'a', '2', '@', '@']);
  await expect(page.getByTestId('mission-success-banner')).toBeVisible();
  await expect(page.getByTestId('editor-row-5')).toContainText('const c = 3;');
  expect(errors).toEqual([]);
});

test('레슨 70: ya" 와 jk 매핑을 쓰는 모범 풀이로 클리어한다', async ({ page }) => {
  const errors = await openApp(page);
  await solveLesson(
    page,
    70,
    [
      ':', 'i', 'm', 'a', 'p', ' ', 'j', 'k', ' ', '<', 'E', 's', 'c', '>', 'Enter',
      ':', 'n', 'm', 'a', 'p', ' ', '<', 'l', 'e', 'a', 'd', 'e', 'r', '>', 'd', ' ', '"', '_', 'd', 'Enter',
      'y', 'a', '"', 'j', ' ', 'd', 'd', '$', 'p', 'A', ';', 'j', 'k',
    ]
  );
  await expect(page.getByTestId('editor-row-2')).toContainText('const backup = "AUTH_BEARER_SECRET";');
  expect(errors).toEqual([]);
});
