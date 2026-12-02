// 浏览器端到端冒烟：用本机 Edge（Playwright Core 驱动）打开生产构建，
// 点击“内置合成示例”，验证 AudioWorklet 检测 + Web Worker 归属 + 四个面板渲染，
// 再用文件输入上传一个真实语料 WAV 走完整导入链路，最后截图。
// 用法：先启动 `npx vite preview --port 4173`，再 `node scripts/browser-smoke.mjs`。
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => existsSync(p));
const URL = process.env.SMOKE_URL ?? 'http://127.0.0.1:4173/';
const SHOT = resolve(root, 'test-fixtures/browser-smoke.png');

const errors = [];
const consoleErrors = [];
const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox', '--use-fake-ui-for-media-stream'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300)); });

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name} ${extra}`);
  if (!cond) failures++;
};

try {
  await page.goto(URL, { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForSelector('#demo-btn', { timeout: 10000 });
  check('首页标题与四块标签', (await page.title()).includes('琵琶轮指教练'));
  check('四个标签存在', await page.locator('.tab').count() === 4);

  // 点击内置示例
  await page.click('#demo-btn');
  // 等待分析完成：segment 标签启用且统计渲染
  await page.waitForFunction(() => {
    const t = document.querySelector('[data-tab="segment"]');
    return t && !t.disabled && document.querySelectorAll('#segment-stats .stat').length >= 5;
  }, { timeout: 60000 });
  await page.waitForTimeout(800); // 等图表绘制与切换

  const badge = await page.textContent('#engine-badge');
  check('检测链路徽章为 AudioWorklet', badge?.includes('AudioWorklet ✓') ?? false, `(badge=${badge})`);
  const segStats = await page.locator('#segment-stats .stat').count();
  check('切割页统计卡片渲染', segStats >= 5, `(${segStats})`);
  const tableRows = await page.locator('#onset-table tbody tr').count();
  check('弹奏点表格行数 > 50', tableRows > 50, `(${tableRows})`);

  // 切到归属页
  await page.click('[data-tab="assign"]');
  await page.waitForTimeout(500);
  const chips = await page.locator('#sequence-strip .chip[data-id]').count();
  check('顺序链色块数 > 50', chips > 50, `(${chips})`);
  const gapChips = await page.locator('#sequence-strip .chip.gap').count();
  check('顺序链含漏指缺口块', gapChips >= 1, `(${gapChips})`);
  const runCards = await page.locator('.run-card').count();
  check('两段轮指卡片（示例含换弦）', runCards === 2, `(${runCards})`);
  // 泳道画布非空白
  const laneBlank = await page.evaluate(() => {
    const c = document.querySelector('#lane-canvas');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let nonBg = 0;
    for (let i = 0; i < d.length; i += 16) if (d[i] > 40 || d[i + 1] > 40 || d[i + 2] > 40) nonBg++;
    return nonBg < 200;
  });
  check('五指泳道画布已绘制', !laneBlank);

  // 切到报告页
  await page.click('[data-tab="report"]');
  await page.waitForTimeout(500);
  const fingerCards = await page.locator('.finger-card').count();
  check('五张手指报告卡', fingerCards === 5, `(${fingerCards})`);
  const summaryParas = await page.locator('#report-summaries p').count();
  check('报告结论段落 ≥ 5', summaryParas >= 5, `(${summaryParas})`);
  const gapItems = await page.locator('#gap-list li').count();
  check('漏指清单非空', gapItems >= 1, `(${gapItems})`);
  const bndItems = await page.locator('#boundary-list li').count();
  check('换弦边界清单 1 条', bndItems === 1, `(${bndItems})`);
  const tempoBlank = await page.evaluate(() => {
    const c = document.querySelector('#tempo-canvas');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let ink = 0;
    for (let i = 0; i < d.length; i += 8) if (d[i] > 120 && d[i + 1] > 90) ink++;
    return ink < 50;
  });
  check('速度曲线画布已绘制', !tempoBlank);
  const footer = await page.textContent('#footer-timing');
  check('Worker 耗时显示', /Worker 耗时/.test(footer ?? ''), `(${footer})`);

  await page.screenshot({ path: SHOT, fullPage: true });
  console.log(`  截图已保存 ${SHOT}`);

  // 上传真实语料 WAV（slow120，无漏指，30 下）走文件链路
  const wav = resolve(root, 'test-fixtures/corpus/test/test-slow120-noMissing.wav');
  if (existsSync(wav)) {
    await page.click('[data-tab="import"]');
    await page.setInputFiles('#file-input', wav);
    await page.waitForFunction(() => {
      const t = document.querySelector('[data-tab="segment"]');
      return t && !t.disabled && document.querySelectorAll('#onset-table tbody tr').length >= 20;
    }, { timeout: 60000 });
    await page.waitForTimeout(500);
    const rows2 = await page.locator('#onset-table tbody tr').count();
    const badge2 = await page.textContent('#engine-badge');
    check('上传 WAV 后 Worklet 检测成功', badge2?.includes('AudioWorklet ✓') ?? false, `(rows=${rows2}, badge=${badge2})`);
    await page.click('[data-tab="report"]');
    await page.waitForTimeout(400);
    const cards2 = await page.locator('.finger-card').count();
    check('上传文件报告渲染 5 卡', cards2 === 5);
    await page.screenshot({ path: resolve(root, 'test-fixtures/browser-smoke-upload.png'), fullPage: true });
  } else {
    console.log('  [SKIP] 语料 WAV 不存在，跳过上传测试');
  }

  // 回到示例报告页截一张主图
  await page.click('[data-tab="report"]');
  await page.waitForTimeout(300);
} catch (e) {
  failures++;
  console.error('冒烟脚本异常:', e);
  await page.screenshot({ path: resolve(root, 'test-fixtures/browser-smoke-error.png'), fullPage: true }).catch(() => {});
} finally {
  console.log('\n页面错误:', errors.length ? errors : '无');
  console.log('控制台 error:', consoleErrors.length ? consoleErrors.slice(0, 8) : '无');
  await browser.close();
}

if (errors.length) failures += errors.length;
if (consoleErrors.some((t) => !/favicon|Failed to load resource/i.test(t))) failures += 1;
console.log(`\n浏览器冒烟结果: ${failures === 0 ? '全部通过 ✅' : `有 ${failures} 个问题 ❌`}`);
process.exit(failures === 0 ? 0 : 1);
