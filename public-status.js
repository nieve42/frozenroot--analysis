(() => {
  'use strict';

  const { escape, leagues, read, timestamp } = window.FrozenRootData;
  const outlet = document.getElementById('publicFeedStatus');
  const phases = { schedule: 'Schedules', predictions: 'Predictions', results: 'Results' };
  const quietMonths = { mlb: [12, 1], nfl: [3, 4, 5, 6, 7], nba: [7, 8], nhl: [7, 8] };
  let loading = false;

  function phaseState(phase, outsideSeason, now) {
    const updated = Date.parse(phase?.updatedAt);
    if (!Number.isFinite(updated)) return ['unavailable', 'Unavailable'];
    if (phase.status !== 'success' || now - updated > 30 * 3600000) return ['delayed', 'Delayed'];
    if (outsideSeason) return ['offseason', 'Out of season'];
    return ['operational', 'Operational'];
  }

  async function leagueStatus(sport, config, now, today) {
    const results = await Promise.allSettled([read('publication-status-' + sport + '.json'), read(config.schedule)]);
    const [publication, slate] = results.map(result => result.value);
    const current = sport === 'nfl' ? slate?.startDate <= today && today <= slate?.endDate : slate?.date === today;
    const empty = Array.isArray(slate?.games) && !slate.games.length && !slate.upcomingGames?.length;
    const outsideSeason = current && empty && quietMonths[sport].includes(Number(today.slice(5, 7)));
    const rows = Object.entries(phases).map(([key, label]) => {
      const phase = publication?.[key];
      const [state, name] = phaseState(phase, outsideSeason, now);
      return '<div><dt>' + label + '</dt><dd><span class="feed-state feed-' + state + '">' + name + '</span>' +
        '<small>' + escape(timestamp(phase?.updatedAt) || 'No successful refresh recorded') + '</small></dd></div>';
    }).join('');
    return '<article class="panel model-performance-sport"><h2>' + config.label + '</h2><dl class="feed-status-list">' +
      rows + '</dl></article>';
  }

  async function refresh() {
    if (loading || location.hash !== '#status') return;
    loading = true;
    try {
      const now = new Date();
      const today = window.FrozenRootSeason.localDate(now);
      const cards = await Promise.all(Object.entries(leagues).map(([sport, config]) => leagueStatus(sport, config, now, today)));
      outlet.innerHTML = cards.join('');
    } finally {
      loading = false;
    }
  }

  window.addEventListener('hashchange', refresh);
  setInterval(() => { if (!document.hidden) refresh(); }, 60000);
  refresh();
})();
