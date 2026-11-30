#!/usr/bin/env python3
"""Collect historical final scores for replay from the existing public league feeds."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

from auto_mlb_picks import API as MLB_API, GAME_TYPES, PLAYOFF_TYPES, completed, team_name
from backtest_forecasts import write_report
from forecast_v4 import parse_time, season_key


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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sport",required=True,choices=("nba","nhl","mlb"))
    parser.add_argument("--from-season",required=True,type=int)
    parser.add_argument("--through-season",required=True,type=int)
    parser.add_argument("--output",required=True,type=Path)
    args = parser.parse_args()
    now = datetime.now(timezone.utc)
    if not 1900 <= args.from_season <= args.through_season <= now.year:
        parser.error("Choose ordered seasons between 1900 and the current year")
    try:
        output = collect(args.sport,args.from_season,args.through_season,now)
        write_report(args.output,output)
    except (OSError,ValueError,URLError) as error:
        parser.error(str(error))
    print(f'Wrote {args.output} ({len(output["games"])} final games).')


if __name__ == "__main__":
    main()
