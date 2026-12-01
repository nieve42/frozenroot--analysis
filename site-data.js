(() => {
  'use strict';

  const leagues = {
    mlb: { label: 'MLB', field: 'Runs', page: 'dashboard', schedule: 'schedule.json', official: 'site.json' },
    nfl: { label: 'NFL', field: 'Points', page: 'football', schedule: 'nfl-schedule.json', official: 'nfl-picks.json' },
    nba: { label: 'NBA', field: 'Points', page: 'basketball', schedule: 'nba-schedule.json', official: 'nba-picks.json' },
    nhl: { label: 'NHL', field: 'Goals', page: 'hockey', schedule: 'nhl-schedule.json', official: 'nhl-picks.json' }
  };
  const models = {
    'score-form-v1': 'Original scoring model',
    'mlb-score-form-v1': 'Original scoring model',
    'score-baseline-v2': 'Version 2.0 scoring baseline',
    'ensemble-v2': 'Version 2.0',
    'advanced-v3': 'Version 3.0',
    'elo-v4': 'Elo team ratings',
    'team-scoring-v2': 'Team scoring model',
    'independent-score-v4': 'Independent margin and total model',
    'unrecorded': 'Version unrecorded'
  };
  const pendingReads = new Map();
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const normalized = value => String(value ?? '').trim().toLowerCase();
  const pickGameId = pick => String(pick?.gamePk ?? pick?.gameId ?? '');
  const gameId = game => String(game?.gamePk ?? game?.id ?? '');
  const modelName = version => Object.hasOwn(models, version) ? models[version] : (version ? String(version) : models.unrecorded);
  const espnTeamCodes = {
    nfl: 'atl buf chi cin cle dal den det gb ten ind kc lv lar mia min ne no nyg nyj phi ari pit lac sf sea tb wsh car jax bal hou',
    nba: 'atl bos no chi cle dal den det gs hou ind lac lal mia mil min bkn ny orl phi phx por sac sa okc utah wsh tor',
    nhl: 'bos buf det fla mtl ott tb tor car cbj nj nyi nyr phi pit wsh chi col dal min nsh stl wpg ana cgy edm la sj sea van vgk'
  };
  const nbaLegacyCodes = { 3: 'no', 17: 'bkn', 25: 'okc', 29: 'mem', 30: 'cha' };
  const nhlCodes = { 1:'bos', 2:'buf', 3:'cgy', 4:'chi', 5:'col', 6:'dal', 7:'det', 8:'edm', 9:'car', 10:'fla', 11:'la', 12:'ana', 13:'tor', 14:'mtl', 15:'nj', 16:'nyi', 17:'nyr', 18:'ott', 19:'phi', 20:'pit', 21:'sj', 22:'sea', 23:'stl', 24:'van', 25:'wsh', 26:'ari', 27:'nsh', 28:'wpg', 29:'cbj', 30:'min', 54:'vgk', 55:'sea', 59:'utah', 129764:'utah' };
  const teamCodes = { 'Boston Celtics': 'bos', 'Los Angeles Lakers': 'lal' };

  function teamMark(sport, name, id) {
    const numeric = /^\d+$/.test(id ?? '') ? Number(id) : null;
    const code = sport === 'nhl' ? nhlCodes[numeric] :
      (sport === 'nba' ? nbaLegacyCodes[numeric] : null) || espnTeamCodes[sport]?.split(' ')[numeric - 1];
    const short = String(name || '').trim().split(/\s+/).slice(-1).join('').slice(0, 3).toUpperCase();
    const logo = sport === 'mlb' && numeric ? 'https://www.mlbstatic.com/team-logos/' + numeric + '.svg' :
      (code || teamCodes[name]) ? 'https://a.espncdn.com/i/teamlogos/' + sport + '/500/' + (code || teamCodes[name]) + '.png' : '';
    return '<span class="team-mark" aria-hidden="true"><span>' + escape(short) + '</span>' +
      (logo ? '<img src="' + escape(logo) + '" alt="" loading="lazy" decoding="async">' : '') + '</span>';
  }

  const validProbability = value => Number.isFinite(value) && value >= .5 && value <= 1;
  const percent = value => (value * 100).toFixed(1).replace(/\.0$/, '') + '%';

  function probabilityBar(left) {
    return '<div class="probability-bar" aria-hidden="true"><span style="width:' + percent(left) + '"></span></div>';
  }

  document.addEventListener('error', event => {
    if (event.target.matches?.('.team-mark img')) event.target.hidden = true;
  }, true);
  const pickType = pick => pick?.automated ? 'Automatic' : pick?.postStartLock ? 'Post-start owner lock' :
    pick?.ownerConfirmedPregameBet ? 'Owner-confirmed' : 'Official Root';
  const scoreValue = value => {
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  const fallbackReasons = {
    'insufficient-history': 'The advanced model had too few eligible games to validate.',
    'chronological-validation': 'The advanced model did not improve results in the chronological validation test.'
  };
  const fallbackName = reason => Object.hasOwn(fallbackReasons, reason) ? fallbackReasons[reason] : (reason || '');

  function read(file) {
    const existing = pendingReads.get(file);
    if (existing && (existing.loading || Date.now() - existing.finishedAt < 45000)) return existing.promise;
    const entry = { loading: true };
    entry.promise = fetch('./' + file, { cache: 'no-cache' }).then(response => {
      if (!response.ok) throw new Error(file + ' unavailable');
      return response.json();
    }).then(data => {
      entry.finishedAt = Date.now();
      entry.loading = false;
      return data;
    }).catch(error => {
      pendingReads.delete(file);
      throw error;
    });
    pendingReads.set(file, entry);
    return entry.promise;
  }

  function teamsMatch(pick, game) {
    const team = normalized(pick?.team);
    const opponent = normalized(pick?.opponent);
    const away = normalized(game?.away);
    const home = normalized(game?.home);
    return Boolean(team && opponent && away && home && away !== home &&
      ((team === away && opponent === home) || (team === home && opponent === away)));
  }

  function officialMlbPick(picks, game, slate) {
    if (!Array.isArray(picks)) return null;
    const id = gameId(game);
    const official = picks.filter(pick => pick.locked === true && teamsMatch(pick, game));
    const exact = id && official.find(pick => pickGameId(pick) === id);
    if (exact) return exact;
    const date = slate?.date;
    const legacy = official.filter(pick => !pickGameId(pick) && pick.date === date);
    if (!date || !Array.isArray(slate.games) || legacy.length !== 1) return null;
    const candidates = slate.games.filter(candidate => teamsMatch(legacy[0], candidate));
    return candidates.length === 1 ? legacy[0] : null;
  }

  function gameHref(sport, game, pick) {
    const id = gameId(game) || pickGameId(pick);
    const reference = id ? 'game-' + id : pick?.id ? 'pick-' + pick.id : '';
    return leagues[sport] && reference ? '#game/' + sport + '/' + encodeURIComponent(reference) : '';
  }

  function timestamp(value, options = {}) {
    if (typeof value !== 'string' || !value) return '';
    const isDay = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const date = new Date(isDay ? value + 'T12:00:00Z' : value);
    if (!Number.isFinite(date.getTime())) return '';
    let local = false;
    try { local = localStorage.getItem('frozen-root-timezone') === 'local'; } catch (_) {}
    return new Intl.DateTimeFormat('en-US', {
      ...(options.timeOnly && !isDay ? {} : { month: 'short', day: 'numeric' }),
      ...(options.year || isDay ? { year: 'numeric' } : {}),
      ...(isDay ? { timeZone: 'UTC' } : {
        hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
        ...(local && !options.pacific ? {} : { timeZone: 'America/Los_Angeles' })
      })
    }).format(date);
  }

  function score(pick, sport, field = 'projectedScore') {
    const unit = leagues[sport]?.field;
    const team = scoreValue(pick?.[field]?.['team' + unit]);
    const opponent = scoreValue(pick?.[field]?.['opponent' + unit]);
    return team !== null && opponent !== null ?
      { team, opponent, total: team + opponent } : null;
  }

  function namedScore(pick, values) {
    return values ? `${pick.team} ${values.team}, ${pick.opponent} ${values.opponent}` : '';
  }

  window.FrozenRootData = { leagues, read, escape, normalized, gameId, pickGameId, gameHref, officialMlbPick,
    teamMatch: teamsMatch, modelName, pickType, fallbackName, timestamp, score, scoreValue, namedScore,
    teamMark, validProbability, percent, probabilityBar };
})();
