import { expect, type Page } from '@playwright/test';

/** 앱을 열고 레슨 1 이 NORMAL 모드로 뜰 때까지 기다립니다. 페이지 오류·콘솔 오류를 모아 돌려줍니다. */
export async function openApp(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await page.goto('./');
  await expect(page.getByTestId('mission-title')).toContainText('1');
  await expect(page.getByTestId('status-mode')).toContainText('NORMAL');
  return errors;
}

/** Playwright 키 이름 그대로 차례로 누릅니다. */
export async function pressKeys(page: Page, keys: string[]): Promise<void> {
  for (const key of keys) await page.keyboard.press(key);
}

/** 레슨 `optimalKeys` 의 엔진 키 이름을 Playwright 키 이름으로 바꿉니다. */
export function toPlaywrightKey(key: string): string {
  if (key === ' ') return 'Space';
  const ctrl = key.match(/^Ctrl[-+](.)$/);
  if (ctrl) return `Control+${ctrl[1]}`;
  return key;
}

/** 레슨 고르기 창에서 레슨을 엽니다. */
export async function openLesson(page: Page, id: number): Promise<void> {
  await page.getByTestId('open-lesson-modal-btn').click();
  await page.getByTestId(`lesson-card-${id}`).click();
  await expect(page.getByTestId('mission-title')).toContainText(String(id));
  await expect(page.getByTestId('status-mode')).toContainText('NORMAL');
}
