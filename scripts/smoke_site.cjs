'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

async function serveLocal() {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const name = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.resolve(root, '.' + name);
    const type = types[path.extname(file)];
    if (path.dirname(file) !== root || !type) {
      response.writeHead(404).end();
      return;
    }
    try {
      const body = await fs.readFile(file);
      response.writeHead(200, { 'content-type': type }).end(body);
    } catch (error) {
      response.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, base: 'http://127.0.0.1:' + server.address().port + '/' };
}

async function main() {
  const url = process.env.FROZEN_ROOT_SMOKE_URL;
  const { server, base } = url ? { base: url } : await serveLocal();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.FROZEN_ROOT_CHROMIUM });
    const errors = [];
    const requestErrors = [];
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.on('pageerror', error => errors.push(error.message));
    page.on('response', response => {
      const responseUrl = new URL(response.url());
      const criticalAsset = /\.(css|js)$/.test(responseUrl.pathname);
      if (criticalAsset && responseUrl.origin === new URL(base).origin && !response.ok()) {
        requestErrors.push(response.status() + ' ' + response.url());
      }
    });
    const response = await page.goto(base, { waitUntil: 'domcontentloaded' });
    assert.ok(response?.ok(), 'The homepage must respond successfully');
    await page.locator('#page-overview').waitFor({ state: 'visible' });
    await page.locator('#overviewRecords .overview-record').first().waitFor();
    assert.equal(await page.locator('#overviewRecords .overview-record').count(), 4, 'The homepage should show four leagues');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(overflow, false, 'The dashboard should fit a narrow viewport');
    const doubleheader = await page.evaluate(() => {
      const first = { gamePk: '801', home: 'H', away: 'A' };
      const second = { gamePk: '802', home: 'H', away: 'A' };
      const slate = { date: '2026-06-14', games: [first, second] };
      const legacy = { date: slate.date, team: 'A', opponent: 'H', locked: true };
      const explicit = { ...legacy, gamePk: 802 };
      const select = window.FrozenRootData.officialMlbPick;
      return [
        select([legacy, explicit], first, slate)?.gamePk ?? null,
        select([legacy, explicit], second, slate)?.gamePk ?? null,
      ];
    });
    assert.deepEqual(doubleheader, [null, 802], 'The official pick must resolve to its specific doubleheader game');

    await page.locator('.mobile-nav a[href="#football"]').click();
    await page.locator('#page-football').waitFor({ state: 'visible' });
    await page.locator('#mobileMore summary').click();
    await page.locator('.mobile-nav a[href="#history"]').click();
    await page.locator('#page-history').waitFor({ state: 'visible' });
    const search = page.locator('#pickFilters input[name="team"]');
    await search.waitFor();
    const archivedGame = page.locator('#pickArchiveRows a[href^="#game/"]').first();
    await archivedGame.waitFor();
    const gameLink = await archivedGame.getAttribute('href');
    await search.fill('No Such Frozen Root Team');
    await page.waitForFunction(() => /0\s+(published|matching|picks)|no picks/i.test(
      document.getElementById('pickArchiveCount').textContent + ' ' +
      document.getElementById('pickArchiveRows').textContent,
    ));
    await search.clear();
    await page.goto(new URL(gameLink, base).href, { waitUntil: 'domcontentloaded' });
    await page.locator('#copyGameLink').waitFor();
    assert.match(await page.locator('#game-heading').innerText(), / at | vs\./i);
    await page.locator('#gameForecasts .matchup-scorecard').first().waitFor();
    await page.locator('#mobileMore summary').click();
    await page.locator('.mobile-nav a[href="#performance"]').click();
    await page.locator('#page-performance').waitFor({ state: 'visible' });
    await page.locator('#modelPerformance .model-performance-sport').first().waitFor();
    await page.locator('#modelPerformanceFilters select[name="league"]').selectOption('nfl');
    await page.locator('#modelPerformanceFilters select[name="season"]').selectOption('2026');
    await page.locator('#modelPerformanceFilters select[name="model"]').selectOption('v1');
    await page.waitForFunction(() => {
      const sections = document.querySelectorAll('#modelPerformance .model-performance-sport');
      return sections.length === 1 && /original scoring model/i.test(sections[0].textContent);
    });
    await page.locator('#modelPerformanceFilters select[name="season"]').selectOption('2024');
    await page.locator('#modelPerformance caption').filter({
      hasText: /24 hours before game time · \d+ common games/i,
    }).waitFor();
    const advancedLeagues = await page.evaluate(async () => {
      const names = ['mlb', 'nfl', 'nba', 'nhl'];
      return (await Promise.all(names.map(async sport => {
        const response = await fetch('./model-performance-advanced-' + sport + '.json');
        return response.ok && (await response.json()).schemaVersion === 1 ? sport : null;
      }))).filter(Boolean);
    });
    if (advancedLeagues.length) {
      await page.locator('#modelPerformanceFilters select[name="season"]').selectOption('');
      await page.locator('#modelPerformanceFilters select[name="model"]').selectOption('');
      await page.locator('#modelPerformanceFilters select[name="dataset"]').selectOption('advanced');
      for (const sport of advancedLeagues) {
        await page.locator('#modelPerformanceFilters select[name="league"]').selectOption(sport);
        await page.locator('#modelPerformance caption').filter({ hasText: /24 hours before game time/i }).first().waitFor();
      }
    }
    await page.locator('#mobileMore summary').click();
    await page.locator('.mobile-nav a[href="#status"]').click();
    await page.locator('#publicFeedStatus article').first().waitFor();
    assert.equal(await page.locator('#publicFeedStatus article').count(), 4);
    await page.locator('#mobileMore summary').click();
    await page.locator('.mobile-nav a[href="#control"]').click();
    assert.equal(await page.locator('#release-31-title').innerText(), 'Frozen Root 3.1');
    await page.locator('#mobileMore summary').click();
    await page.locator('.mobile-nav a[href="#method"]').click();
    await page.locator('#page-method').waitFor({ state: 'visible' });
    assert.match(await page.locator('#page-method').innerText(), /prediction|forecast/i);
    assert.deepEqual(requestErrors, [], 'Main site scripts and styles should load');
    assert.deepEqual(errors, [], 'The site should not throw uncaught browser errors');
    console.log('Frozen Root browser smoke test passed.');
  } finally {
    await browser?.close();
    server?.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
