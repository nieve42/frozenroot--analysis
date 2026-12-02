(() => {
  'use strict';

  const { escape, leagues, percent } = window.FrozenRootData;
  const seasons = window.FrozenRootSeason;
  const byId = id => document.getElementById(id);
  const summary = byId('performanceSummary');
  const plot = byId('accuracyTrendPlot');
  const detail = byId('accuracyTrendDetail');
  const mode = byId('accuracyTrendMode');
  const range = byId('accuracyTrendRange');
  const league = byId('comparisonLeague');
  const metric = byId('comparisonMetric');
  const cutoff = byId('comparisonCutoff');
  const comparison = byId('modelComparisonPlot');
  const numbers = new Intl.NumberFormat('en-US');
  const shortDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const dayMs = 86400000;
  const pointsForWin = pick => Number(pick.status === 'win');
  const formatPct = value => Number.isFinite(value) ? percent(value) : '—';
  const ratings = {
    accuracy: { label: 'Accuracy', format: formatPct, value: model => model.accuracy, upper: 1 },
    brier: { label: 'Brier score', format: value => value.toFixed(3), value: model => model.brier, lower: true },
    score: { label: 'Team score error', format: value => value.toFixed(1), lower: true,
      value: model => [model.homeMae, model.awayMae].every(Number.isFinite) ? (model.homeMae + model.awayMae) / 2 : null },
  };
  let state;
  let points = [];

  function setOptions(select, values, fallback) {
    const previous = select.value;
    select.replaceChildren(...values.map(([key, label]) => new Option(label, key)));
    select.value = values.some(([key]) => key === previous) ? previous : fallback || values[0]?.[0] || '';
  }

  function publishedPicks() {
    return state.groups.flatMap(group => group.seasonPicks.filter(pick => pick.automated &&
      ['win', 'loss'].includes(pick.status) && (!state.model || state.version(pick.modelVersion) === state.model)));
  }

  function drawSummary(picks) {
    const wins = picks.reduce((sum, pick) => sum + pointsForWin(pick), 0);
    const accuracy = picks.length ? wins / picks.length : null;
    const probabilities = picks.filter(pick => Number.isFinite(pick.winProbability) && pick.winProbability >= 0 && pick.winProbability <= 1);
    const brier = probabilities.length ? probabilities.reduce((sum, pick) =>
      sum + (pick.winProbability - pointsForWin(pick)) ** 2, 0) / probabilities.length : null;
    const replaySample = state.groups.reduce((sum, group) => sum + (group.windows[0]?.commonGames || 0), 0);
    const stats = [
      ['Winner accuracy', formatPct(accuracy), numbers.format(picks.length) + ' graded published picks', accuracy],
      ['Published record', numbers.format(wins) + '–' + numbers.format(picks.length - wins), 'Correct – incorrect'],
      ['Probability error', Number.isFinite(brier) ? brier.toFixed(3) : '—', 'Brier score · ' + numbers.format(probabilities.length) + ' forecasts'],
      ['Replay sample', numbers.format(replaySample), 'Common matchups · earliest cutoff'],
    ];
    summary.innerHTML = stats.map(([label, value, note, gauge]) => '<article class="performance-kpi">' +
      '<div><h3>' + label + '</h3><strong>' + value + '</strong><p>' + note + '</p></div>' +
      (Number.isFinite(gauge) ? '<span class="accuracy-gauge" aria-hidden="true" style="--accuracy:' + (100 * gauge).toFixed(2) + '%"></span>' : '') +
      '</article>').join('');
  }

  function timeline(picks) {
    const now = Date.parse(seasons.localDate() + 'T00:00:00Z');
    const dated = picks.flatMap(pick => {
      const date = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(pick.date || '') ? pick.date + 'T00:00:00Z' : '');
      return Number.isFinite(date) && date <= now ? [{ date, won: pointsForWin(pick) }] : [];
    }).sort((a, b) => a.date - b.date);
    if (!dated.length) return [];
    const through = state.season ? dated.at(-1).date : now;
    const days = Number(range.value);
    const from = days ? through - (days - 1) * dayMs : dated[0].date;
    const slot = days === 7 ? dayMs : days ? 7 * dayMs : Math.max(7, Math.ceil((through - from) / dayMs / 16)) * dayMs;
    const bins = new Map();
    for (const pick of dated) {
      if (pick.date < from || pick.date > through) continue;
      const index = Math.floor((pick.date - from) / slot);
      const row = bins.get(index) || { date: from + index * slot, games: 0, wins: 0 };
      row.games++;
      row.wins += pick.won;
      bins.set(index, row);
    }
    return [...bins.values()].map(row => {
      const end = Math.min(through, row.date + slot - dayMs);
      const label = shortDate.format(row.date) + (end !== row.date ? '–' + shortDate.format(end) : '');
      return { position: row.date, label, axis: shortDate.format(row.date), games: row.games, value: row.wins / row.games };
    });
  }

  function replayWindow(group) {
    return group?.windows.find(window => String(window.hoursBeforeStart) === cutoff.value) || group?.windows[0];
  }

  function replayTimeline(group) {
    const report = group?.replay;
    const window = Object.values(report?.windows || {}).find(window => String(window.hoursBeforeStart) === cutoff.value);
    if (!window) return { data: [], name: '' };
    const key = state.model || 'v2';
    const years = [...new Set([...(report.seasons || []), ...Object.keys(window.bySeason || {}).map(Number)])]
      .filter(year => Number.isInteger(year) && (!state.season || year === Number(state.season))).sort((a, b) => a - b);
    const data = years.flatMap(year => {
      const bucket = window.bySeason?.[year] ?? report.bySeason?.[year]?.windows?.[
        Object.keys(report.windows).find(id => report.windows[id] === window)];
      const model = bucket?.models?.[key];
      return model && Number.isFinite(model.accuracy) && model.winnerGames > 0 ?
        [{ position: year, label: seasons.label(group.sport, year), axis: String(year), games: model.winnerGames, value: model.accuracy }] : [];
    });
    return { data, name: leagues[group.sport].label + ' · ' + state.name(key) + ' · ' + window.hoursBeforeStart + 'h replay' };
  }

  function selectPoint(index) {
    const item = points[index];
    if (!item) return;
    plot.querySelectorAll('[data-point]').forEach(button => {
      const current = Number(button.dataset.point) === index;
      button.classList.toggle('is-current', current);
      button.setAttribute('aria-pressed', String(current));
    });
    detail.textContent = item.label + ' · ' + formatPct(item.value) + ' accuracy · ' +
      numbers.format(item.games) + (item.games === 1 ? ' graded pick' : ' graded picks');
  }

  function drawTrend(group, live) {
    const historical = mode.value === 'replay';
    range.closest('label').hidden = historical;
    const replay = historical ? replayTimeline(group) : null;
    points = historical ? replay.data : timeline(live);
    byId('accuracyTrendScope').textContent = historical ? replay.name :
      (state.groups.length === 1 ? leagues[state.groups[0].sport].label : 'All leagues') +
      ' · Published picks' + (state.season ? ' · Season ' + state.season : '');
    if (!points.length) {
      plot.innerHTML = '<p class="insight-empty">' + (historical ? 'No replay results match this model and season.' :
        'No graded picks in this period. Try a longer range or adjust the filters.') + '</p>';
      detail.textContent = '';
      return;
    }
    const w = 560, h = 235, left = 46, right = w - 20, top = 16, bottom = h - 31;
    const first = points[0].position, last = points.at(-1).position;
    const X = position => first === last ? (left + right) / 2 : left + (right - left) * (position - first) / (last - first);
    const Y = value => bottom - (bottom - top) * value;
    const positions = points.map(point => [X(point.position), Y(point.value)]);
    const line = positions.map(([x, y], i) => (i ? 'L' : 'M') + x.toFixed(1) + ',' + y.toFixed(1)).join(' ');
    const area = positions.length > 1 ? line + ' L' + positions.at(-1)[0] + ',' + bottom + ' L' + positions[0][0] + ',' + bottom + ' Z' : '';
    const guides = [0, .25, .5, .75, 1].map(value => '<line x1="' + left + '" x2="' + right +
      '" y1="' + Y(value) + '" y2="' + Y(value) + '"></line><text x="' + (left - 7) + '" y="' + (Y(value) + 4) +
      '" text-anchor="end">' + formatPct(value) + '</text>').join('');
    const labelCount = Math.min(5, points.length);
    const labels = Array.from({ length: labelCount }, (_, i) => {
      const index = labelCount === 1 ? 0 : Math.round(i * (points.length - 1) / (labelCount - 1));
      const anchor = labelCount === 1 ? 'middle' : i === 0 ? 'start' : i === labelCount - 1 ? 'end' : 'middle';
      return '<text x="' + positions[index][0] + '" y="' + (h - 9) + '" text-anchor="' + anchor + '">' +
        escape(points[index].axis) + '</text>';
    }).join('');
    plot.innerHTML = '<div class="accuracy-plot"><svg viewBox="0 0 ' + w + ' ' + h + '" aria-hidden="true">' +
      '<defs><linearGradient id="accuracyGradient" x2="0" y2="100%"><stop stop-color="#79d8ff" stop-opacity=".24"></stop>' +
      '<stop offset="1" stop-color="#79d8ff" stop-opacity="0"></stop></linearGradient></defs>' + guides + labels +
      '<path d="' + area + '" fill="url(#accuracyGradient)"></path><path class="accuracy-line" d="' + line + '"></path></svg>' +
      positions.map(([x, y], i) => '<button type="button" class="accuracy-dot" data-point="' + i + '" style="left:' + (x / w * 100) +
        '%;top:' + (y / h * 100) + '%" aria-label="' + escape(points[i].label + ', ' + formatPct(points[i].value) + ', ' +
          points[i].games + ' graded picks') + '"><span aria-hidden="true"></span></button>').join('') + '</div>';
    selectPoint(points.length - 1);
  }

  function drawComparison(group) {
    const window = replayWindow(group);
    const mode = ratings[metric.value];
    const models = Object.entries(window?.models || {}).flatMap(([key, model]) => {
      const value = mode.value(model);
      return Number.isFinite(value) ? [{ key, value, sample: metric.value === 'score' ? model.scoreGames :
        metric.value === 'brier' ? model.probabilityGames : model.winnerGames }] : [];
    }).sort((a, b) => mode.lower ? a.value - b.value : b.value - a.value);
    byId('modelComparisonScope').textContent = window ? leagues[group.sport].label + ' · ' +
      numbers.format(window.commonGames) + ' common matchups · ' + window.hoursBeforeStart + 'h replay' : '';
    if (!models.length) {
      comparison.innerHTML = '<p class="insight-empty">No replay model has results for these filters.</p>';
      return;
    }
    const upper = mode.upper || Math.max(...models.map(model => model.value));
    comparison.innerHTML = '<ol class="model-bars">' + models.map(model => {
      const leading = model.value === models[0].value;
      const width = upper ? Math.min(100, model.value / upper * 100) : 0;
      return '<li class="' + (leading ? 'model-leading' : '') + '"><div><b>' + escape(state.name(model.key)) +
        '</b><strong>' + mode.format(model.value) + '</strong></div><span class="model-bar" aria-hidden="true">' +
        '<span style="width:' + width.toFixed(2) + '%"></span></span><small>' + numbers.format(model.sample) +
        ' graded</small></li>';
    }).join('') + '</ol>' +
      (mode.lower ? '<p class="insight-source">Lower is better' + (metric.value === 'score' ? ' · ' +
        leagues[group.sport].field.toLowerCase() + ' per team' : '') + '.</p>' : '');
  }

  function draw() {
    if (!state) return;
    const group = state.groups.find(group => group.sport === league.value);
    const windows = group?.windows.map(window => [String(window.hoursBeforeStart), window.hoursBeforeStart + 'h before game']) || [];
    setOptions(cutoff, windows);
    cutoff.disabled = windows.length < 2;
    const live = publishedPicks();
    drawSummary(live);
    drawTrend(group, live);
    drawComparison(group);
  }

  for (const input of [mode, range, league, metric, cutoff]) input.addEventListener('change', draw);
  for (const trigger of ['click', 'pointerover', 'focusin']) plot.addEventListener(trigger, event => {
    const button = event.target.closest('[data-point]');
    if (button) selectPoint(Number(button.dataset.point));
  });

  window.FrozenRootPerformance = {
    render(input) {
      state = input;
      const leaguesInView = state.groups.map(({ sport }) => [sport, leagues[sport].label]);
      setOptions(league, leaguesInView, leaguesInView.find(([sport]) => sport === 'nfl')?.[0]);
      league.disabled = leaguesInView.length < 2;
      draw();
    },
  };
})();
