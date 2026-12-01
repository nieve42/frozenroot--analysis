(() => {
  'use strict';

  const data = window.FrozenRootData;
  const { escape, gameId, gameHref, leagues, score, scoreValue, teamMark, percent } = data;
  const visitedFixtures = new Map();

  function gameState(value) {
    const status = String(value || '');
    if (/cancel|no game|abandon/i.test(status)) return { key: 'off', label: 'Canceled' };
    if (/postpon|suspend|delay/i.test(status)) return { key: 'off', label: status };
    if (/final|complet|closed|game over/i.test(status)) return { key: 'final', label: 'Final' };
    if (/in.?progress|live|halftime|quarter|period|intermission|overtime|shootout|top [0-9]|bottom [0-9]|[0-9](st|nd|rd|th)/i.test(status)) {
      return { key: 'live', label: 'Live' };
    }
    return { key: 'scheduled', label: status || 'Scheduled' };
  }

  function matchup(sport, game, pick, automatic) {
    const away = game?.away || pick?.away || pick?.team || 'Away';
    const home = game?.home || pick?.home || pick?.opponent || 'Home';
    const sidesKnown = Boolean(game?.away && game?.home || pick?.away && pick?.home);
    const teams = [
      { name: away, role: sidesKnown ? 'Away' : '', id: game?.awayTeamId ?? pick?.awayTeamId },
      { name: home, role: sidesKnown ? 'Home' : '', id: game?.homeTeamId ?? pick?.homeTeamId },
    ];
    const matches = data.teamMatch(pick, { away, home });
    const pickedAway = matches && data.normalized(pick.team) === data.normalized(away);
    const split = value => !matches || !value ? null : pickedAway ?
      [value.team, value.opponent] : [value.opponent, value.team];
    const savedFinal = ['win', 'loss', 'push'].includes(pick?.status);
    const state = gameState(game?.status || (savedFinal ? 'Final' : pick?.status === 'void' ? 'Canceled' : ''));
    const fixtureScore = [scoreValue(game?.awayScore), scoreValue(game?.homeScore)];
    const hasFixtureScore = fixtureScore.every(value => value !== null);
    const actual = state.key === 'final' && hasFixtureScore ? fixtureScore :
      savedFinal ? split(score(pick, sport, 'actualScore')) : null;
    const live = state.key === 'live' && hasFixtureScore ? fixtureScore : null;
    const modelPick = automatic || pick;
    const estimate = modelPick?.automated && data.teamMatch(modelPick, { away, home }) && data.validProbability(modelPick.winProbability) ?
      data.normalized(modelPick.team) === data.normalized(away) ? modelPick.winProbability : 1 - modelPick.winProbability : null;
    const time = game?.dateUTC || game?.startUTC || pick?.dateUTC || pick?.date;
    return { teams, state, actual, live, estimate, time, projection: split(score(pick, sport)) };
  }

  function stateBadge(state) {
    return '<span class="fixture-status fixture-status-' + state.key + '">' + escape(state.label) + '</span>';
  }

  function remember(sport, game, schedule) {
    if (!gameId(game)) return;
    const key = sport + ':' + gameId(game);
    visitedFixtures.set(key, { game, schedule: schedule || visitedFixtures.get(key)?.schedule });
  }

  function teamRow(sport, team, probability, points) {
    return '<div class="fixture-team-row">' + teamMark(sport, team.name, team.id) +
      '<span class="fixture-team-name"><b>' + escape(team.name) + '</b><small>' + escape(team.role) + '</small></span>' +
      (probability === null ? '' : '<span class="fixture-percent">' + percent(probability) + '</span>') +
      (points === undefined ? '' : '<strong class="fixture-points">' + points + '</strong>') + '</div>';
  }

  function compact(sport, game, pick, { favorite = false, title = '', automatic, schedule } = {}) {
    remember(sport, game, schedule);
    const info = matchup(sport, game, pick, automatic);
    const actual = info.live || info.actual;
    const link = gameHref(sport, game, pick);
    const result = { win: 'Correct pick', loss: 'Incorrect pick', push: 'Tie', void: 'Void' }[pick?.status];
    const label = title || (pick ? data.pickType(pick) + ' pick · ' + pick.team + (result ? ' · ' + result : '') :
      info.state.key === 'scheduled' ? 'Pick pending' : '');
    const projection = info.projection ? '<span><small>' + (pick.postStartLock ? 'Post-start' : 'Projected') +
      '</small> <b>' + info.projection.join(' – ') + '</b></span>' : '';
    const finalLabel = actual ? '<span class="fixture-score-label">' + (info.live ? 'Live score' : 'Final score') + '</span>' : '';
    const shares = info.estimate === null ? [null, null] : [info.estimate, 1 - info.estimate];
    const time = data.timestamp(info.time, { timeOnly: true });
    const tag = link ? 'a' : 'article';
    return '<' + tag + ' class="fixture-card' + (favorite ? ' fixture-favorite' : '') + '" data-sport="' + sport + '"' +
      (link ? ' href="' + escape(link) + '" aria-label="' + escape(info.teams[0].name + ' at ' + info.teams[1].name + ', matchup details') + '"' : '') +
      '><div class="fixture-card-top"><span class="fixture-league">' + leagues[sport].label + '</span>' +
      stateBadge(info.state) + '<time>' + escape(time || 'Time TBD') + '</time></div>' +
      '<div class="fixture-team-stack">' + info.teams.map((team, i) =>
        teamRow(sport, team, shares[i], actual?.[i])).join('') + '</div>' +
      (info.estimate === null ? '' : data.probabilityBar(info.estimate)) +
      '<div class="fixture-card-bottom"><div>' + (label ? '<span class="fixture-pick">' + escape(label) + '</span>' : '') +
      (info.estimate !== null && !pick?.automated ? '<span>Automatic win chances</span>' : '') +
      (favorite ? '<span class="fixture-star">★ Favorite</span>' : '') + projection + finalLabel + '</div>' +
      (link ? '<span class="fixture-arrow" aria-hidden="true">↗</span>' : '') + '</div></' + tag + '>';
  }

  function duel(sport, info, { showEstimate = true } = {}) {
    const shares = info.estimate === null ? [null, null] : [info.estimate, 1 - info.estimate];
    const team = (entry, index) => '<div class="duel-team">' + teamMark(sport, entry.name, entry.id) +
      '<b>' + escape(entry.name) + '</b>' + (entry.role ? '<small>' + escape(entry.role) + '</small>' : '') +
      (showEstimate && shares[index] !== null ? '<strong>' + percent(shares[index]) + '</strong>' : '') + '</div>';
    return '<div class="duel-teams">' + team(info.teams[0], 0) +
      '<span class="duel-versus" aria-hidden="true">VS</span>' + team(info.teams[1], 1) + '</div>';
  }

  window.FrozenRootMatchups = { gameState, matchup, stateBadge, compact, duel, saved: (sport, id) => visitedFixtures.get(sport + ':' + id) };
})();
