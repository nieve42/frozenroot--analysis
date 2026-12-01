(() => {
  'use strict';

  const data = window.FrozenRootData;
  const byId = id => document.getElementById(id);
  const { escape, leagues, gameHref, gameId, pickGameId, read, score, namedScore, timestamp } = data;
  const gamesView = byId('overviewGameView');
  const timezone = byId('overviewTimezone');
  const dateFilter = byId('overviewGameDate');
  const dateFilterLabel = byId('overviewGameDateLabel');
  const favorite = byId('overviewFavorite');
  let favoriteTeam = '';
  try { favoriteTeam = localStorage.getItem('frozen-root-favorite') || ''; } catch (_) {}
  const prior = new Map();
  const finalGame = game => /final|complete|closed|game over/i.test(game.status || '');
  const canceled = game => /cancel|abandon/i.test(game.status || '');
  const delayed = game => /postpon|suspend|delay/i.test(game.status || '');
  const fixtures = slate => [...(slate?.games || []), ...(slate?.upcomingGames || [])];
  const picks = ledger => Array.isArray(ledger?.picks) ? ledger.picks : [];
  const pulse = {
    schedule: 'Schedules',
    predictions: 'Predictions',
    results: 'Results'
  };
  let busy = false;
  let leaguesOnScreen;

  function automaticRecord(sport, ledger, schedule) {
    if (!Array.isArray(ledger?.picks)) return null;
    const current = ledger.picks.filter(pick => window.FrozenRootSeason.matches(sport, pick));
    const outcomes = current.map(pick => window.FrozenRootSportResult.get(pick, schedule, leagues[sport].field).status);
    const wins = outcomes.filter(outcome => outcome === 'win').length;
    const losses = outcomes.filter(outcome => outcome === 'loss').length;
    return { wins, losses, pending: outcomes.filter(outcome => outcome === 'pending').length,
      accuracy: wins + losses ? wins / (wins + losses) : null };
  }

  async function leagueSnapshot(sport, config) {
    try {
      const snapshot = await read('snapshot-' + sport + '.json');
      if (snapshot.schemaVersion === 1 && snapshot.sport === sport && snapshot.files?.[config.schedule]) {
        return snapshot;
      }
    } catch (_) {}

    const names = [config.schedule, config.official, 'auto-' + sport + '-picks.json', 'publication-status-' + sport + '.json'];
    const resolved = await Promise.allSettled(names.map(read));
    const files = Object.fromEntries(names.flatMap((name, index) =>
      resolved[index].status === 'fulfilled' ? [[name, resolved[index].value]] : []));
    return { files, records: { automatic: automaticRecord(sport, files[names[2]], files[config.schedule]) } };
  }

  function sportRecord(sport, config, snapshot) {
    const season = Number.isInteger(snapshot?.records?.season) ?
      window.FrozenRootSeason.label(sport, snapshot.records.season) : window.FrozenRootSeason.current(sport).label;
    const record = snapshot?.records?.automatic;
    const accuracy = Number.isFinite(record?.accuracy) ? (100 * record.accuracy).toFixed(1) + '%' : '—';
    const numbers = record ?
      '<div class="overview-record-numbers"><b>' + escape(record.wins) + '</b><span>W</span><i>–</i><b>' +
      escape(record.losses) + '</b><span>L</span></div><div class="overview-record-footer"><span>' + accuracy +
      ' accuracy</span><span>' + escape(record.wins + record.losses) + ' graded</span></div>' :
      '<div class="overview-record-numbers">—</div><p>Record unavailable</p>';
    return '<a href="#' + config.page + '" class="overview-record"><div class="overview-record-top"><span>' +
      config.label + '</span><span aria-hidden="true">↗</span></div><small>Automatic picks · ' +
      escape(season) + (snapshot?.stale ? ' · Last saved' : '') + '</small>' + numbers + '</a>';
  }

  function matchupPick(sport, game, files) {
    const config = leagues[sport];
    const official = picks(files[config.official]);
    const auto = picks(files['auto-' + sport + '-picks.json']);
    const id = gameId(game);
    const manual = sport === 'mlb' ? data.officialMlbPick(official, game, files[config.schedule]) :
      official.find(pick => id && pick.locked === true && pickGameId(pick) === id && data.teamMatch(pick, game));
    return manual || auto.find(pick => id && pick.automated === true && pickGameId(pick) === id) || null;
  }

  function matchupCard(sport, game, files) {
    const config = leagues[sport];
    const pick = matchupPick(sport, game, files);
    const settled = pick && window.FrozenRootSportResult.get(pick, files[config.schedule], config.field);
    const status = canceled(game) ? 'Canceled' : delayed(game) ? 'Awaiting reschedule' :
      finalGame(game) ? (settled?.status === 'win' ? 'Correct pick' : settled?.status === 'loss' ? 'Incorrect pick' : 'Final') :
      game.status || 'Scheduled';
    const projected = namedScore(pick, score(pick, sport));
    let actual = '';
    if (finalGame(game) && !canceled(game) && !delayed(game)) {
      const away = data.scoreValue(game.awayScore);
      const home = data.scoreValue(game.homeScore);
      if (away !== null && home !== null) {
        actual = game.away + ' ' + away + ', ' + game.home + ' ' + home;
      } else if (pick) actual = namedScore(pick, score({ ...pick, ...settled }, sport, 'actualScore'));
    }
    const href = gameHref(sport, game, pick);
    const label = pick?.postStartLock ? 'Post-start owner selection · excluded from pregame results' :
      pick ? data.pickType(pick) + ' pick · ' + pick.team : (finalGame(game) ? 'No published pick' : 'Pick pending');
    const version = pick?.automated ? data.modelName(pick.modelVersion) : '';
    const time = timestamp(game.dateUTC || game.startUTC) || 'Time to be announced';
    const hasFavorite = isFavorite(sport, game);
    const probability = pick?.automated && data.validProbability(pick.winProbability) && data.teamMatch(pick, game) ?
      pick.team === game.away ? pick.winProbability : 1 - pick.winProbability : null;
    const side = (key, sideLabel, share) => '<div class="card-team">' + data.teamMark(sport, game[key], game[key + 'TeamId']) +
      '<span><small>' + sideLabel + '</small><b>' + escape(game[key]) + '</b></span>' +
      (share === null ? '' : '<strong>' + data.percent(share) + '</strong>') + '</div>';
    return '<article class="overview-game' + (hasFavorite ? ' favorite-game' : '') + '"><div class="overview-game-top"><span>' + escape(status) +
      '</span><span>' + escape(time) + '</span></div><h3 class="sr-only">' + escape(game.away + ' at ' + game.home) + '</h3>' +
      side('away', 'Away', probability) + side('home', 'Home', probability === null ? null : 1 - probability) +
      (probability === null ? '' : data.probabilityBar(probability)) +
      '<p class="overview-game-pick">' + escape(label) + (hasFavorite ? ' · Favorite team' : '') + '</p>' +
      (projected ? '<p class="overview-game-score">' + (pick.postStartLock ? 'Post-start projection' : 'Projected score') +
        ' <strong>' + escape(projected) + '</strong></p>' : '') +
      (actual ? '<p class="overview-game-score">Final score <strong>' + escape(actual) + '</strong></p>' : '') +
      (version ? '<p class="overview-pick-type">' + escape(version) + '</p>' : '') +
      (href ? '<a href="' + escape(href) + '" class="overview-game-link" aria-label="View ' + escape(game.away + ' at ' + game.home) +
        ' game details">Game details <span aria-hidden="true">→</span></a>' : '') + '</article>';
  }

  function freshness(sport, snapshot, slate) {
    const publication = snapshot.files['publication-status-' + sport + '.json'];
    const items = Object.entries(pulse).flatMap(([key, label]) => {
      const entry = publication?.[key];
      const time = timestamp(entry?.updatedAt);
      if (entry?.status === 'failure') return [label + ' refresh failed' + (time ? ' (last updated ' + time + ')' : '')];
      return time ? [label + ' updated ' + time] : [];
    });
    if (items.length) return items.join(' | ');
    const time = timestamp(slate?.fetchedAt || slate?.generatedAt || slate?.lastUpdated);
    return time ? 'Schedule source updated ' + time : '';
  }

  function sportSchedule(sport, config, snapshot, today) {
    const shell = '<section class="overview-sport-feed"><div class="overview-feed-top"><h3>' +
      config.label + '</h3><a href="#' + config.page + '">Full schedule <span aria-hidden="true">→</span></a></div>';
    const files = snapshot?.files;
    const slate = files?.[config.schedule];
    if (!Array.isArray(slate?.games)) return shell + '<p class="overview-empty">Schedule unavailable.</p></section>';
    const dayOf = game => {
      const start = new Date(game.dateUTC || game.startUTC);
      return Number.isFinite(start.getTime()) ? window.FrozenRootSeason.localDate(start) : slate.date;
    };
    const startTime = game => String(game.dateUTC || game.startUTC || '');
    const sorted = [...new Map(fixtures(slate).map(game => [gameId(game) || startTime(game) + game.away + game.home, game])).values()]
      .sort((left, right) => startTime(left).localeCompare(startTime(right)));
    const view = gamesView.value;
    const selectedDate = dateFilter.value || today;
    let matching;
    if (view === 'finished') matching = sorted.filter(game => finalGame(game) && !canceled(game) && !delayed(game)).reverse();
    else if (view === 'today' || view === 'date') matching = sorted.filter(game => dayOf(game) === (view === 'today' ? today : selectedDate));
    else matching = sorted.filter(game => dayOf(game) >= today && !finalGame(game) && !canceled(game));
    matching.sort((first, second) => Number(isFavorite(sport, second)) - Number(isFavorite(sport, first)));
    const stale = snapshot.stale || (sport === 'nfl' ? slate.endDate < today : slate.date && slate.date < today);
    const meta = [stale ? 'Showing the last available schedule.' : '', freshness(sport, snapshot, slate)].filter(Boolean).join(' ');
    const empty = stale && view !== 'finished' ? 'Awaiting the latest schedule.' :
      view === 'finished' ? 'No finals in the published schedule.' :
        view === 'today' || view === 'date' ? 'No games in the published schedule for this date.' :
          'No upcoming games in the published schedule.';
    return shell + (meta ? '<p class="overview-feed-meta">' + escape(meta) + '</p>' : '') +
      (matching.length ? '<div class="overview-game-list">' +
        matching.slice(0, view === 'next' ? 2 : 4).map(game => matchupCard(sport, game, files)).join('') + '</div>' :
        '<p class="overview-empty">' + escape(empty) + '</p>') + '</section>';
  }

  function isFavorite(sport, game) {
    return [game.home, game.away].some(name => sport + ':' + name === favoriteTeam);
  }

  function drawFavorites() {
    const choices = new Map();
    for (const [sport, config] of Object.entries(leagues)) {
      for (const game of fixtures(leaguesOnScreen[sport]?.files[config.schedule])) {
        for (const team of [game.home, game.away]) {
          if (team && !/\btbd$/i.test(team)) choices.set(sport + ':' + team, config.label + ' · ' + team);
        }
      }
    }
    if (favoriteTeam && !choices.has(favoriteTeam)) {
      const split = favoriteTeam.indexOf(':');
      choices.set(favoriteTeam, favoriteTeam.slice(0, split).toUpperCase() + ' · ' + favoriteTeam.slice(split + 1));
    }
    favorite.replaceChildren(new Option('No favorite', ''), ...[...choices].sort((a, b) => a[1].localeCompare(b[1]))
      .map(([value, label]) => new Option(label, value)));
    favorite.value = favoriteTeam;
  }

  function draw() {
    if (!leaguesOnScreen) return;
    drawFavorites();
    const today = window.FrozenRootSeason.localDate();
    byId('overviewDate').textContent = timestamp(today) + ' · Pacific calendar';
    byId('overviewRecords').innerHTML = Object.entries(leagues).map(([sport, config]) =>
      sportRecord(sport, config, leaguesOnScreen[sport])).join('');
    byId('overviewFeed').innerHTML = Object.entries(leagues).map(([sport, config]) =>
      sportSchedule(sport, config, leaguesOnScreen[sport], today)).join('');
    const unavailable = Object.keys(leagues).filter(sport => !leaguesOnScreen[sport]?.files[leagues[sport].schedule]);
    const note = unavailable.length ? 'Schedule unavailable for ' + unavailable.map(sport => leagues[sport].label).join(', ') + '.' :
      'Update times reflect when each source last published its data.';
    if (byId('overviewDataNote').textContent !== note) byId('overviewDataNote').textContent = note;
  }

  async function refresh() {
    if (busy || !['', '#overview'].includes(location.hash)) return;
    busy = true;
    try {
      const entries = await Promise.all(Object.entries(leagues).map(async ([sport, config]) => {
        const next = await leagueSnapshot(sport, config);
        if (next.files[config.schedule]) prior.set(sport, next);
        return [sport, next.files[config.schedule] || !prior.has(sport) ? next : { ...prior.get(sport), stale: true }];
      }));
      leaguesOnScreen = Object.fromEntries(entries);
      draw();
    } finally {
      busy = false;
    }
  }

  try { timezone.value = localStorage.getItem('frozen-root-timezone') === 'local' ? 'local' : 'pacific'; } catch (_) {}
  timezone.addEventListener('change', () => {
    try { localStorage.setItem('frozen-root-timezone', timezone.value); } catch (_) {}
    draw();
  });
  gamesView.addEventListener('change', () => {
    dateFilterLabel.hidden = gamesView.value !== 'date';
    if (!dateFilter.value) dateFilter.value = window.FrozenRootSeason.localDate();
    draw();
  });
  dateFilter.addEventListener('change', draw);
  favorite.addEventListener('change', () => {
    favoriteTeam = favorite.value;
    try { localStorage.setItem('frozen-root-favorite', favoriteTeam); } catch (_) {}
    draw();
  });
  window.addEventListener('hashchange', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 5 * 60 * 1000);
  refresh();
})();
