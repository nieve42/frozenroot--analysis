(() => {
  'use strict';

  const data = window.FrozenRootData;
  const byId = id => document.getElementById(id);
  const { escape, leagues, gameHref, gameId, pickGameId, read, timestamp } = data;
  const ui = window.FrozenRootMatchups;
  const gamesView = byId('overviewGameView');
  const timezone = byId('overviewTimezone');
  const dateFilter = byId('overviewGameDate');
  const calendar = byId('overviewCalendar');
  const leagueFilter = byId('overviewLeague');
  const seasons = window.FrozenRootSeason;
  const calendarDay = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' });
  const titleDay = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const favorite = byId('overviewFavorite');
  let favoriteTeam = '';
  try { favoriteTeam = localStorage.getItem('frozen-root-favorite') || ''; } catch (_) {}
  const prior = new Map();
  const fixtures = slate => [...(slate?.games || []), ...(slate?.upcomingGames || [])];
  const picks = ledger => Array.isArray(ledger?.picks) ? ledger.picks : [];
  const jumpDay = (day, offset) => new Date(Date.parse(day + 'T12:00:00Z') + offset * 86400000).toISOString().slice(0, 10);
  const gameStart = game => String(game.dateUTC || game.startUTC || '');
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
    const season = Number.isInteger(snapshot?.records?.season) ? seasons.label(sport, snapshot.records.season) : seasons.current(sport).label;
    const record = snapshot?.records?.automatic;
    const accuracy = Number.isFinite(record?.accuracy) ? data.percent(record.accuracy) : '—';
    return '<a class="overview-record" href="#' + config.page + '"><div><b>' + config.label + '</b>' +
      '<small>' + escape(season + (snapshot?.stale ? ' · Last saved' : '')) + '</small></div>' +
      '<span class="record-wins">' + escape(record?.wins ?? '—') + '</span>' +
      '<span class="record-losses">' + escape(record?.losses ?? '—') + '</span><strong>' + accuracy + '</strong></a>';
  }

  function matchupPick(sport, game, files) {
    const config = leagues[sport];
    const official = picks(files[config.official]);
    const auto = picks(files['auto-' + sport + '-picks.json']);
    const id = gameId(game);
    const manual = sport === 'mlb' ? data.officialMlbPick(official, game, files[config.schedule]) :
      official.find(pick => id && pick.locked === true && pickGameId(pick) === id && data.teamMatch(pick, game));
    const automatic = auto.find(pick => id && pick.automated === true && pickGameId(pick) === id && data.teamMatch(pick, game));
    const pick = manual || automatic;
    return { automatic, pick: pick && { ...pick, ...window.FrozenRootSportResult.get(pick, files[config.schedule], config.field) } };
  }

  function scheduleEntries(today) {
    const entries = Object.entries(leagues).flatMap(([sport, config]) => {
      if (leagueFilter.value && leagueFilter.value !== sport) return [];
      const files = leaguesOnScreen[sport]?.files;
      const slate = files?.[config.schedule];
      return [...new Map(fixtures(slate).map(game => [gameId(game) || gameStart(game) + game.away + game.home, game])).values()]
        .map(game => {
          const start = Date.parse(gameStart(game));
          const day = Number.isFinite(start) ? seasons.localDate(new Date(start)) : slate.date;
          return { sport, game, day, start, ...matchupPick(sport, game, files), state: ui.gameState(game.status).key };
        });
    }).sort((first, second) => (first.start || Infinity) - (second.start || Infinity));
    const selectedDate = dateFilter.value || today;
    let title = 'Today’s slate';
    let matching = entries.filter(entry => entry.day === selectedDate);
    if (gamesView.value === 'finished') {
      title = 'Recent finals';
      matching = entries.filter(entry => entry.state === 'final').reverse();
    } else if (gamesView.value === 'next') {
      title = 'Upcoming games';
      matching = entries.filter(entry => entry.day >= today && ['live', 'scheduled'].includes(entry.state));
    } else if (selectedDate !== today) title = 'Games on ' + titleDay.format(new Date(selectedDate + 'T12:00:00Z'));
    if (!matching.length && gamesView.value === 'today') {
      const latest = entries.filter(entry => entry.day && entry.day < today).at(-1)?.day;
      if (latest) {
        title = 'Last published slate';
        matching = entries.filter(entry => entry.day === latest);
      }
    }
    return { matching, title };
  }

  function feature(entry) {
    if (!entry) return '<div class="feature-empty"><span aria-hidden="true">❄</span><h2>No matchups on this slate</h2><p>Choose another day or check upcoming games.</p><button type="button" id="overviewUpcoming">See upcoming games</button></div>';
    const { sport, game, pick, automatic } = entry;
    const info = ui.matchup(sport, game, pick, automatic);
    const href = gameHref(sport, game, pick);
    const result = info.live || info.actual || info.projection;
    const label = info.live ? 'Live score' : info.actual ? 'Final score' : info.projection ? 'Projected final score' : 'Pregame forecast';
    const content = '<div class="feature-top"><span>' + leagues[sport].label + ' <i></i> Featured matchup</span>' + ui.stateBadge(info.state) + '</div>' +
      ui.duel(sport, info) + '<div class="feature-score"><small>' + label + '</small><strong>' +
      (result ? result.join(' – ') : 'Pending') + '</strong></div>' +
      (info.estimate === null ? '' : data.probabilityBar(info.estimate) +
        '<span class="feature-estimate-label">Automatic win probability</span>') +
      '<div class="feature-bottom"><div><span>' + escape(timestamp(info.time) || 'Time to be announced') + '</span>' +
      (pick ? '<small>' + escape(data.pickType(pick) + ' pick · ' + pick.team) + '</small>' : '') + '</div>' +
      (href ? '<strong class="feature-action">View matchup <span aria-hidden="true">↗</span></strong>' : '') + '</div>';
    return href ? '<a class="feature-duel" data-sport="' + sport + '" href="' + escape(href) + '">' + content + '</a>' :
      '<article class="feature-duel" data-sport="' + sport + '">' + content + '</article>';
  }

  function drawCalendar(today) {
    const selected = dateFilter.value || today;
    const focusDay = calendar.contains(document.activeElement) && document.activeElement.dataset.day;
    calendar.innerHTML = Array.from({ length: 7 }, (_, index) => {
      const day = jumpDay(selected, index - 3);
      const date = new Date(day + 'T12:00:00Z');
      return '<button type="button" data-day="' + day + '" aria-label="' + escape(titleDay.format(date)) +
        '" aria-pressed="' + (day === selected) + '"' + (day === today ? ' aria-current="date"' : '') + '><small>' +
        (day === today ? 'Today' : calendarDay.format(date)) + '</small><strong>' + date.getUTCDate() + '</strong></button>';
    }).join('');
    if (focusDay) calendar.querySelector('[data-day="' + focusDay + '"]')?.focus({ preventScroll: true });
  }

  function selectDay(day) {
    if (!day) return;
    dateFilter.value = day;
    gamesView.value = day === seasons.localDate() ? 'today' : 'date';
    draw();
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
    const today = seasons.localDate();
    if (!dateFilter.value) dateFilter.value = today;
    drawCalendar(today);
    byId('overviewDate').textContent = titleDay.format(new Date(dateFilter.value + 'T12:00:00Z')) + ' · Pacific schedule';
    if (!leaguesOnScreen) return;
    drawFavorites();
    const { matching, title } = scheduleEntries(today);
    const priority = { live: 0, scheduled: 1, final: 2, off: 3 };
    const featured = [...matching].sort((first, second) => priority[first.state] - priority[second.state] ||
      Number(isFavorite(second.sport, second.game)) - Number(isFavorite(first.sport, first.game)))[0];
    byId('overviewFeature').innerHTML = feature(featured);
    byId('slate-list-title').textContent = title;
    const live = matching.filter(entry => entry.state === 'live').length;
    byId('overviewSlateCount').textContent = matching.length + (matching.length === 1 ? ' game' : ' games') + (live ? ' · ' + live + ' live' : '');
    let priorDate;
    byId('overviewFeed').innerHTML = matching.length ? matching.map(({ sport, game, pick, automatic, day }) => {
      const label = day && day !== priorDate ? '<h3 class="slate-day-label">' + escape(titleDay.format(new Date(day + 'T12:00:00Z'))) + '</h3>' : '';
      priorDate = day;
      return label + ui.compact(sport, game, pick, { automatic, favorite: isFavorite(sport, game) });
    }).join('') : '<p class="slate-no-games">No games in the published schedule for this view.</p>';
    byId('overviewRecords').innerHTML = '<div class="record-columns" aria-hidden="true"><span>League</span><span>W</span><span>L</span><span>Accuracy</span></div>' +
      Object.entries(leagues).map(([sport, config]) => sportRecord(sport, config, leaguesOnScreen[sport])).join('');
    const unavailable = Object.keys(leagues).filter(sport => !leaguesOnScreen[sport]?.files[leagues[sport].schedule]);
    byId('overviewDataNote').textContent = unavailable.length ? 'Schedule unavailable for ' + unavailable.map(sport => leagues[sport].label).join(', ') + '.' : '';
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
    if (gamesView.value === 'today') dateFilter.value = seasons.localDate();
    draw();
  });
  dateFilter.addEventListener('change', () => selectDay(dateFilter.value));
  leagueFilter.addEventListener('change', draw);
  calendar.addEventListener('click', event => selectDay(event.target.closest('button[data-day]')?.dataset.day));
  byId('overviewPrevWeek').addEventListener('click', () => selectDay(jumpDay(dateFilter.value || seasons.localDate(), -7)));
  byId('overviewNextWeek').addEventListener('click', () => selectDay(jumpDay(dateFilter.value || seasons.localDate(), 7)));
  byId('overviewFeature').addEventListener('click', event => {
    if (event.target.id === 'overviewUpcoming') {
      gamesView.value = 'next';
      draw();
      gamesView.focus();
    }
  });
  favorite.addEventListener('change', () => {
    favoriteTeam = favorite.value;
    try { localStorage.setItem('frozen-root-favorite', favoriteTeam); } catch (_) {}
    draw();
  });
  window.addEventListener('hashchange', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 5 * 60 * 1000);
  draw();
  refresh();
})();
