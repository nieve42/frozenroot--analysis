/* Frozen Root Prediction System — verified MLB slate plus frozen automatic and official picks. */
(() => {
  'use strict';
  const box = document.getElementById('todayGames');
  if (!box) return;
  const dateLabel = document.getElementById('scheduleDate');
  const meta = document.getElementById('scheduleMeta');
  const localDate = () => {
    const parts = new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', year:'numeric', month:'2-digit', day:'2-digit'}).formatToParts(new Date());
    const part = name => parts.find(p => p.type === name)?.value || '';
    return part('year') + '-' + part('month') + '-' + part('day');
  };
  const gameFromAPI = g => ({
    gamePk: g.gamePk,
    away: g.teams?.away?.team?.name || 'Away TBD',
    home: g.teams?.home?.team?.name || 'Home TBD',
    awayTeamId: g.teams?.away?.team?.id,
    homeTeamId: g.teams?.home?.team?.id,
    startUTC: g.gameDate || null,
    status: g.status?.detailedState || 'Scheduled',
    series: g.seriesDescription || '',
    gameType: g.gameType || '',
    gameNumber: g.seriesGameNumber || null,
    awayScore: g.teams?.away?.score ?? null,
    homeScore: g.teams?.home?.score ?? null
  });
  async function getSchedule(day) {
    // Prefer live MLB data; a final result need not wait for the next scheduled GitHub publication.
    let saved=null;
    try {
      const payload=await window.FrozenRootData.read('schedule.json');
      if(payload.date===day && Array.isArray(payload.games))saved=payload;
    } catch (_) {}
    try {
      const endpoint='https://statsapi.mlb.com/api/v1/schedule?sportId=1&date='+encodeURIComponent(day);
      const response=await fetch(endpoint,{cache:'no-store'});
      if(!response.ok)throw Error('Live MLB schedule not available');
      const data=await response.json();
      if(!Array.isArray(data.dates))throw Error('Unexpected MLB schedule response');
      return {date:day,fetchedAt:new Date().toISOString(),source:'MLB Stats API (live)',
        games:data.dates.flatMap(d=>Array.isArray(d.games)?d.games.map(gameFromAPI):[])};
    } catch(error){
      if(saved)return saved;
      throw error;
    }
  }
  function render(data, picks, autoPicks) {
    if (data.date !== localDate()) return;
    const today = localDate();
    dateLabel.textContent = new Date(today + 'T12:00:00').toLocaleDateString('en-US', {month:'short',day:'numeric',year:'numeric'}).toUpperCase();
    const timestamp = data.fetchedAt ? new Date(data.fetchedAt) : null;
    meta.textContent = 'SCHEDULE SOURCE: MLB STATS API' + (timestamp && !isNaN(timestamp.getTime()) ? '  ·  Checked ' + timestamp.toLocaleString('en-US',{timeZone:'America/Los_Angeles',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}) + ' PT' : '');
    if (!data.games.length) {
      box.innerHTML = '<div class="panel schedule-empty">No MLB games listed for today. No pending picks have been created.</div>';
      return;
    }
    const ordered = [...data.games].sort((a,b) => (a.startUTC || '').localeCompare(b.startUTC || ''));
    box.innerHTML = ordered.map(game => {
      const shared = window.FrozenRootData;
      const official = shared.officialMlbPick(picks, game, data);
      const id = shared.gameId(game);
      const auto = id && autoPicks?.find(pick => pick.automated && shared.pickGameId(pick) === id && shared.teamMatch(pick, game));
      return window.FrozenRootMatchups.compact('mlb', game, official || auto, {
        automatic: auto,
        schedule: data,
        title: !official && !auto && !Array.isArray(picks) ? 'Pick data unavailable' : '',
      });
    }).join('');
  }
  let busy = false;
  async function refresh() {
    if (busy || location.hash !== '#dashboard') return;
    busy = true;
    const day = localDate();
    try {
      const results = await Promise.allSettled([
        getSchedule(day),
        window.FrozenRootData.read('site.json'),
        window.FrozenRootData.read('auto-mlb-picks.json')
      ]);
      if (results[0].status !== 'fulfilled') throw results[0].reason;
      const picks = results[1].status === 'fulfilled' && Array.isArray(results[1].value?.picks) ? results[1].value.picks : null;
      const autoPicks = results[2].status === 'fulfilled' && Array.isArray(results[2].value?.picks) ? results[2].value.picks : null;
      render(results[0].value, picks, autoPicks);
    } catch (_) {
      dateLabel.textContent = day;
      meta.textContent = 'Schedule could not be verified right now.';
      box.innerHTML = '<div class="panel schedule-empty">Today’s games are temporarily unavailable. Please check back soon; no predictions have been assumed.</div>';
    } finally { busy = false; }
  }
  refresh();
  window.addEventListener('hashchange', refresh);
  setInterval(refresh, 15 * 60 * 1000);
  // Refresh an already-open page when the date changes at 12:01 AM Pacific.
  // Browser timers may be throttled in background tabs; visibilitychange covers that case.
  let watchedDay = localDate();
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone:'America/Los_Angeles', hour:'2-digit', minute:'2-digit', hourCycle:'h23'
  });
  setInterval(() => {
    const day = localDate();
    if (day === watchedDay) return;
    const parts = clock.formatToParts(new Date());
    const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0');
    const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
    if (hour * 60 + minute >= 1) {
      watchedDay = day;
      refresh();
    }
  }, 15000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      watchedDay = localDate();
      refresh();
    }
  });
})();
