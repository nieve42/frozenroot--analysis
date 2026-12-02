(() => {
  'use strict';

  const data = window.FrozenRootData;
  const ui = window.FrozenRootMatchups;
  const { escape, leagues, read, gameId, pickGameId, gameHref, pickType, modelName, timestamp, score, namedScore } = data;
  const byId = id => document.getElementById(id);
  const archive = byId('pickFilters');
  const rows = byId('pickArchiveRows');
  const pages = byId('pickArchivePages');
  const count = byId('pickArchiveCount');
  const actions = byId('archiveActions');
  const performanceFilters = byId('modelPerformanceFilters');
  const performancePanel = byId('modelPerformance');
  const pageSize = 25;
  const statusNames = { win: 'Correct pick', loss: 'Incorrect pick', pending: 'Pending', push: 'Tie', void: 'Void' };
  const replayNames = { home: 'Home team baseline', elo: 'Elo baseline', v1: 'Original scoring model', v2: 'Version 2.0', v3: 'Version 3.0',
    'v4-form': 'V4 team form candidate', 'v4-availability': 'V4 lineup candidate', 'v4-score': 'V4 score candidate' };
  const versionGroups = new Map([
    ['score-form-v1', 'v1'], ['mlb-score-form-v1', 'v1'],
    ['ensemble-v2', 'v2'], ['score-baseline-v2', 'v2'], ['advanced-v3', 'v3'], ['elo-v4', 'elo'],
    ['experimental-form-v4', 'v4-form'], ['experimental-availability-v4', 'v4-availability'], ['experimental-score-v4', 'v4-score']
  ]);
  const replayName = key => Object.hasOwn(replayNames, key) ? replayNames[key] : modelName(key);
  let history = [];
  let page = 1;
  let filtered = [];
  let missing = [];
  let loaded = false;
  let busy = false;
  let detailRequest = 0;
  let previousRoute = '#overview';
  let loadingPerformance = false;
  let performanceData;

  async function leagueData(sport) {
    const config = leagues[sport];
    const keys = [config.schedule, 'auto-' + sport + '-picks.json', config.official];
    const results = await Promise.allSettled(keys.map(read));
    const [schedule, automatic, official] = results.map(result => result.status === 'fulfilled' ? result.value : null);
    const list = result => Array.isArray(result?.picks) ? result.picks : [];
    return { schedule, picks: [...list(automatic), ...list(official)], valid: Array.isArray(automatic?.picks) || Array.isArray(official?.picks),
      incomplete: [automatic, official].some(result => !Array.isArray(result?.picks)) };
  }

  function withOutcome(pick, sport, schedule) {
    if (pick.postStartLock) return { ...pick, sport };
    const outcome = window.FrozenRootSportResult.get(pick, schedule, leagues[sport].field);
    return { ...pick, ...outcome, sport };
  }

  function archiveRow(pick) {
    const link = gameHref(pick.sport, null, pick);
    const label = pick.team + ' vs. ' + pick.opponent;
    const projected = namedScore(pick, score(pick, pick.sport));
    const actual = namedScore(pick, score(pick, pick.sport, 'actualScore'));
    const type = pickType(pick);
    const lock = timestamp(pick.createdAt || pick.lockedAt);
    const version = pick.automated ? ' · ' + modelName(pick.modelVersion) : '';
    const outcome = statusNames[pick.status] || 'Unverified';
    return '<tr><td>' + (link ? '<a href="' + escape(link) + '">' + escape(label) + '</a>' : escape(label)) +
      '<small>' + leagues[pick.sport].label + ' · ' + escape(timestamp(pick.date) || 'Game date unavailable') + '</small></td><td><strong>' +
      escape(pick.team) + '</strong><small>' + escape(type + version) + '</small>' +
      (lock ? '<small>Recorded ' + escape(lock) + '</small>' : '') + '</td><td>' +
      escape(projected || 'Unrecorded') + '</td><td>' + escape(actual || 'Unverified') +
      '</td><td><span class="status ' + escape(pick.status) + '">' + escape(outcome) + '</span>' +
      (pick.recordEligible === false ? '<small>Excluded from record</small>' : '') + '</td></tr>';
  }

  function filterHistory() {
    const form = new FormData(archive);
    const { team, sport, type, model, status, start, end } = Object.fromEntries(form);
    const query = data.normalized(team);
    if (start && end && start > end) {
      count.textContent = 'Check the date range';
      rows.innerHTML = '<tr><td colspan="5">The start date must be on or before the end date.</td></tr>';
      pages.replaceChildren();
      actions.querySelector('button').disabled = true;
      return;
    }
    filtered = history.filter(pick => (!sport || pick.sport === sport) && (!type || pickType(pick) === type) &&
      (!model || pick.automated && (pick.modelVersion || 'unrecorded') === model) && (!status || pick.status === status) &&
      (!start || pick.date >= start) && (!end || pick.date <= end) &&
      (!query || data.normalized(pick.team + ' ' + pick.opponent).includes(query)));
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    page = Math.min(page, totalPages);
    const current = filtered.slice((page - 1) * pageSize, page * pageSize);
    count.textContent = filtered.length + (filtered.length === 1 ? ' pick' : ' picks') +
      (missing.length ? ' · ' + missing.join(', ') + ' archive data incomplete' : '');
    rows.innerHTML = current.length ? current.map(archiveRow).join('') :
      '<tr><td colspan="5">' + (history.length ? 'No published picks match these filters.' :
        (missing.length ? 'The archive is temporarily unavailable.' : 'No picks have been published.')) + '</td></tr>';
    pages.innerHTML = totalPages > 1 ?
      '<button type="button" data-direction="-1"' + (page === 1 ? ' disabled' : '') + '>Previous</button>' +
      '<span>Page ' + page + ' of ' + totalPages + '</span><button type="button" data-direction="1"' +
      (page === totalPages ? ' disabled' : '') + '>Next</button>' : '';
    actions.querySelector('button').disabled = !filtered.length;
  }

  async function loadHistory() {
    if (busy || loaded) return;
    busy = true;
    try {
      const entries = await Promise.all(Object.keys(leagues).map(async sport => [sport, await leagueData(sport)]));
      missing = entries.filter(([, value]) => value.incomplete).map(([sport]) => leagues[sport].label);
      history = entries.flatMap(([sport, value]) => value.picks.map(pick => withOutcome(pick, sport, value.schedule)))
        .sort((left, right) => String(right.dateUTC || right.date || '').localeCompare(String(left.dateUTC || left.date || '')));
      const modelFilter = archive.elements.namedItem('model');
      const selected = modelFilter.value;
      const models = [...new Set(history.filter(pick => pick.automated).map(pick => pick.modelVersion || 'unrecorded'))];
      modelFilter.replaceChildren(new Option('All versions', ''),
        ...models.sort().map(model => new Option(modelName(model), model)));
      modelFilter.value = models.includes(selected) ? selected : '';
      loaded = missing.length === 0;
      filterHistory();
    } finally {
      busy = false;
    }
  }

  function downloadCsv() {
    const fields = ['League', 'Game date', 'Pick type', 'Winner pick', 'Opponent', 'Model', 'Locked or recorded at', 'Projected score', 'Actual score', 'Status', 'Game ID'];
    const csvCell = value => {
      const string = String(value ?? '');
      return '"' + (/^\s*[=+@-]|^[\t\r\n]/.test(string) ? "'" : '') + string.replace(/"/g, '""') + '"';
    };
    const values = filtered.map(pick => [leagues[pick.sport].label, pick.date, pickType(pick), pick.team, pick.opponent,
      pick.automated ? modelName(pick.modelVersion) : '', pick.createdAt || pick.lockedAt,
      namedScore(pick, score(pick, pick.sport)), namedScore(pick, score(pick, pick.sport, 'actualScore')),
      statusNames[pick.status], pickGameId(pick)]);
    const content = [fields, ...values].map(row => row.map(csvCell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob(['\uFEFF', content], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'frozen-root-pick-history.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function sourceLink(value) {
    if (typeof value !== 'string' || !value) return '';
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        return '<a href="' + escape(url.href) + '" rel="noopener noreferrer">Verify source</a>';
      }
    } catch (_) {}
    return escape(value);
  }

  function explanatoryFactors(pick) {
    const entries = Array.isArray(pick.explanation?.factors) ? pick.explanation.factors :
      Array.isArray(pick.modelFactors) ? pick.modelFactors : [];
    if (entries.length) {
      return '<dl class="matchup-factors">' + entries.slice(0, 5).map(factor =>
        '<div><dt>' + escape(typeof factor === 'string' ? factor : factor.label || factor.feature || factor.name) + '</dt><dd>' +
        (Number.isFinite(factor.contribution) && factor.contribution !== 0 ?
          escape((factor.contribution > 0 ? pick.home : pick.away) || 'Recorded contribution') + '<small>' +
          Math.abs(factor.contribution).toFixed(2) + ' model weight</small>' : Number.isFinite(factor.contribution) ? 'Neutral' : 'Recorded input') + '</dd></div>').join('') + '</dl>';
    }
    const coverage = pick.dataCoverage?.usedAdvancedFeatures || pick.validation?.availableFeatures;
    return Array.isArray(coverage) && coverage.length ? '<p>Historical inputs available for this forecast include ' +
      escape(coverage.map(feature => feature.replace(/([a-z])([A-Z])/g, '$1 $2')).join(', ')) + '.</p>' : '';
  }

  function matchupScorecard(sport, pick, game) {
    const dataForGame = ui.matchup(sport, game, pick);
    const scores = (label, pair) => '<div class="breakdown-score"><span>' + label + '</span><strong>' +
      (pair ? pair.join(' – ') : '—') + '</strong></div>';
    const chances = dataForGame.estimate === null ? '<p class="scorecard-odds-label">Win probabilities unavailable</p>' :
      '<div class="matchup-chances"><span class="matchup-donut" aria-hidden="true" style="--away-share:' +
      (100 * dataForGame.estimate).toFixed(2) + '%"></span><div><b>Pregame win chance</b><span>' +
      data.percent(dataForGame.estimate) + ' · ' + data.percent(1 - dataForGame.estimate) + '</span></div></div>';
    return '<div class="matchup-scorecard" data-sport="' + sport + '"><header><span>' + leagues[sport].label +
      ' <i></i> Matchup</span>' + ui.stateBadge(dataForGame.state) + '</header>' + ui.duel(sport, dataForGame) +
      '<div class="breakdown-metrics">' + chances + '<div class="breakdown-scores">' +
      scores(pick?.postStartLock ? 'Post-start projection' : 'Projected final score', dataForGame.projection) +
      (dataForGame.live ? scores('Live score', dataForGame.live) : dataForGame.actual ? scores('Final score', dataForGame.actual) : '') + '</div></div></div>';
  }

  function forecastDetail(pick, game, index) {
    const sport = pick.sport;
    const projected = score(pick, sport);
    const actual = score(pick, sport, 'actualScore');
    const version = pick.automated ? modelName(pick.modelVersion || pick.validation?.activeModel) : '';
    const lockTime = timestamp(pick.createdAt || pick.lockedAt, { year: true });
    const settlementTime = timestamp(pick.resultVerifiedAt || pick.resultVerifiedOn, { year: true });
    const resultSource = sourceLink(pick.resultSource);
    const context = pick.pregameContext;
    const candidate = pick.validation;
    const fallback = data.fallbackName(pick.fallbackReason || candidate?.fallbackReason) ||
      (candidate?.activeModel === 'ensemble-v2' ? ((candidate.trainingGames || 0) < 60 || (candidate.validationGames || 0) < 25 ?
        'The advanced candidate had too few eligible games for validation.' : 'The advanced candidate did not pass the accuracy and probability-error checks.') : '');
    const comparison = projected && actual ? '<p class="game-error">Margin error ' +
      Math.abs((projected.team - projected.opponent) - (actual.team - actual.opponent)) +
      ' · Total error ' + Math.abs(projected.total - actual.total) + ' ' + leagues[sport].field.toLowerCase() + '.</p>' : '';
    const contextItems = [];
    const coverage = pick.dataCoverage;
    const raw = pick.rawScoreProjection;
    const explanation = explanatoryFactors(pick);
    const playerAvailability = context?.availability?.home && context?.availability?.away ? 'Timestamped estimate available' :
      context?.reportedInjuries?.length || Object.keys(context?.probablePitchers || {}).length ?
        'Source reports available' : 'Unverified';
    if (context?.probablePitchers && Object.keys(context.probablePitchers).length) {
      contextItems.push('Probable pitchers: ' + Object.entries(context.probablePitchers)
        .map(([side, pitcher]) => side + ' ' + pitcher).join(', '));
    }
    if (context?.weather && Object.keys(context.weather).length) contextItems.push('Weather: ' + Object.values(context.weather).join(', '));
    if (Array.isArray(context?.reportedInjuries) && context.reportedInjuries.length) {
      contextItems.push('Reported injuries: ' + context.reportedInjuries.map(injury => injury.player + ' (' + injury.status + ')').join(', '));
    }
    const corrections = Array.isArray(pick.resultCorrections) ? pick.resultCorrections : [];
    const facts = '<dl class="game-facts">' +
      '<div><dt>Pick recorded</dt><dd>' +
      escape(lockTime || 'Timestamp unrecorded') + '</dd></div>' +
      (version ? '<div><dt>Model version used</dt><dd>' + escape(version) + '</dd></div>' : '') +
      (pick.scoreModelVersion ? '<div><dt>Score model</dt><dd>' + escape(modelName(pick.scoreModelVersion)) + '</dd></div>' : '') +
      (Number.isInteger(coverage?.homeGames) && Number.isInteger(coverage?.awayGames) ?
        '<div><dt>Prior games available</dt><dd>' + coverage.awayGames + ' away team · ' + coverage.homeGames +
        ' home team' + (coverage.limited ? ' · Limited history' : '') + '</dd></div>' : '') +
      (settlementTime || resultSource ? '<div><dt>Result verification</dt><dd>' + escape(settlementTime) +
        (settlementTime && resultSource ? ' · ' : '') + resultSource + '</dd></div>' : '') + '</dl>';
    return '<article class="game-forecast forecast-panel" id="matchup-forecast-' + index + '"' + (index ? ' hidden' : '') + '>' +
      matchupScorecard(sport, pick, game) + '<section class="breakdown-factors"><div class="breakdown-factor-title"><h2>Prediction factors</h2>' +
      '<span>' + escape(pickType(pick)) + ' pick</span></div>' +
      (explanation || '<p>Model factors were not recorded for this pick.</p>') +
      '<dl class="matchup-factors"><div><dt>Player availability</dt><dd>' + playerAvailability + '</dd></div></dl>' +
      (Number.isFinite(pick.shadowPredictions?.['v4-availability']?.homeWinProbability) ?
        '<p>Availability experiment · ' + escape(pick.home) + ' ' + data.percent(pick.shadowPredictions['v4-availability'].homeWinProbability) + ' estimated win probability.</p>' : '') +
      '</section><div class="breakdown-notes"><div class="breakdown-pick"><span>Winner pick <b>' + escape(pick.team) + '</b></span><span>' +
      escape(statusNames[pick.status] || 'Unverified') + (pick.recordEligible === false ? ' · Excluded from the pregame record' : '') + '</span></div>' +
      '<details><summary>Forecast details</summary>' + facts + comparison + '</details>' +
      (pick.analysis || fallback ? '<details><summary>How this pick was made</summary>' +
        (pick.analysis ? '<p>' + escape(pick.analysis) + '</p>' : '') +
        (fallback ? '<p>' + escape(fallback) + '</p>' : '') +
        (Number.isFinite(raw?.away) && Number.isFinite(raw?.home) ? '<p>Raw score estimates before rounding: ' +
          escape(pick.away || 'Away') + ' ' + raw.away.toFixed(1) + ', ' + escape(pick.home || 'Home') + ' ' + raw.home.toFixed(1) + '.</p>' : '') + '</details>' : '') +
      (contextItems.length ? '<details><summary>Reported lineup and weather context</summary><ul>' +
        contextItems.map(item => '<li>' + escape(item) + '</li>').join('') + '</ul></details>' : '') +
      (corrections.length ? '<details><summary>Result corrections</summary><ul>' + corrections.map(correction => {
        const previous = namedScore(pick, score(correction, sport, 'previousActualScore')) || statusNames[correction.previousStatus] || 'Unrecorded';
        const updated = namedScore(pick, score(correction, sport, 'actualScore')) || statusNames[correction.status] || 'Unrecorded';
        const recorded = timestamp(correction.verifiedAt);
        return '<li>' + escape(previous + ' → ' + updated + (recorded ? ' · ' + recorded : '')) +
          (correction.source ? ' · ' + sourceLink(correction.source) : '') + '</li>';
      }).join('') + '</ul></details>' : '') + '</div></article>';
  }

  function gameSummary(game, picks) {
    const time = timestamp(game?.dateUTC || game?.startUTC || picks[0]?.dateUTC || picks[0]?.date, { year: true });
    return '<span>' + escape(time || 'Time to be announced') + '</span><div><span id="gameLinkStatus" role="status"></span>' +
      '<button type="button" id="jumpTeamComparison">Team comparison ↓</button><button type="button" id="copyGameLink">Copy link</button></div>';
  }

  function forecastTabs(picks) {
    if (picks.length < 2) return '';
    return '<div class="forecast-tabs" aria-label="Available forecasts">' + picks.map((pick, index) =>
      '<button type="button" aria-pressed="' + (index === 0) + '" aria-controls="matchup-forecast-' + index + '">' +
      escape(pickType(pick)) + '</button>').join('') + '</div>';
  }

  async function showGame(sport, encodedReference) {
    const request = ++detailRequest;
    const summary = byId('gameSummary');
    const heading = byId('game-heading');
    const forecasts = byId('gameForecasts');
    const teamComparison = byId('gameTeamComparison');
    const sportLink = byId('gameSportLink');
    const backLink = byId('gameBackLink');
    backLink.href = previousRoute;
    backLink.textContent = previousRoute === '#history' ? '← Pick archive' : '← Games';
    heading.textContent = 'Game details';
    forecasts.replaceChildren();
    teamComparison.replaceChildren();
    summary.textContent = 'Loading game…';
    sportLink.href = '#overview';
    sportLink.textContent = 'All sports';
    let reference;
    try { reference = decodeURIComponent(encodedReference || ''); } catch (_) {}
    if (!Object.hasOwn(leagues, sport) || !/^(game|pick)-.{1,180}$/.test(reference || '')) {
      summary.textContent = 'This game link is invalid.';
      return;
    }
    const isGame = reference.startsWith('game-');
    const id = reference.slice(5);
    sportLink.href = '#' + leagues[sport].page;
    sportLink.textContent = leagues[sport].label + ' schedule';
    const value = await leagueData(sport);
    if (request !== detailRequest || !location.hash.startsWith('#game/')) return;
    const slate = value.schedule;
    const fixtures = [...(slate?.games || []), ...(slate?.upcomingGames || [])];
    const published = isGame ? fixtures.find(entry => gameId(entry) === id) : null;
    const fromCard = isGame ? ui.saved(sport, id) : null;
    const game = published && ui.gameState(published.status).key === 'final' ? published : fromCard?.game || published;
    const rawPicks = value.picks.filter(pick => isGame ? pickGameId(pick) === id && (!game || data.teamMatch(pick, game)) : String(pick.id) === id);
    if (sport === 'mlb' && game) {
      const legacy = data.officialMlbPick(value.picks.filter(pick => !pick.automated), game, fromCard?.schedule || slate);
      if (legacy && !rawPicks.includes(legacy)) rawPicks.push(legacy);
    }
    const picks = rawPicks.map(pick => withOutcome(pick, sport, slate))
      .sort((first, second) => Number(Boolean(second.automated)) - Number(Boolean(first.automated)));
    const first = picks[0];
    if (!game && !first) {
      summary.textContent = value.valid ? 'This matchup is no longer in the published schedule and has no archived pick.' :
        'Game data is temporarily unavailable.';
      return;
    }
    const home = game?.home || first?.home;
    const away = game?.away || first?.away;
    heading.textContent = home && away ? away + ' at ' + home : first.team + ' vs. ' + first.opponent;
    document.title = heading.textContent + ' | Frozen Root';
    summary.innerHTML = gameSummary(game, picks);
    forecasts.innerHTML = picks.length ? forecastTabs(picks) + picks.map((pick, index) => forecastDetail(pick, game, index)).join('') :
      '<article class="game-forecast forecast-panel">' + matchupScorecard(sport, null, game) +
      '<section class="breakdown-factors"><h2>Prediction factors</h2><p>A pregame prediction has not been published for this matchup.</p></section></article>';
    teamComparison.innerHTML = window.FrozenRootTeamForm.render(sport, game, first, value.picks, fromCard?.schedule || slate);
    byId('jumpTeamComparison').addEventListener('click', () => {
      const heading = teamComparison.querySelector('h2');
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'start' });
    });
    forecasts.querySelector('.forecast-tabs')?.addEventListener('click', event => {
      const button = event.target.closest('button[aria-controls]');
      if (!button) return;
      for (const option of forecasts.querySelectorAll('.forecast-tabs button')) {
        option.setAttribute('aria-pressed', String(option === button));
        byId(option.getAttribute('aria-controls')).hidden = option !== button;
      }
    });
    byId('copyGameLink').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(location.href);
        byId('gameLinkStatus').textContent = 'Link copied.';
      } catch (_) {
        byId('gameLinkStatus').textContent = 'You can copy the link from your address bar.';
      }
    });
  }

  function metric(value, digits) {
    return Number.isFinite(value) ? value.toFixed(digits) : '—';
  }

  function performanceRows(models, name) {
    return Object.entries(models).map(([key, stats]) => {
      const accuracy = Number.isFinite(stats.accuracy) ? (100 * stats.accuracy).toFixed(1) + '%' : '—';
      return '<tr><th scope="row">' + escape(name(key)) + '</th><td>' + escape(stats.winnerGames) + '</td><td>' + accuracy +
        '</td><td>' + metric(stats.brier, 3) + '</td><td>' + metric(stats.logLoss, 3) + '</td><td>' +
        escape(stats.scoreGames) + '</td><td>' + metric(stats.teamScoreMae ??
          (Number.isFinite(stats.homeMae) && Number.isFinite(stats.awayMae) ? (stats.homeMae + stats.awayMae) / 2 : null), 1) + '</td><td>' +
        metric(stats.marginMae, 1) + '</td><td>' + metric(stats.totalMae, 1) + '</td></tr>';
    }).join('');
  }

  function performanceTable(league, title, models, name) {
    return '<div class="table-wrap" tabindex="0" role="region" aria-label="' + league + ' model results"><table><caption>' +
      escape(title) + '</caption><thead><tr><th scope="col">Model</th><th scope="col">Winner sample</th><th scope="col">Accuracy</th><th scope="col">Brier</th>' +
      '<th scope="col">Log loss</th><th scope="col">Score sample</th><th scope="col">Team score error</th><th scope="col">Margin error</th><th scope="col">Total error</th></tr></thead><tbody>' +
      performanceRows(models, name) + '</tbody></table></div>';
  }

  function livePerformance(picks, sport) {
    const models = Object.create(null);
    for (const pick of picks) {
      if (!pick.automated || !['win', 'loss', 'push'].includes(pick.status)) continue;
      recordPerformance(models, pick.modelVersion || 'unrecorded', pick.status, pick.winProbability,
        score(pick, sport), score(pick, sport, 'actualScore'));
    }
    return summarizedPerformance(models);
  }

  function shadowPerformance(picks, sport, selected) {
    const models = Object.create(null);
    for (const pick of picks) {
      if (!pick.automated || !pick.home || !pick.away || !['win', 'loss', 'push'].includes(pick.status)) continue;
      const actual = score(pick, sport, 'actualScore');
      if (!actual || ![pick.home, pick.away].includes(pick.team)) continue;
      const home = pick.team === pick.home ? actual.team : actual.opponent;
      const away = pick.team === pick.home ? actual.opponent : actual.team;
      for (const [model, shadow] of Object.entries(pick.shadowPredictions || {})) {
        if (typeof shadow?.pickedHome !== 'boolean' || selected && (versionGroups.get(model) || model) !== selected &&
            (versionGroups.get(pick.modelVersion) || pick.modelVersion) !== selected) continue;
        const status = home === away ? 'push' : (home > away) === shadow.pickedHome ? 'win' : 'loss';
        const probability = Number.isFinite(shadow.homeWinProbability) ?
          (shadow.pickedHome ? shadow.homeWinProbability : 1 - shadow.homeWinProbability) : null;
        const h = shadow.projectedHomeScore;
        const a = shadow.projectedAwayScore;
        const projected = Number.isFinite(h) && Number.isFinite(a) ? { team: h, opponent: a, total: h + a } : null;
        const matchup = models[model] ??= {};
        recordPerformance(matchup, 'challenger', status, probability, projected, { team: home, opponent: away, total: actual.total });
        recordPerformance(matchup, 'published', pick.status, pick.winProbability, score(pick, sport), actual);
      }
    }
    return Object.fromEntries(Object.entries(models).map(([model, pair]) => [model, summarizedPerformance(pair)]));
  }

  function recordPerformance(models, label, status, probability, projected, actual) {
    const row = models[label] ??= { winnerGames: 0, wins: 0, probs: 0, brierSum: 0, logLossSum: 0,
      scoreGames: 0, margin: 0, total: 0, perTeam: 0, bands: {} };
    if (status !== 'push') {
      const won = Number(status === 'win');
      row.winnerGames++;
      row.wins += won;
      if (Number.isFinite(probability) && probability >= 0 && probability <= 1) {
        const safeProbability = Math.max(.000001, Math.min(.999999, probability));
        row.probs++;
        row.brierSum += (probability - won) ** 2;
        row.logLossSum -= Math.log(won ? safeProbability : 1 - safeProbability);
        const from = Math.min(9, Math.floor(probability * 10)) / 10;
        const band = row.bands[from] ??= { from, to: from + .1, games: 0, probability: 0, wins: 0 };
        band.games++;
        band.probability += probability;
        band.wins += won;
      }
    }
    if (projected && actual) {
      row.scoreGames++;
      row.margin += Math.abs((projected.team - projected.opponent) - (actual.team - actual.opponent));
      row.total += Math.abs(projected.total - actual.total);
      row.perTeam += (Math.abs(projected.team - actual.team) + Math.abs(projected.opponent - actual.opponent)) / 2;
    }
  }

  function summarizedPerformance(models) {
    return Object.fromEntries(Object.entries(models).map(([label, row]) => [label, {
      winnerGames: row.winnerGames, accuracy: row.winnerGames ? row.wins / row.winnerGames : null,
      brier: row.probs ? row.brierSum / row.probs : null, logLoss: row.probs ? row.logLossSum / row.probs : null,
      teamScoreMae: row.scoreGames ? row.perTeam / row.scoreGames : null,
      calibration: Object.values(row.bands).sort((a, b) => a.from - b.from).map(band => ({
        ...band, meanProbability: band.probability / band.games, winRate: band.wins / band.games
      })),
      scoreGames: row.scoreGames, marginMae: row.scoreGames ? row.margin / row.scoreGames : null,
      totalMae: row.scoreGames ? row.total / row.scoreGames : null
    }]));
  }

  function calibrationTable(models, title, side = 'home team') {
    const entries = Object.entries(models).flatMap(([key, model]) => (model.calibration || []).map(band => [key, band]));
    if (!entries.length) return '';
    const percent = val => Number.isFinite(val) ? (100 * val).toFixed(0) + '%' : '—';
    const bar = value => '<span class="calibration-track"><span style="width:' + data.percent(value) + '"></span></span>';
    const chart = '<div class="calibration-chart" aria-hidden="true"><small>Blue: mean forecast · Green: actual win rate</small>' +
      entries.filter(([, band]) => Number.isFinite(band.meanProbability) && Number.isFinite(band.winRate)).map(([key, band]) =>
        '<div class="calibration-band"><span>' + escape(replayName(key)) + ' · ' + percent(band.from) + '–' + percent(band.to) +
        '</span><div>' + bar(band.meanProbability) + bar(band.winRate) + '</div></div>').join('') + '</div>';
    return '<details><summary>Probability calibration for ' + escape(title) + '</summary><p>Probabilities and results refer to the ' +
      side + '.</p>' + chart +
      '<div class="table-wrap" tabindex="0" role="region" aria-label="Probability calibration">' +
      '<table><thead><tr><th scope="col">Model</th><th scope="col">Range</th><th scope="col">Games</th><th scope="col">Average forecast</th><th scope="col">Actual win rate</th></tr></thead><tbody>' +
      entries.map(([key, band]) => '<tr><th scope="row">' + escape(replayName(key)) + '</th><td>' +
        percent(band.from) + '–' + percent(band.to) + '</td><td>' + escape(band.games) + '</td><td>' +
        percent(band.meanProbability) + '</td><td>' + percent(band.winRate) + '</td></tr>').join('') + '</tbody></table></div></details>';
  }

  function recentAccuracy(picks, sport, season, model) {
    const seasons = window.FrozenRootSeason;
    const now = new Date();
    const selectedSeason = Number(season) || seasons.current(sport, now).id;
    const graded = picks.filter(pick => pick.automated && ['win', 'loss'].includes(pick.status) &&
      (!model || (versionGroups.get(pick.modelVersion) || pick.modelVersion || 'unrecorded') === model))
      .sort((a, b) => (a.dateUTC || a.date || '').localeCompare(b.dateUTC || b.date || '') || String(a.id).localeCompare(String(b.id)));
    const seasonPicks = graded.filter(pick => seasons.seasonForPick(sport, pick) === selectedSeason);
    const cutoff = days => seasons.localDate(new Date(now.getTime() - (days - 1) * 86400000));
    const today = seasons.localDate(now);
    const metric = rows => rows.length ? data.percent(rows.filter(pick => pick.status === 'win').length / rows.length) +
      ' (' + rows.length + ')' : '—';
    let longestWin = 0, longestLoss = 0, wins = 0, losses = 0;
    for (const pick of seasonPicks) {
      wins = pick.status === 'win' ? wins + 1 : 0;
      losses = pick.status === 'loss' ? losses + 1 : 0;
      longestWin = Math.max(longestWin, wins);
      longestLoss = Math.max(longestLoss, losses);
    }
    const recent = days => graded.filter(pick => pick.date >= cutoff(days) && pick.date <= today);
    const facts = [
      ...(selectedSeason === seasons.current(sport, now).id ? [['Last 7 days', metric(recent(7))], ['Last 30 days', metric(recent(30))]] : []),
      [seasons.label(sport, selectedSeason) + ' accuracy', metric(seasonPicks)],
      ['Longest winning streak', seasonPicks.length ? longestWin : '—'], ['Longest losing streak', seasonPicks.length ? longestLoss : '—'],
    ];
    return '<dl class="game-facts performance-summary">' + facts.map(([label, value]) =>
      '<div><dt>' + escape(label) + '</dt><dd>' + escape(value) + '</dd></div>').join('') + '</dl>';
  }

  function perSeasonWindows(replay, season) {
    return Object.entries(replay?.windows || {}).flatMap(([timing, window]) => {
      if (!season) return [window];
      const details = window.bySeason?.[season] ?? replay.bySeason?.[season]?.windows?.[timing];
      return details ? [{ ...details, hoursBeforeStart: window.hoursBeforeStart }] : [];
    });
  }

  function fillFilter(select, allLabel, options) {
    const selected = select.value;
    select.replaceChildren(new Option(allLabel, ''), ...options.map(([value, label]) => new Option(label, value)));
    select.value = options.some(([value]) => value === selected) ? selected : '';
  }

  function modelsMatching(models, selected) {
    return Object.fromEntries(Object.entries(models || {}).filter(([key]) =>
      !selected || (versionGroups.get(key) || key) === selected));
  }

  function featureTables(league, cutoff, experiments) {
    const graded = Object.values(experiments || {}).filter(group => group.status === 'graded');
    if (!graded.length) return '';
    const name = key => key === 'baseline' ? 'Score and form' : 'Score and form with these stats';
    return '<details><summary>Tests of individual stat groups · ' + escape(cutoff) + '</summary>' +
      graded.map(group => performanceTable(league,
        group.label + ' · ' + group.commonGames + ' common games', group.models, name)).join('') +
      '</details>';
  }

  function renderPerformance() {
    if (!performanceData) return;
    const league = performanceFilters.elements.namedItem('league').value;
    const seasonSelect = performanceFilters.elements.namedItem('season');
    const modelSelect = performanceFilters.elements.namedItem('model');
    const advanced = performanceFilters.elements.namedItem('dataset').value === 'advanced';
    const selectedLeagues = performanceData.filter(({ sport }) => !league || sport === league)
      .map(entry => advanced ? { ...entry, replay: entry.advancedReplay } : entry);
    const seasonsApi = window.FrozenRootSeason;
    const seasons = new Set();
    for (const { sport, picks, replay } of selectedLeagues) {
      picks.filter(pick => pick.automated).forEach(pick => seasons.add(seasonsApi.seasonForPick(sport, pick)));
      if (Array.isArray(replay?.seasons)) replay.seasons.forEach(season => seasons.add(Number(season)));
      Object.keys(replay?.bySeason || {}).forEach(season => seasons.add(Number(season)));
      for (const window of Object.values(replay?.windows || {})) {
        Object.keys(window.bySeason || {}).forEach(season => seasons.add(Number(season)));
      }
    }
    fillFilter(seasonSelect, 'All seasons', [...seasons].filter(Number.isInteger).sort((a, b) => b - a)
      .map(season => [String(season), league ? seasonsApi.label(league, season) : String(season)]));

    const season = seasonSelect.value;
    const groups = selectedLeagues.map(entry => {
      const { sport, picks, replay } = entry;
      const seasonPicks = season ? picks.filter(pick => seasonsApi.seasonForPick(sport, pick) === Number(season)) : picks;
      return { ...entry, seasonPicks, live: livePerformance(seasonPicks, sport), shadow: shadowPerformance(seasonPicks, sport),
        windows: perSeasonWindows(replay, season) };
    });
    const keys = new Set();
    for (const { live, shadow, windows } of groups) {
      for (const models of [live, shadow, ...windows.flatMap(window => [window.models, window.availabilityExperiment?.models])]) {
        Object.keys(models || {}).forEach(key => keys.add(versionGroups.get(key) || key));
      }
    }
    const options = [...keys].map(key => [key, replayName(key)]).sort((a, b) => a[1].localeCompare(b[1]));
    fillFilter(modelSelect, 'All models', options);
    const model = modelSelect.value;
    window.FrozenRootPerformance.render({
      groups, model, season, name: replayName, version: value => versionGroups.get(value) || value || 'unrecorded',
    });

    performancePanel.innerHTML = groups.map(({ sport, valid, replay, live, shadow, windows, seasonPicks }) => {
      const { label } = leagues[sport];
      const published = modelsMatching(live, model);
      const comparisons = Object.entries(model ? shadowPerformance(seasonPicks, sport, model) : shadow);
      const settled = Object.keys(published).length ? performanceTable(label, 'Settled published picks', published, modelName) +
        calibrationTable(published, 'published picks', 'team picked') :
        '<p>' + (valid ? 'No settled published picks match these filters.' : 'Published model data is temporarily unavailable.') + '</p>';
      const historical = windows.map(window => {
        const cutoff = window.hoursBeforeStart + (window.hoursBeforeStart === 1 ? ' hour' : ' hours') + ' before game time';
        const models = modelsMatching(window.models, model);
        const available = window.availabilityExperiment;
        const withAvailability = modelsMatching(available?.models, model);
        return (Object.keys(models).length ?
          performanceTable(label, cutoff + ' · ' + window.commonGames + ' common games', models, replayName) +
            calibrationTable(models, cutoff) : '') +
          (available?.commonGames && Object.keys(withAvailability).length ?
            performanceTable(label, cutoff + ' · ' + available.commonGames + ' games with pregame availability', withAvailability, replayName) : '') +
          (model ? '' : featureTables(label, cutoff, window.featureExperiments));
      }).join('');
      const statGroups = windows.flatMap(window => Object.values(window.featureExperiments || {}));
      const statsCoverage = !model && statGroups.length && !statGroups.some(group => group.status === 'graded') ?
        '<p>These historical feeds lack enough timestamped box scores to grade individual stat groups.</p>' : '';
      const availabilityCoverage = windows.some(window => window.availabilityExperiment?.commonGames) ? '' :
        '<p>There are too few verified pregame player reports to grade the availability model in this sample.</p>';
      return '<article class="panel model-performance-sport"><h3>' + label + '</h3>' +
        recentAccuracy(seasonPicks, sport, season, model) + settled +
        (comparisons.length ? '<details><summary>Published model vs. challengers on the same games</summary>' +
          comparisons.map(([key, pair]) => performanceTable(label, replayName(key), pair,
            kind => kind === 'published' ? 'Published model' : replayName(key))).join('') + '</details>' : '') +
        '<h4>Historical model comparisons</h4>' + (historical ? '<p>' +
          escape([replay.source, timestamp(replay.generatedAt), typeof replay.availabilityPolicy === 'string' ? replay.availabilityPolicy : '']
            .filter(Boolean).join(' · ')) + '</p>' + historical + statsCoverage + availabilityCoverage :
          '<p>' + (replay ? 'No published historical results match these filters.' :
            advanced ? 'The archived box-score replay has not been published for this league yet.' :
              'A comparable historical test report has not been published for this league.') + '</p>') + '</article>';
    }).join('');
  }

  async function loadPerformance() {
    if (loadingPerformance) return;
    loadingPerformance = true;
    if (!performanceData) performancePanel.textContent = 'Loading model results…';
    try {
      performanceData = await Promise.all(Object.keys(leagues).map(async sport => {
        const [detail, report, advanced] = await Promise.allSettled([leagueData(sport), read('model-performance-' + sport + '.json'),
          read('model-performance-advanced-' + sport + '.json')]);
        const saved = detail.value;
        const picks = (saved?.picks || []).map(pick => withOutcome(pick, sport, saved.schedule));
        const replay = report.value?.schemaVersion === 1 ? report.value : null;
        return { sport, picks, replay, advancedReplay: advanced.value?.schemaVersion === 1 ? advanced.value : null, valid: saved?.valid };
      }));
      renderPerformance();
    } finally {
      loadingPerformance = false;
    }
  }

  archive.addEventListener('input', () => { page = 1; filterHistory(); });
  archive.addEventListener('submit', event => event.preventDefault());
  archive.addEventListener('reset', () => queueMicrotask(() => { page = 1; filterHistory(); }));
  pages.addEventListener('click', event => {
    const button = event.target.closest('button[data-direction]');
    if (!button) return;
    page += Number(button.dataset.direction);
    filterHistory();
    count.tabIndex = -1;
    count.focus({ preventScroll: true });
    count.scrollIntoView({ block: 'nearest' });
  });
  actions.querySelector('button').addEventListener('click', downloadCsv);
  performanceFilters.addEventListener('change', renderPerformance);
  performanceFilters.addEventListener('submit', event => event.preventDefault());

  function route() {
    const [name, sport, id] = location.hash.slice(1).split('/');
    if (name !== 'game') previousRoute = name ? '#' + name : '#overview';
    if (name === 'game') showGame(sport, id);
    else if (name === 'history') loadHistory();
    else if (name === 'performance') loadPerformance();
  }
  window.addEventListener('hashchange', route);
  route();
})();
