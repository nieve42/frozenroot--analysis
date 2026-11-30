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
    'unrecorded': 'Version unrecorded'
  };
  const pendingReads = new Map();
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const normalized = value => String(value ?? '').trim().toLowerCase();
  const pickGameId = pick => String(pick?.gamePk ?? pick?.gameId ?? '');
  const gameId = game => String(game?.gamePk ?? game?.id ?? '');
  const modelName = version => Object.hasOwn(models, version) ? models[version] : (version ? String(version) : models.unrecorded);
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
      month: 'short', day: 'numeric', ...(options.year || isDay ? { year: 'numeric' } : {}),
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
    teamMatch: teamsMatch, modelName, pickType, fallbackName, timestamp, score, scoreValue, namedScore };
})();
