// 截取切割页与归属页的可视截图，供人工核对画布与布局。
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => existsSync(p));
const browser = await chromium.launch({ executablePath: EDGE, headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
await page.goto('http://127.0.0.1:4173/', { waitUntil: 'networkidle' });
await page.click('#demo-btn');
await page.waitForFunction(() => {
  const t = document.querySelector('[data-tab="segment"]');
  return t && !t.disabled && document.querySelectorAll('#segment-stats .stat').length >= 5;
}, { timeout: 60000 });
await page.waitForTimeout(1000);
await page.screenshot({ path: resolve(root, 'test-fixtures/shot-segment.png') });
await page.click('[data-tab="assign"]');
await page.waitForTimeout(800);
await page.screenshot({ path: resolve(root, 'test-fixtures/shot-assign.png') });
// 手机宽度
await page.setViewportSize({ width: 420, height: 900 });
await page.waitForTimeout(400);
await page.screenshot({ path: resolve(root, 'test-fixtures/shot-assign-mobile.png'), fullPage: true });
await page.click('[data-tab="report"]');
await page.waitForTimeout(500);
await page.screenshot({ path: resolve(root, 'test-fixtures/shot-report-mobile.png'), fullPage: true });
await browser.close();
console.log('shots saved');
