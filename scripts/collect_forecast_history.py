#!/usr/bin/env python3
"""Collect historical final scores for replay from the existing public league feeds."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from collections import defaultdict
import csv
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

from auto_mlb_picks import API as MLB_API, GAME_TYPES, PLAYOFF_TYPES, completed, team_name
from auto_sports_picks import final_event
from backtest_forecasts import write_report
from forecast_v4 import parse_time, season_key
import forecast_v3 as v3


NHL_API = "https://api-web.nhle.com/v1/schedule/"
NBA_API = "https://data.nba.com/data/10s/v2015/json/mobile_teams/nba/{season}/league/00_full_schedule.json"
RESUMED_FIELDS = ("resumeDate","resumeGameDate","resumeGameNumber","resumedFrom","resumedFromDate","resumedFromGamePk")


def read_feed(url, query):
    url = url+"?"+urlencode(query) if query else url
    request = Request(url,headers={"User-Agent":"FrozenRootHistory/1.0","Accept":"application/json"})
    for attempt in range(3):
        try:
            with urlopen(request,timeout=35) as response:
                payload = json.load(response)
                if not isinstance(payload,dict):
                    raise ValueError(f"Expected an object at {url}")
                return payload
        except HTTPError as error:
            if error.code in (400,404,422) or attempt == 2:
                raise
            time.sleep(1+attempt)
        except (ValueError,TimeoutError,URLError):
            if attempt == 2:
                raise
            time.sleep(1+attempt)


def score_row(game_id, start, home, away, hs, aw, season, neutral, postseason, observed):
    final_proxy = start+timedelta(days=1)
    if final_proxy > observed or not game_id or not home or not away or home == away:
        return None
    return {"id":str(game_id),"date":start.isoformat(),"final_at":final_proxy.isoformat(),"home":home,"away":away,
            "home_score":hs,"away_score":aw,"season":season,"neutral":neutral,"postseason":postseason}


def mlb_season(season, observed):
    response = read_feed(MLB_API,{"sportId":1,"season":season,"gameTypes":",".join(sorted(GAME_TYPES))})
    dates = response.get("dates")
    if not isinstance(dates,list):
        raise ValueError(f"Missing MLB schedule for the {season} season")
    rows = []
    for day in dates:
        for game in day.get("games",[]):
            result = completed(game)
            start = parse_time(game.get("gameDate"))
            kind = game.get("gameType")
            if not result or not start or kind not in GAME_TYPES or any(game.get(key) for key in RESUMED_FIELDS):
                continue
            record = score_row(game.get("gamePk"),start,team_name(game,"home"),team_name(game,"away"),result["home"],
                               result["away"],season,bool(game.get("neutralSite")),kind in PLAYOFF_TYPES,observed)
            if record:
                rows.append(record)
    return rows


def nhl_period(start, end, observed):
    url = NHL_API+start.isoformat()
    response = read_feed(url,{})
    week = response.get("gameWeek")
    if not isinstance(week,list):
        raise ValueError(f"Missing NHL schedule week at {url}")
    rows = []
    for day in week:
        schedule_date = date.fromisoformat(day["date"])
        if not start <= schedule_date <= end:
            continue
        for game in day.get("games",[]):
            kind = game.get("gameType")
            if kind not in (2,3) or game.get("gameState") not in ("OFF","FINAL"):
                continue
            at = parse_time(game.get("startTimeUTC"))
            home,away = game.get("homeTeam",{}),game.get("awayTeam",{})
            hs,aw = home.get("score"),away.get("score")
            if at is None or any(type(v) is not int or v < 0 for v in (hs,aw)):
                continue
            season = int(game["season"])//10000 if game.get("season") else season_key(at,"nhl")
            record = score_row(game.get("id"),at,home.get("abbrev"),away.get("abbrev"),hs,aw,season,
                               bool(game.get("neutralSite")),kind==3,observed)
            if record:
                rows.append(record)
    return rows


def nba_season(season, observed):
    url = NBA_API.format(season=season)
    response = read_feed(url,{})
    calendar = response.get("lscd")
    if not isinstance(calendar,list):
        raise ValueError(f"Missing NBA season calendar at {url}")
    rows = []
    for month in calendar:
        for game in month.get("mscd",{}).get("g",[]):
            ident = str(game.get("gid",""))
            kind = ident[:3]
            if kind not in ("002","004","005") or not str(game.get("stt","")).startswith("Final"):
                continue
            utc_date,utc_time = game.get("gdtutc"),game.get("utctm")
            start = parse_time(f"{str(utc_date)[:10]}T{utc_time}Z")
            if not start and game.get("etm"):
                try:
                    start = datetime.fromisoformat(game["etm"]).replace(tzinfo=ZoneInfo("America/New_York"))
                    start = start.astimezone(timezone.utc)
                except ValueError:
                    pass
            if not start:
                raise ValueError(f"NBA archive final {ident} lacks a scheduled start time at {url}")
            home,away = game.get("h",{}),game.get("v",{})
            try:
                hs,aw = int(home["s"]),int(away["s"])
            except (KeyError,ValueError,TypeError) as error:
                raise ValueError(f"NBA archive final {ident} has malformed scores at {url}") from error
            record = score_row(ident,start,str(home.get("tid") or ""),str(away.get("tid") or ""),hs,aw,season,
                               bool(game.get("neutralSite")),kind!="002",observed)
            if record:
                rows.append(record)
    if not rows:
        raise ValueError(f"NBA.com does not publish verified finals for the requested {season} archive at {url}")
    return rows


def weekly_ranges(start, end):
    while start <= end:
        last = min(end,start+timedelta(days=6))
        yield start,last
        start = last+timedelta(days=1)


def collect(sport, first, last, observed):
    with ThreadPoolExecutor(max_workers=5) as pool:
        if sport == "mlb":
            sources = pool.map(lambda year:mlb_season(year,observed), range(first,last+1))
            source = "MLB Stats API schedule and verified finals"
        elif sport == "nhl":
            dates = weekly_ranges(date(first,7,1),min(date(last+1,6,30),observed.date()))
            sources = pool.map(lambda period:nhl_period(*period,observed),dates)
            source = "NHL.com league schedule and verified finals"
        else:
            sources = pool.map(lambda year:nba_season(year,observed),range(first,last+1))
            source = "NBA.com historical league schedule and verified finals"
        games = {}
        for season in sources:
            for game in season:
                existing = games.get(game["id"])
                if existing is not None and existing != game:
                    raise ValueError(f'Historical feed returned conflicting results for game {game["id"]}')
                games[game["id"]] = game
    if not games:
        raise ValueError(f"No historical {sport.upper()} results found for the requested seasons")
    return {"sport":sport,"source":source,"observedAt":observed.isoformat(),
            "availabilityMode":"schedule-plus-24-hours",
            "games":sorted(games.values(),key=lambda row:(row["date"],row["id"]))}


def espn_day(sport, day, observed):
    resource = "https://site.api.espn.com/apis/site/v2/sports/" + v3.ESPN[sport] + "/scoreboard"
    feed = read_feed(resource, {"dates": day.strftime("%Y%m%d"), "limit": 120})
    if not isinstance(feed.get("events"), list):
        raise ValueError(f"Missing ESPN {sport.upper()} scoreboard for {day}")
    rows = []
    for event in feed["events"]:
        row = final_event(event, observed)
        if not row or row["season_type"] not in (2, 3) or not row["id"]:
            continue
        row["season"] = season_key(row["date"], sport)
        row["week"] = (event.get("week") or {}).get("number")
        rows.append(row)
    return rows


def espn_history(sport, dates, observed):
    def get_day(day):
        try:
            return espn_day(sport, day, observed)
        except (ValueError, TimeoutError, URLError) as error:
            print(f"Historical {sport.upper()} scoreboard unavailable for {day}: {error}")
            return None

    rows = []
    missing = 0
    with ThreadPoolExecutor(max_workers=5) as pool:
        for games in pool.map(get_day, dates):
            if games is None:
                missing += 1
            else:
                rows.extend(games)
    if missing > max(3, len(dates) * .05):
        raise ValueError(f"Too many {sport.upper()} scoreboard gaps: {missing} of {len(dates)} dates failed")
    return rows, missing


def nfl_injury_snapshots(rows):
    """Join explicit official report updates by season, week and team."""
    reports = defaultdict(list)
    aliases = {"WSH": "WAS", "LAR": "LA"}
    statuses = ("out", "doubtful", "questionable")
    for year in sorted({row["season"] for row in rows}):
        url = f"https://github.com/nflverse/nflverse-data/releases/download/injuries/injuries_{year}.csv"
        try:
            with urlopen(Request(url, headers={"User-Agent": "FrozenRootHistory/1.0"}), timeout=30) as source:
                entries = list(csv.DictReader(source.read().decode("utf-8-sig").splitlines()))
        except (TimeoutError, URLError) as error:
            print(f"Historical NFL injury reports unavailable for {year}: {error}")
            continue
        for entry in entries:
            updated = parse_time(entry.get("date_modified"))
            week, team, player = entry.get("week"), entry.get("team"), entry.get("gsis_id")
            status = (entry.get("report_status") or "").strip().lower()
            if updated and week and team and player and status:
                reports[(year, entry.get("season_type"), str(week), aliases.get(team, team))].append((updated, player, status))
    snapshots = {}
    for row in rows:
        group = "POST" if row["postseason"] else "REG"
        sides = {side: reports[(row["season"], group, str(row["week"]),
                                aliases.get(row[side + "_abbr"], row[side + "_abbr"]))]
                 for side in ("home", "away")}
        for hours in (24, 1):
            cutoff = row["date"] - timedelta(hours=hours)
            available = {side: sorted(update for update in entries if update[0] <= cutoff) for side, entries in sides.items()}
            if not all(available.values()):
                continue
            latest = {side: {player: status for _, player, status in entries} for side, entries in available.items()}
            counts = {side: {status: sum(value == status for value in team.values()) for status in statuses}
                      for side, team in latest.items()}
            recorded = max(entries[-1][0] for entries in available.values())
            snapshot = {"source": "nflverse archived official injury reports", "recordedAt": recorded.isoformat(),
                        "availabilityReports": counts}
            history = snapshots.setdefault(str(row["id"]), [])
            if snapshot not in history:
                history.append(snapshot)
    return snapshots


def collect_advanced(sport, first, last, observed, cache, availability_path=None):
    if sport == "mlb":
        rows = collect(sport, first, last, observed)["games"]
        rows = [{**row, "date": parse_time(row["date"])} for row in rows]
        source = "MLB Stats API schedules, finals and historical box scores"
    else:
        months = {"nfl": {8, 9, 10, 11, 12, 1, 2}, "nba": {10, 11, 12, 1, 2, 3, 4, 5, 6},
                  "nhl": {10, 11, 12, 1, 2, 3, 4, 5, 6}}
        start, end = date(first, 7, 1), min(date(last + 1, 6, 30), observed.date())
        dates = (start + timedelta(days=offset) for offset in range((end - start).days + 1))
        scheduled_dates = [day for day in dates if day.month in months[sport]]
        history, missing = espn_history(sport, scheduled_dates, observed)
        rows = [row for row in history if first <= row["season"] <= last]
        source = "ESPN historical scoreboards and box scores" + (" with nflverse play-by-play" if sport == "nfl" else "")
        if missing:
            source += f" ({missing} of {len(scheduled_dates)} scoreboard dates unavailable)"
    rows = {str(row["id"]): row for row in rows if row["date"] + timedelta(days=1) <= observed}
    advanced = v3.enrich(list(rows.values()), sport, cache, all_games=True)
    coverage = sum(bool(row.get("advanced")) for row in advanced)
    if not coverage:
        raise ValueError(f"No archived {sport.upper()} box-score inputs returned by the source")
    source += f"; box-score inputs for {coverage:,} of {len(advanced):,} finals"
    snapshots = nfl_injury_snapshots(advanced) if sport == "nfl" else {}
    if snapshots:
        source += " and timestamped injury reports"
    if availability_path:
        with availability_path.open(encoding="utf-8") as stream:
            supplied = json.load(stream)
        if not isinstance(supplied, dict):
            raise ValueError("Availability input must map source game IDs to pregame snapshots")
        snapshots.update(supplied)
    for row in advanced:
        start = row["date"]
        row["date"] = start.isoformat()
        row["final_at"] = (start + timedelta(days=1)).isoformat()
        if row.get("advanced") and start + timedelta(days=2) <= observed:
            row["advanced_at"] = (start + timedelta(days=2)).isoformat()
        else:
            row.pop("advanced", None)
        if str(row["id"]) in snapshots:
            row["contexts"] = snapshots[str(row["id"])]
    return {"sport": sport, "source": source, "observedAt": observed.isoformat(),
            "availabilityMode": "historical-boxscore-lag", "games": advanced}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sport",required=True,choices=("nfl","nba","nhl","mlb"))
    parser.add_argument("--from-season",required=True,type=int)
    parser.add_argument("--through-season",required=True,type=int)
    parser.add_argument("--output",required=True,type=Path)
    parser.add_argument("--advanced", action="store_true", help="Collect finalized historical box scores")
    parser.add_argument("--boxscore-cache", type=Path)
    parser.add_argument("--availability", type=Path, help="Optional game-ID mapping of timestamped pregame snapshots")
    args = parser.parse_args()
    now = datetime.now(timezone.utc)
    if not 1900 <= args.from_season <= args.through_season <= now.year:
        parser.error("Choose ordered seasons between 1900 and the current year")
    if not args.advanced and (args.sport == "nfl" or args.boxscore_cache or args.availability):
        parser.error("NFL and optional sources require --advanced")
    try:
        output = (collect_advanced(args.sport, args.from_season, args.through_season, now, args.boxscore_cache, args.availability)
                  if args.advanced else collect(args.sport, args.from_season, args.through_season, now))
        write_report(args.output,output)
    except (OSError,ValueError,URLError) as error:
        parser.error(str(error))
    print(f'Wrote {args.output} ({len(output["games"])} final games).')


if __name__ == "__main__":
    main()
