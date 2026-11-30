(() => {
  'use strict';

  const data = window.FrozenRootData;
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
    ['ensemble-v2', 'v2'], ['score-baseline-v2', 'v2'], ['advanced-v3', 'v3'],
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
      return '<ul>' + entries.slice(0, 5).map(factor => '<li>' +
        escape(typeof factor === 'string' ? factor : factor.label || factor.feature || factor.name) +
        (typeof factor.contribution === 'number' && Number.isFinite(factor.contribution) ?
          ' <small>(' + escape(factor.contribution.toFixed(2)) + ' model contribution)</small>' : '') + '</li>').join('') + '</ul>';
    }
    const coverage = pick.dataCoverage?.usedAdvancedFeatures || pick.validation?.availableFeatures;
    return Array.isArray(coverage) && coverage.length ? '<p>Historical inputs available for this forecast include ' +
      escape(coverage.map(feature => feature.replace(/([a-z])([A-Z])/g, '$1 $2')).join(', ')) + '.</p>' : '';
  }

  function forecastDetail(pick) {
    const sport = pick.sport;
    const projected = score(pick, sport);
    const actual = score(pick, sport, 'actualScore');
    const version = pick.automated ? modelName(pick.modelVersion || pick.validation?.activeModel) : '';
    const probability = pick.winProbability;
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
    if (context?.probablePitchers && Object.keys(context.probablePitchers).length) {
      contextItems.push('Probable pitchers: ' + Object.entries(context.probablePitchers)
        .map(([side, pitcher]) => side + ' ' + pitcher).join(', '));
    }
    if (context?.weather && Object.keys(context.weather).length) contextItems.push('Weather: ' + Object.values(context.weather).join(', '));
    if (Array.isArray(context?.reportedInjuries) && context.reportedInjuries.length) {
      contextItems.push('Reported injuries: ' + context.reportedInjuries.map(injury => injury.player + ' (' + injury.status + ')').join(', '));
    }
    const corrections = Array.isArray(pick.resultCorrections) ? pick.resultCorrections : [];
    return '<article class="panel game-forecast"><h2>' + escape(pickType(pick)) + '</h2><p class="game-selection">' +
      escape(pick.team) + ' to win</p><p>' + escape(statusNames[pick.status] || 'Unverified') +
      (pick.recordEligible === false ? ' · Excluded from the pregame record' : '') + '</p><dl class="game-facts">' +
      '<div><dt>' + (pick.postStartLock ? 'Post-start projection' : 'Pregame projection') + '</dt><dd>' +
      escape(namedScore(pick, projected) || 'Unrecorded') +
      (projected ? '<small> · Total ' + projected.total + '</small>' : '') + '</dd></div><div><dt>Verified final score</dt><dd>' +
      escape(namedScore(pick, actual) || 'Awaiting verification') + '</dd></div><div><dt>Pick recorded</dt><dd>' +
      escape(lockTime || 'Timestamp unrecorded') + '</dd></div>' +
      (version ? '<div><dt>Model version used</dt><dd>' + escape(version) + '</dd></div>' : '') +
      (Number.isFinite(probability) && probability >= .5 && probability <= 1 ?
        '<div><dt>Estimated win probability</dt><dd>' + (100 * probability).toFixed(1) + '%</dd></div>' : '') +
      (Number.isInteger(coverage?.homeGames) && Number.isInteger(coverage?.awayGames) ?
        '<div><dt>Prior games available</dt><dd>' + coverage.awayGames + ' away team · ' + coverage.homeGames +
        ' home team' + (coverage.limited ? ' · Limited history' : '') + '</dd></div>' : '') +
      (settlementTime || resultSource ? '<div><dt>Result verification</dt><dd>' + escape(settlementTime) +
        (settlementTime && resultSource ? ' · ' : '') + resultSource + '</dd></div>' : '') + '</dl>' + comparison +
      (pick.analysis || fallback || explanation ? '<details><summary>How this pick was made</summary>' +
        (pick.analysis ? '<p>' + escape(pick.analysis) + '</p>' : '') +
        (fallback ? '<p>' + escape(fallback) + '</p>' : '') + explanation +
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
      }).join('') + '</ul></details>' : '') + '</article>';
  }

  function gameSummary(game, picks) {
    const first = picks[0];
    const time = timestamp(game?.dateUTC || game?.startUTC || first?.dateUTC || first?.date, { year: true });
    const scheduledFinal = /final|complete|closed|game over/i.test(String(game?.status || '')) &&
      !/cancel|postpon|abandon/i.test(String(game?.status || ''));
    const awayScore = data.scoreValue(game?.awayScore);
    const homeScore = data.scoreValue(game?.homeScore);
    const finalFromSchedule = scheduledFinal && awayScore !== null && homeScore !== null ?
      game.away + ' ' + awayScore + ', ' + game.home + ' ' + homeScore : '';
    return '<dl class="game-facts"><div><dt>Game time</dt><dd>' + escape(time || 'Time to be announced') +
      '</dd></div><div><dt>Game status</dt><dd>' + escape(game?.status || (picks.some(pick => ['win', 'loss', 'push'].includes(pick.status)) ? 'Final' : 'See published picks below')) +
      '</dd></div>' + (finalFromSchedule ? '<div><dt>Final score</dt><dd>' + escape(finalFromSchedule) + '</dd></div>' : '') +
      '</dl><button type="button" id="copyGameLink">Copy game link</button><span id="gameLinkStatus" role="status"></span>';
  }

  async function showGame(sport, encodedReference) {
    const request = ++detailRequest;
    const summary = byId('gameSummary');
    const heading = byId('game-heading');
    const forecasts = byId('gameForecasts');
    const sportLink = byId('gameSportLink');
    heading.textContent = 'Game details';
    forecasts.replaceChildren();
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
    const game = isGame ? fixtures.find(entry => gameId(entry) === id) : null;
    const rawPicks = value.picks.filter(pick => isGame ? pickGameId(pick) === id && (!game || data.teamMatch(pick, game)) : String(pick.id) === id);
    if (sport === 'mlb' && game) {
      const legacy = data.officialMlbPick(value.picks.filter(pick => !pick.automated), game, slate);
      if (legacy && !rawPicks.includes(legacy)) rawPicks.push(legacy);
    }
    const picks = rawPicks.map(pick => withOutcome(pick, sport, slate))
      .sort((first, second) => Number(Boolean(first.automated)) - Number(Boolean(second.automated)));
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
    forecasts.innerHTML = picks.length ? picks.map(forecastDetail).join('') :
      '<p class="panel game-forecast">A pregame prediction has not been published for this game.</p>';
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
        escape(stats.scoreGames) + '</td><td>' + metric(stats.marginMae, 1) + '</td><td>' + metric(stats.totalMae, 1) + '</td></tr>';
    }).join('');
  }

  function performanceTable(league, title, models, name) {
    return '<div class="table-wrap" tabindex="0" role="region" aria-label="' + league + ' model results"><table><caption>' +
      escape(title) + '</caption><thead><tr><th scope="col">Model</th><th scope="col">Winner sample</th><th scope="col">Accuracy</th><th scope="col">Brier</th>' +
      '<th scope="col">Log loss</th><th scope="col">Score sample</th><th scope="col">Margin error</th><th scope="col">Total error</th></tr></thead><tbody>' +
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

  function shadowPerformance(picks, sport) {
    const models = Object.create(null);
    for (const pick of picks) {
      if (!pick.automated || !pick.home || !pick.away || !['win', 'loss', 'push'].includes(pick.status)) continue;
      const actual = score(pick, sport, 'actualScore');
      if (!actual || ![pick.home, pick.away].includes(pick.team)) continue;
      const home = pick.team === pick.home ? actual.team : actual.opponent;
      const away = pick.team === pick.home ? actual.opponent : actual.team;
      for (const [model, shadow] of Object.entries(pick.shadowPredictions || {})) {
        if (typeof shadow?.pickedHome !== 'boolean') continue;
        const status = home === away ? 'push' : (home > away) === shadow.pickedHome ? 'win' : 'loss';
        const probability = Number.isFinite(shadow.homeWinProbability) ?
          (shadow.pickedHome ? shadow.homeWinProbability : 1 - shadow.homeWinProbability) : null;
        const h = shadow.projectedHomeScore;
        const a = shadow.projectedAwayScore;
        const projected = Number.isFinite(h) && Number.isFinite(a) ? { team: h, opponent: a, total: h + a } : null;
        recordPerformance(models, model, status, probability, projected, { team: home, opponent: away, total: actual.total });
      }
    }
    return summarizedPerformance(models);
  }

  function recordPerformance(models, label, status, probability, projected, actual) {
    const row = models[label] ??= { winnerGames: 0, wins: 0, probs: 0, brierSum: 0, logLossSum: 0, scoreGames: 0, margin: 0, total: 0 };
    if (status !== 'push') {
      const won = Number(status === 'win');
      row.winnerGames++;
      row.wins += won;
      if (Number.isFinite(probability) && probability >= 0 && probability <= 1) {
        const safeProbability = Math.max(.000001, Math.min(.999999, probability));
        row.probs++;
        row.brierSum += (probability - won) ** 2;
        row.logLossSum -= Math.log(won ? safeProbability : 1 - safeProbability);
      }
    }
    if (projected && actual) {
      row.scoreGames++;
      row.margin += Math.abs((projected.team - projected.opponent) - (actual.team - actual.opponent));
      row.total += Math.abs(projected.total - actual.total);
    }
  }

  function summarizedPerformance(models) {
    return Object.fromEntries(Object.entries(models).map(([label, row]) => [label, {
      winnerGames: row.winnerGames, accuracy: row.winnerGames ? row.wins / row.winnerGames : null,
      brier: row.probs ? row.brierSum / row.probs : null, logLoss: row.probs ? row.logLossSum / row.probs : null,
      scoreGames: row.scoreGames, marginMae: row.scoreGames ? row.margin / row.scoreGames : null,
      totalMae: row.scoreGames ? row.total / row.scoreGames : null
    }]));
  }

  function calibrationTable(models, title) {
    const entries = Object.entries(models).flatMap(([key, model]) => (model.calibration || []).map(band => [key, band]));
    if (!entries.length) return '';
    const percent = val => Number.isFinite(val) ? (100 * val).toFixed(0) + '%' : '—';
    return '<details><summary>Probability calibration for ' + escape(title) + '</summary><div class="table-wrap" tabindex="0" role="region" aria-label="Probability calibration">' +
      '<table><thead><tr><th scope="col">Model</th><th scope="col">Range</th><th scope="col">Games</th><th scope="col">Average forecast</th><th scope="col">Actual win rate</th></tr></thead><tbody>' +
      entries.map(([key, band]) => '<tr><th scope="row">' + escape(replayName(key)) + '</th><td>' +
        percent(band.from) + '–' + percent(band.to) + '</td><td>' + escape(band.games) + '</td><td>' +
        percent(band.meanProbability) + '</td><td>' + percent(band.winRate) + '</td></tr>').join('') + '</tbody></table></div></details>';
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
    const selectedLeagues = performanceData.filter(({ sport }) => !league || sport === league);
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
      return { ...entry, live: livePerformance(seasonPicks, sport), shadow: shadowPerformance(seasonPicks, sport),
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

    performancePanel.innerHTML = groups.map(({ sport, valid, replay, live, shadow, windows }) => {
      const { label } = leagues[sport];
      const published = modelsMatching(live, model);
      const experimental = modelsMatching(shadow, model);
      const settled = Object.keys(published).length ? performanceTable(label, 'Settled published picks', published, modelName) :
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
      return '<article class="panel model-performance-sport"><h3>' + label + '</h3>' + settled +
        (Object.keys(experimental).length ? '<p>Experimental forecasts recorded before actual games. Sample sizes vary by candidate.</p>' +
          performanceTable(label, 'Settled model experiments', experimental, replayName) : '') +
        '<h4>Historical model comparisons</h4>' + (historical ? '<p>' +
          escape([replay.source, timestamp(replay.generatedAt), typeof replay.availabilityPolicy === 'string' ? replay.availabilityPolicy : '']
            .filter(Boolean).join(' · ')) + '</p>' + historical + statsCoverage :
          '<p>' + (replay ? 'No published historical results match these filters.' :
            'A comparable historical test report has not been published for this league.') + '</p>') + '</article>';
    }).join('');
  }

  async function loadPerformance() {
    if (loadingPerformance) return;
    loadingPerformance = true;
    if (!performanceData) performancePanel.textContent = 'Loading model results…';
    try {
      performanceData = await Promise.all(Object.keys(leagues).map(async sport => {
        const [detail, report] = await Promise.allSettled([leagueData(sport), read('model-performance-' + sport + '.json')]);
        const saved = detail.value;
        const picks = (saved?.picks || []).map(pick => withOutcome(pick, sport, saved.schedule));
        const replay = report.value?.schemaVersion === 1 ? report.value : null;
        return { sport, picks, replay, valid: saved?.valid };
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
    if (name === 'game') showGame(sport, id);
    else if (name === 'history') loadHistory();
    else if (name === 'seasons') loadPerformance();
  }
  window.addEventListener('hashchange', route);
  route();
})();
