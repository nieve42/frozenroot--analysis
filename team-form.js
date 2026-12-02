(() => {
  'use strict';

  const data = window.FrozenRootData;
  const { escape, normalized, score, scoreValue, pickGameId, gameId, timestamp, percent } = data;
  const localDay = window.FrozenRootSeason.localDate;
  const dayOnly = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '');
  const settled = new Set(['win', 'loss', 'push']);
  const metricDetails = {
    ops: ['Batting OPS', 3], strikeoutWalk: ['Pitching strikeouts minus walks', 1],
    yardsPerPlay: ['Offensive yards per play', 1], turnovers: ['Turnovers per game', 1, true],
    offEPA: ['Offensive EPA per play', 2], offRating: ['Offensive efficiency / 100 possessions', 1],
    defRating: ['Defensive efficiency / 100 possessions', 1, true], effectiveFG: ['Effective field goal percentage', 'percent'],
    shotShare: ['Shot share', 'percent'], savePct: ['Team save rate', 'percent'], powerPlayPct: ['Power-play conversion', 'percent'],
  };

  function cutoffFor(game, pick) {
    const now = Date.now();
    const source = game?.dateUTC || game?.startUTC || pick?.dateUTC || pick?.date;
    const cutoff = Date.parse(source);
    if (!Number.isFinite(cutoff) || cutoff > now) return { time: now, day: localDay(new Date(now)) };
    return { time: cutoff, day: dayOnly(source) ? source : localDay(new Date(cutoff)) };
  }

  function validResult(row, cutoff, target) {
    const time = Date.parse(row?.start);
    return row && row.gameId && row.gameId !== target && typeof row.opponent === 'string' &&
      Number.isFinite(time) && (dayOnly(row.start) ? row.start < cutoff.day : time < cutoff.time) &&
      scoreValue(row.scored) !== null && scoreValue(row.allowed) !== null;
  }

  function publishedFinals(sport, ledger, schedule, cutoff, target) {
    const fixtures = [...(schedule?.games || []), ...(schedule?.upcomingGames || [])];
    const scores = new Map();
    const observed = Date.parse(schedule?.updatedAt || schedule?.generatedAt || schedule?.fetchedAt || '');
    const key = (day, team, opponent) => day + ':' + [normalized(team), normalized(opponent)].sort().join(':');
    const add = (id, start, day, away, home, awayScore, homeScore) => {
      if (!id || id === target || !away || !home || awayScore === null || homeScore === null ||
          !(dayOnly(start) ? start < cutoff.day : Date.parse(start) < cutoff.time)) return;
      scores.set(id, { id, start, day, away, home, awayScore, homeScore });
    };
    if (Number.isFinite(observed) && observed <= cutoff.time) {
      for (const game of fixtures) {
        if (window.FrozenRootMatchups.gameState(game.status).key !== 'final') continue;
        const start = game.dateUTC || game.startUTC;
        if (Number.isFinite(Date.parse(start))) {
          add(gameId(game), start, localDay(new Date(start)), game.away, game.home, scoreValue(game.awayScore), scoreValue(game.homeScore));
        }
      }
    }
    const versioned = new Set([...scores.values()].map(game => key(game.day, game.away, game.home)));
    for (const pick of [...ledger].sort((a, b) => Number(Boolean(pickGameId(b))) - Number(Boolean(pickGameId(a))))) {
      const final = score(pick, sport, 'actualScore');
      if (!settled.has(pick.status) || !final) continue;
      const verified = Date.parse(pick.resultVerifiedAt);
      const available = Number.isFinite(verified) ? verified <= cutoff.time :
        dayOnly(pick.resultVerifiedOn) && pick.resultVerifiedOn < cutoff.day;
      if (!available) continue;
      const id = pickGameId(pick);
      const match = key(pick.date, pick.team, pick.opponent);
      if (!id && versioned.has(match) || id && scores.has(id)) continue;
      add(id || match, pick.dateUTC || pick.date, pick.date, pick.team, pick.opponent, final.team, final.opponent);
      versioned.add(match);
    }
    return [...scores.values()].sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
  }

  function recentFor(team, results) {
    const id = normalized(team);
    return results.filter(row => [row.away, row.home].some(name => normalized(name) === id)).slice(0, 5).map(row => {
      const away = normalized(row.away) === id;
      return { start: row.start, opponent: away ? row.home : row.away, scored: away ? row.awayScore : row.homeScore,
        allowed: away ? row.homeScore : row.awayScore };
    });
  }

  function sideSummary(league, team, rows, side) {
    const totals = rows.reduce((totals, row) => {
      totals[row.scored > row.allowed ? 'W' : row.scored < row.allowed ? 'L' : 'T']++;
      return totals;
    }, { W: 0, L: 0, T: 0 });
    const form = rows.length ? totals.W + 'W · ' + totals.L + 'L' + (totals.T ? ' · ' + totals.T + 'T' : '') : 'No verified results';
    return '<article class="recent-side recent-' + side + '"><header>' +
      data.teamMark(league, team.name, team.id) + '<div><h3>' + escape(team.name) + '</h3><span>' + form + '</span></div></header>' +
      (rows.length ? '<ul>' + rows.map(row => {
        const result = row.scored > row.allowed ? 'W' : row.scored < row.allowed ? 'L' : 'T';
        const day = dayOnly(row.start) ? row.start : localDay(new Date(row.start));
        const label = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
          .format(new Date(day + 'T12:00:00Z'));
        return '<li><span class="form-' + result.toLowerCase() + '">' + result + '</span><div><b>' + escape(row.opponent) +
          '</b><small>' + escape(label) + '</small></div><strong>' + row.scored + '–' + row.allowed + '</strong></li>';
      }).join('') + '</ul>' : '') + '</article>';
  }

  function comparisonRow(label, left, right, format, teams, lower = false) {
    const floor = Math.min(0, left, right);
    const range = Math.max(left, right) - floor;
    const width = value => range ? Math.max(0, Math.round(100 * (value - floor) / range)) : 0;
    const equal = format(left) === format(right);
    const edge = equal ? 'Even' : teams[(left > right) !== lower ? 0 : 1].name;
    return '<li class="team-metric"><div class="team-metric-values">' +
      '<strong>' + format(left) + '</strong><b>' + escape(label) + '</b><strong>' + format(right) + '</strong></div>' +
      '<div class="team-metric-bars" aria-hidden="true"><span><i style="width:' + width(left) + '%"></i></span>' +
      '<span><i style="width:' + width(right) + '%"></i></span></div>' +
      '<span class="team-metric-edge">' + (equal ? 'Even' : escape(edge) + ' edge') + (lower ? ' · Lower is better' : '') + '</span></li>';
  }

  function render(sport, game, pick, ledger, schedule) {
    const info = window.FrozenRootMatchups.matchup(sport, game, pick);
    const target = gameId(game) || pickGameId(pick);
    let cutoff = cutoffFor(game, pick);
    const saved = pick?.teamComparison;
    const recorded = Date.parse(saved?.recordedAt);
    const snapshot = typeof saved?.source === 'string' && Number.isFinite(recorded) && recorded <= cutoff.time &&
      normalized(saved.away?.team) === normalized(info.teams[0].name) && normalized(saved.home?.team) === normalized(info.teams[1].name);
    if (snapshot) cutoff = { time: recorded, day: localDay(new Date(recorded)) };
    const results = snapshot ? [] : publishedFinals(sport, ledger, schedule, cutoff, target);
    const recent = info.teams.map((team, index) => {
      if (!snapshot) return recentFor(team.name, results);
      const rows = saved[index === 0 ? 'away' : 'home'].recent;
      return Array.isArray(rows) ? rows.filter(row => validResult(row, cutoff, target)).slice(0, 5)
        .map(row => ({ ...row, scored: scoreValue(row.scored), allowed: scoreValue(row.allowed) })) : [];
    });
    const n = Math.min(...recent.map(rows => rows.length));
    const source = snapshot ? saved.source + ' · Captured ' + timestamp(saved.recordedAt) : 'Source: verified finals in published records';
    const title = '<div class="insight-heading"><div><h2>Team comparison</h2><p>' +
      (n ? 'Last ' + n + ' available verified ' + (n === 1 ? 'game' : 'games') + ' per team' : 'Verified pregame results') +
      '</p></div></div>';
    const form = '<div class="recent-form-grid">' + info.teams.map((team, i) => sideSummary(sport, team, recent[i], i ? 'home' : 'away')).join('') + '</div>';
    if (!n) return '<section class="game-insights">' + title + '<p class="insight-empty">There aren’t enough verified finals to compare both teams.</p>' +
      (recent.some(rows => rows.length) ? '<h2 class="recent-form-title">Recent form</h2>' + form : '') + '</section>';
    const average = (rows, field) => rows.slice(0, n).reduce((sum, row) => sum + row[field], 0) / n;
    const rate = rows => rows.slice(0, n).filter(row => row.scored > row.allowed).length / n;
    const unit = data.leagues[sport].field;
    const decimals = value => value.toFixed(1);
    const add = (name, left, right, formatter, lower) => comparisonRow(name, left, right, formatter, info.teams, lower);
    const additional = snapshot ? Object.entries(saved.metrics || {}).flatMap(([key, values]) => {
      const detail = metricDetails[key];
      if (!detail || values?.games !== n || ![values.away, values.home].every(Number.isFinite)) return [];
      return [add(detail[0], values.away, values.home, detail[1] === 'percent' ? percent : v => v.toFixed(detail[1]), detail[2])];
    }) : [];
    const rows = [
      add('Win rate', rate(recent[0]), rate(recent[1]), percent),
      add(unit + ' scored / game', average(recent[0], 'scored'), average(recent[1], 'scored'), decimals),
      add(unit + ' allowed / game', average(recent[0], 'allowed'), average(recent[1], 'allowed'), decimals, true),
      ...additional,
    ];
    return '<section class="game-insights">' + title + '<div class="team-comparison-box"><div class="team-metric-labels"><span>' +
      escape(info.teams[0].name) + '</span><span>' + escape(info.teams[1].name) +
      '</span></div><ul class="team-metric-list">' + rows.join('') + '</ul><p class="insight-source">' + escape(source) +
      '</p></div><h2 class="recent-form-title">Recent form</h2>' + form + '</section>';
  }

  window.FrozenRootTeamForm = { render };
})();
