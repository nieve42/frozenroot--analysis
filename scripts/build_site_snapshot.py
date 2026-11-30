#!/usr/bin/env python3
"""Publish the current slate and season totals without shipping full ledgers."""

import argparse
import json
from datetime import date, datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo


ROOT = Path(__file__).resolve().parents[1]
PACIFIC = ZoneInfo('America/Los_Angeles')
SEASON_CUTOFF = {'mlb': '11-15', 'nfl': '02-22', 'nba': '07-01', 'nhl': '07-01'}


def season_for_date(sport, value):
    try:
        day = date.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    if sport == 'mlb':
        if date(2026, 10, 29) <= day < date(2027, 1, 1):
            return 2027
        return day.year + (day.isoformat()[5:] >= SEASON_CUTOFF[sport])
    return day.year - (day.isoformat()[5:] < SEASON_CUTOFF[sport])


def season_for_pick(sport, pick):
    value = pick.get('seasonId')
    if str(value).isdigit() and 1900 <= int(value) <= 2200:
        return int(value)
    return season_for_date(sport, pick.get('date'))


def league_season(sport, when):
    local_date = when.astimezone(PACIFIC).date().isoformat()
    if sport == 'mlb' and local_date == '2026-10-28':
        return 2027
    return season_for_date(sport, local_date)


def game_id(row):
    value = row.get('gameId') or row.get('gamePk') or row.get('id')
    return str(value) if value else None


def on_slate(sport, picks, schedule):
    games = schedule['games'] + (schedule.get('upcomingGames') or [])
    ids = {game_id(game) for game in games}
    team_pairs = {
        frozenset((str(game.get('away')).casefold(), str(game.get('home')).casefold()))
        for game in games
    }
    for pick in picks:
        explicit_id = pick.get('gameId') or pick.get('gamePk')
        if explicit_id:
            if str(explicit_id) in ids:
                yield pick
        elif sport == 'mlb' and pick.get('date') == schedule.get('date'):
            teams = frozenset((str(pick.get('team')).casefold(), str(pick.get('opponent')).casefold()))
            if teams in team_pairs:
                yield pick


def record(sport, ledger, season, official=False):
    counts = {status: 0 for status in ('win', 'loss', 'pending', 'void', 'push')}
    baseline = (ledger.get('baseline') or {}) if sport == 'mlb' and official else {}
    baseline_date = baseline.get('asOf') or ''
    same_season = season_for_date(sport, baseline_date) == season
    if same_season:
        counts['win'] = int(baseline.get('wins') or 0)
        counts['loss'] = int(baseline.get('losses') or 0)
    for pick in ledger['picks']:
        if season_for_pick(sport, pick) != season or pick.get('recordEligible') is False or pick.get('postStartLock'):
            continue
        status = pick.get('status')
        if same_season and status in ('win', 'loss') and (pick.get('date') or '') <= baseline_date:
            continue
        if status in counts:
            counts[status] += 1
    wins, losses = counts['win'], counts['loss']
    return {
        'wins': wins, 'losses': losses, 'pending': counts['pending'],
        'pushes': counts['push'], 'voids': counts['void'],
        'accuracy': wins / (wins + losses) if wins + losses else None,
    }


def load(root, name, array_field=None):
    payload = json.loads((root / name).read_text(encoding='utf-8-sig'))
    if not isinstance(payload, dict) or (array_field and not isinstance(payload.get(array_field), list)):
        raise ValueError(f'Invalid website feed: {name}')
    return payload


def build(root, sport, now):
    schedule_name = 'schedule.json' if sport == 'mlb' else f'{sport}-schedule.json'
    official_name = 'site.json' if sport == 'mlb' else f'{sport}-picks.json'
    automatic_name = f'auto-{sport}-picks.json'
    status_name = f'publication-status-{sport}.json'
    schedule = load(root, schedule_name, 'games')
    automatic = load(root, automatic_name, 'picks')
    official = load(root, official_name, 'picks')
    files = {schedule_name: schedule}
    for name, ledger in ((automatic_name, automatic), (official_name, official)):
        files[name] = {
            'picks': list(on_slate(sport, ledger['picks'], schedule)),
            'lastUpdated': ledger.get('lastUpdated') or ledger.get('updatedAt'),
        }
    if (root / status_name).is_file():
        files[status_name] = load(root, status_name)
    season = league_season(sport, now)
    return {
        'schemaVersion': 1, 'sport': sport,
        'generatedAt': now.astimezone(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z'),
        'files': files,
        'records': {
            'season': season, 'automatic': record(sport, automatic, season),
            'official': record(sport, official, season, official=True),
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sport', required=True, choices=SEASON_CUTOFF)
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--as-of', help='Optional ISO 8601 timestamp with offset, for rebuilds and fixtures')
    args = parser.parse_args()
    now = datetime.fromisoformat(args.as_of) if args.as_of else datetime.now(timezone.utc)
    if now.tzinfo is None:
        parser.error('--as-of requires a timezone offset')
    snapshot = build(args.root, args.sport, now)
    output = args.root / f'snapshot-{args.sport}.json'
    temp = output.with_suffix('.tmp')
    temp.write_text(json.dumps(snapshot, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')
    temp.replace(output)


if __name__ == '__main__':
    main()
