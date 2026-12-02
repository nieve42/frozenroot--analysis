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

async function stageMatchups(page) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', dateStyle: 'short' }).format(new Date());
  const game = { id: 'layout-fixture', dateUTC: day + 'T19:00:00Z', away: 'Boston Celtics', home: 'Los Angeles Lakers',
    awayTeamId: '2', homeTeamId: '13', status: 'In Progress', awayScore: 52, homeScore: 49 };
  const scheduled = { ...game, id: 'unpredicted-fixture', status: 'Scheduled', awayScore: null, homeScore: null,
    away: 'Portland Trail Blazers', home: 'Phoenix Suns', awayTeamId: '22', homeTeamId: '21' };
  const schedule = { date: day, generatedAt: game.dateUTC, games: [game, scheduled] };
  const pick = { id: 'layout-pick', gameId: game.id, date: day, dateUTC: game.dateUTC, team: game.away,
    opponent: game.home, home: game.home, away: game.away, status: 'pending', locked: true,
    projectedScore: { teamPoints: 116, opponentPoints: 109 } };
  const earlier = days => new Date(Date.parse(day + 'T18:00:00Z') - days * 86400000).toISOString();
  const past = (team, offset) => Array.from({ length: 3 }, (_, i) => {
    const start = earlier(i + offset);
    return { id: team + i, gameId: team + i, date: start.slice(0, 10), dateUTC: start, team, opponent: 'Verified opponent',
      status: i % 2 === 0 ? 'win' : 'loss', resultVerifiedAt: new Date(Date.parse(start) + 10800000).toISOString(),
      automated: true, locked: true, modelVersion: 'ensemble-v2', winProbability: .58,
      actualScore: { teamPoints: i % 2 === 0 ? 110 : 95, opponentPoints: 100 } };
  });
  const teamHistory = [past(game.away, 2), past(game.home, 3)];
  const recent = history => history.map(pick => ({ gameId: pick.gameId, start: pick.dateUTC, opponent: pick.opponent,
    scored: pick.actualScore.teamPoints, allowed: pick.actualScore.opponentPoints }));
  const automatic = { picks: [{ ...pick, automated: true, winProbability: .68,
    explanation: { factors: [{ feature: 'Offensive efficiency', contribution: -.2 }] },
    teamComparison: { recordedAt: earlier(1), source: 'Verified box scores fixture',
      away: { team: game.away, recent: recent(teamHistory[0]) },
      home: { team: game.home, recent: recent(teamHistory[1]) },
      metrics: { offRating: { away: 111, home: 104, games: 3 } } } },
    ...teamHistory.flat(), ...past(scheduled.away, 3), ...past(scheduled.home, 4)] };
  const official = { picks: [{ ...pick, id: 'layout-official', analysis: 'Verified fixture for UI testing' }] };
  const files = { 'nba-schedule.json': schedule, 'auto-nba-picks.json': automatic, 'nba-picks.json': official };
  await Promise.all(Object.entries({ ...files, 'snapshot-nba.json': { sport: 'nba', schemaVersion: 1, files } })
    .map(([file, json]) => page.route('**/' + file, route => route.fulfill({ json }))));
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
    await stageMatchups(page);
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

    assert.equal(await page.locator('#overviewCalendar button').count(), 7);
    await page.locator('#overviewPrevWeek').click();
    assert.equal(await page.locator('#overviewGameView').inputValue(), 'date');
    await page.locator('#overviewNextWeek').click();
    assert.equal(await page.locator('#overviewGameView').inputValue(), 'today');
    await page.locator('.slate-settings summary').click();
    await page.locator('#overviewLeague').selectOption('nba');
    await page.locator('.slate-settings summary').click();
    const featured = page.locator('#overviewFeature a');
    await featured.waitFor();
    assert.match(await featured.innerText(), /Boston Celtics/);
    assert.match(await page.locator('#overviewSlateCount').innerText(), /2 games/);
    await page.setViewportSize({ width: 1440, height: 1000 });
    assert.equal(await page.locator('.slate-layout').evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length), 2);
    assert.equal(await page.locator('.frost-dock').isVisible(), false);
    await featured.locator('.team-mark').first().click();
    await page.locator('#matchup-forecast-0 .breakdown-factors').waitFor();
    const matchup = page.locator('#matchup-forecast-0');
    for (const text of ['68%', '32%', '116 – 109', '52 – 49', 'Offensive efficiency', 'Player availability']) {
      assert.ok((await matchup.innerText()).includes(text), text);
    }
    await matchup.locator('.matchup-donut').waitFor();
    const teamCompare = page.locator('#gameTeamComparison');
    await teamCompare.locator('.team-metric', { hasText: 'Offensive efficiency' }).waitFor();
    assert.match(await teamCompare.locator('.team-metric', { hasText: 'Offensive efficiency' }).innerText(), /Boston Celtics edge/);
    assert.equal(await teamCompare.locator('.recent-side li').count(), 6);
    await page.locator('#jumpTeamComparison').click();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Team comparison');
    await page.getByRole('button', { name: 'Official Root' }).click();
    await page.locator('#matchup-forecast-1').waitFor();
    assert.equal(await matchup.isVisible(), false);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.frost-leagues a[href="#basketball"]').click();
    await page.locator('#nbaGames a[href$="/game-unpredicted-fixture"] .fixture-team-name').first().click();
    await page.getByRole('heading', { name: 'Portland Trail Blazers at Phoenix Suns' }).waitFor();
    await page.locator('#gameForecasts .matchup-scorecard').first().waitFor();
    assert.match(await page.locator('#gameForecasts').innerText(), /Win probabilities unavailable/);
    assert.match(await page.locator('#game-heading').innerText(), /Portland Trail Blazers at Phoenix Suns/);
    await page.locator('#gameTeamComparison .team-metric', { hasText: 'Points scored' }).waitFor();
    assert.equal(await page.locator('#gameTeamComparison .recent-side li').count(), 6);

    await page.locator('.frost-leagues a[href="#football"]').click();
    await page.locator('#page-football').waitFor({ state: 'visible' });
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
    await page.locator('.mobile-nav a[href="#performance"]').click();
    await page.locator('#page-performance').waitFor({ state: 'visible' });
    await page.locator('#performanceSummary .performance-kpi').first().waitFor();
    assert.equal(await page.locator('#performanceSummary .performance-kpi').count(), 4);
    await page.locator('#modelPerformanceFilters select[name="league"]').selectOption('nba');
    await page.locator('#accuracyTrendRange').selectOption('7');
    const dots = page.locator('#accuracyTrendPlot button[data-point]');
    assert.ok(await dots.count() >= 2);
    await dots.first().focus();
    assert.equal(await dots.first().getAttribute('aria-pressed'), 'true');
    assert.match(await page.locator('#accuracyTrendDetail').innerText(), /graded pick/);
    await page.locator('#accuracyTrendMode').selectOption('replay');
    await page.locator('#accuracyTrendPlot button[data-point]').first().waitFor();
    assert.match(await page.locator('#accuracyTrendScope').innerText(), /NBA.*replay/);
    await page.locator('#comparisonMetric').selectOption('brier');
    assert.match(await page.locator('#modelComparisonPlot').innerText(), /Lower is better/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2), false);
    await page.locator('#detailedPerformance > summary').click();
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
