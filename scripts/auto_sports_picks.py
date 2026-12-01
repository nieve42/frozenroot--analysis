#!/usr/bin/env python3
"""Frozen Root free automated sports forecasts (no ChatGPT API / no sportsbook odds).

Run AFTER the daily/weekly ESPN schedule has been updated. Creates a frozen,
pregame-only auto pick per upcoming game, and settles older automatic and
manually locked NFL/NBA/NHL picks from verified completed ESPN scoreboards.
Never changes selected winners, pregame projections, or the MLB ledger.
"""
import argparse
import json
import math
import forecast_v2 as v2
import forecast_v3 as v3
import forecast_v4 as v4
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone, date
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

from forecast_records import cancelled, forecast_details, grade_game, scheduled
from forecast_records import score_value, season_for_game, selection_method, stamp, update_result, write_json
from model_selection import apply_publication, load_selection, publication_forecast

ROOT = Path(__file__).resolve().parents[1]
PT = ZoneInfo("America/Los_Angeles")
SPORTS = {
    "nfl": dict(path="football/nfl", history_days=49, prior_days=0,
                baseline=22.0, home_edge=2.0, score_key="Points", decay=42),
    "nba": dict(path="basketball/nba", history_days=24, prior_days=30,
                baseline=112.0, home_edge=2.5, score_key="Points", decay=20),
    "nhl": dict(path="hockey/nhl", history_days=24, prior_days=10,
                baseline=3.05, home_edge=0.28, score_key="Goals", decay=21),
}


def load_json(path):
    if not path.exists():
        raise FileNotFoundError(str(path))
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def utc_now():
    return datetime.now(timezone.utc)


def datetime_utc(value):
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return parsed.astimezone(timezone.utc) if parsed.tzinfo is not None else None
    except (ValueError, TypeError):
        return None


def get_events(config, day):
    endpoint = "https://site.api.espn.com/apis/site/v2/sports/" + config["path"] + "/scoreboard"
    url = endpoint + "?" + urlencode({"dates":day.strftime("%Y%m%d"),"limit":120})
    failure = None
    for attempt in range(2):
        try:
            req = Request(url, headers={"User-Agent":"Mozilla/5.0 FrozenRootAutoForecast/1.0",
                                        "Accept":"application/json"})
            with urlopen(req, timeout=14) as resp:
                content = json.load(resp)
            if not isinstance(content.get("events"), list):
                raise ValueError("ESPN response missing events")
            return content["events"]
        except Exception as err:
            failure = err
            if attempt == 0:
                time.sleep(1)
    raise RuntimeError(f"ESPN scoreboard failed for {day}: {failure}")


def final_event(event, now):
    """Only final, score-bearing games; never treat current/partial scores as final."""
    competitions = event.get("competitions") or []
    if not competitions:
        return None
    comp = competitions[0]
    status = (comp.get("status") or event.get("status") or {}).get("type") or {}
    description = f"{status.get('name', '')} {status.get('description', '')}".lower()
    if any(state in description for state in ("cancel", "postpon", "suspend", "delay", "progress")):
        return None
    if not (status.get("completed") or
            str(status.get("name","")).upper() in ("STATUS_FINAL","FINAL")):
        return None
    when = datetime_utc(event.get("date") or comp.get("date"))
    if not when or when >= now:
        return None
    competitors = comp.get("competitors") or []
    home = next((x for x in competitors if x.get("homeAway")=="home"),None)
    away = next((x for x in competitors if x.get("homeAway")=="away"),None)
    if not home or not away:
        return None
    def parse_score(c):
        raw = c.get("score")
        if isinstance(raw,dict):
            raw = raw.get("value",raw.get("displayValue"))
        return score_value(raw)
    home_score,away_score = parse_score(home),parse_score(away)
    if home_score is None or away_score is None:
        return None
    def name(c):
        return (c.get("team") or {}).get("displayName") or (c.get("team") or {}).get("name")
    home_name,away_name = name(home),name(away)
    if not home_name or not away_name:
        return None
    season = event.get("season") or {}
    try:
        season_type = int(season.get("type",2))
    except (ValueError,TypeError):
        season_type = 2
    return dict(id=str(event.get("id","")),date=when,home=home_name,away=away_name,
                home_score=home_score,away_score=away_score,season_type=season_type,
                neutral=comp.get("neutralSite") is True, postseason=season_type == 3,
                home_abbr=(home.get("team") or {}).get("abbreviation"),
                away_abbr=(away.get("team") or {}).get("abbreviation"))


def fetch_results(config, days, missing_days=None):
    """Parallel scoreboard reads; one unavailable historical day never invents a score."""
    per_day = {}
    failures = 0
    with ThreadPoolExecutor(max_workers=7) as pool:
        jobs = {pool.submit(get_events,config,day):day for day in sorted(days)}
        for result in as_completed(jobs):
            try:
                per_day[jobs[result]] = result.result()
            except Exception as exc:
                failures += 1
                if missing_days is not None:
                    missing_days.append(jobs[result])
                print(f"History unavailable on {jobs[result]}: {exc}")
    if failures == len(days) and days:
        raise RuntimeError("All ESPN historical scoreboards unavailable. Refusing to invent projections.")
    return {str(event["id"]): event for day in sorted(per_day) for event in per_day[day]
            if isinstance(event, dict) and event.get("id")}


def expected_rates(config, outcomes, now):
    """Recent verified scoring, weighted by age and regressed toward a league baseline."""
    stats = defaultdict(list)
    for outcome in outcomes.values():
        item = final_event(outcome,now)
        if not item or item["season_type"] not in (2,3):
            continue
        age = max(0.0,(now-item["date"]).total_seconds()/86400)
        current_form = age <= 75
        if not current_form and now.month in (10,11) and item["date"].year == now.year \
                and item["date"].month in (3,4):
            # A modest carryover from the prior season, weaker than fresh results.
            spring_end = datetime(now.year,4,15,tzinfo=timezone.utc)
            season_age = max(0.0,(spring_end-item["date"]).total_seconds()/86400)
            weight = 0.36 * math.exp(-season_age / 40.0)
        else:
            weight = math.exp(-age/config["decay"])
        stats[item["home"]].append((item["home_score"],item["away_score"],weight,current_form))
        stats[item["away"]].append((item["away_score"],item["home_score"],weight,current_form))
    rates = {}
    baseline = config["baseline"]
    for team,rows in stats.items():
        effective = sum(weight for _,_,weight,_ in rows)
        pseudo = 4.0 if baseline > 10 else 5.0
        scored = (baseline*pseudo+sum(s*w for s,_,w,_ in rows))/(pseudo+effective)
        conceded = (baseline*pseudo+sum(a*w for _,a,w,_ in rows))/(pseudo+effective)
        recent = sum(1 for _,_,_,current in rows if current)
        rates[team] = (scored,conceded,recent)
    return rates


def forecast(game, config, rates, when, now, sport, rows=None, trained=None):
    away,home = str(game.get("away","")),str(game.get("home",""))
    if not away or not home or away == home or any(team.lower().endswith("tbd") for team in (away, home)):
        return None
    if when <= now:
        return None  # No retroactive picks, including if cron runs late.
    baseline = config["baseline"]
    off_a,def_a,n_a = rates.get(away,(baseline,baseline,0))
    off_h,def_h,n_h = rates.get(home,(baseline,baseline,0))
    edge = config["home_edge"]
    expected_away = max(0.3,(off_a+def_h)/2-edge/2)
    expected_home = max(0.3,(off_h+def_a)/2+edge/2)
    # Raw estimated scoring difference chooses winner, not sportsbook odds.
    p_home = None
    report = {}
    if rows is not None and trained is not None:
        p_home, expected_home, expected_away, _, report = (v3.estimate if len(trained)==3 else v2.estimate)(rows, home, away, now, sport, trained)
        report.setdefault("activeModel", v2.VERSION)
    home_wins = p_home >= .5 if p_home is not None else expected_home >= expected_away
    # Non-tied integer projected score, while preserving winner orientation.
    away_score = max(0,int(math.floor(expected_away+0.5)))
    home_score = max(0,int(math.floor(expected_home+0.5)))
    if away_score == home_score:
        if home_wins:
            home_score += 1
        else:
            away_score += 1
    if (home_score > away_score) != home_wins:
        # Guard against rounding inversions.
        if home_wins:
            home_score = away_score+1
        else:
            away_score = home_score+1
    chosen = home if home_wins else away
    opponent = away if home_wins else home
    key = config["score_key"]
    score = { "team"+key: home_score if home_wins else away_score,
              "opponent"+key: away_score if home_wins else home_score}
    local_day = when.astimezone(PT).date()
    # No made-up confidence percentage. Games with little history are explicitly flagged.
    low_data = min(n_a,n_h) < 3
    note = ("Limited current-season scoring data; baseline and home advantage play a larger role."
            if low_data else "Recent verified scoring form, opponent defense and a modest home adjustment.")
    return {
        "id":sport+"-auto-"+str(game["id"]),
        "sport":sport.upper(),
        "gameId":str(game["id"]),
        "date":local_day.isoformat(),
        "seasonId":season_for_game(sport, local_day, game.get("seasonId")),
        "dateUTC":game.get("dateUTC"),
        "team":chosen,
        "opponent":opponent,
        "away":away,
        "home":home,
        "pickType":"moneyline",
        "createdBy":"Frozen Root automated statistical model (not ChatGPT)",
        "automated":True,
        "locked":True,
        "createdAt":stamp(now),
        "status":"pending",
        "projectedScore":score,
        "modelVersion":report.get("activeModel",v2.VERSION) if p_home is not None else "score-form-v1",
        **({"winProbability":round(max(p_home,1-p_home),4), "probabilityStatus":"experimental estimate", "validation":report} if p_home is not None else {}),
        **forecast_details(report, n_h, n_a, expected_home, expected_away, 3),
        "risk":"LOW DATA" if low_data else "MODEL ESTIMATE",
        "analysis":f"{note} Recent game samples: {away} {n_a}, {home} {n_h}. "
                   f"{selection_method(report)} "
                   "Injuries and lineups are not weighted inputs; no betting odds are used."
    }


def final_schedule_game(game, now):
    """Use an ESPN-generated schedule snapshot only for explicitly final scores."""
    if not game or not isinstance(game, dict):
        return None
    state = str(game.get("status") or "").lower()
    if not any(x in state for x in ("final", "completed", "closed")):
        return None
    when = datetime_utc(game.get("dateUTC"))
    if not when or when >= now:
        return None
    away = score_value(game.get("awayScore"))
    home = score_value(game.get("homeScore"))
    if away is None or home is None:
        return None
    if not game.get("home") or not game.get("away"):
        return None
    return dict(home=str(game["home"]), away=str(game["away"]),
                home_score=home, away_score=away)


def settle(entries, outcomes, now, config, schedule_games):
    """Record verified outcomes and corrections without changing forecasts."""
    changed = 0
    key = config["score_key"]
    local_day = now.astimezone(PT).date()
    for p in entries:
        game_id = str(p.get("gameId") or "")
        if not game_id:
            continue
        raw = outcomes.get(game_id)
        item = final_event(raw, now) if raw else None
        source = "ESPN public scoreboard"
        if not item:
            item = final_schedule_game(schedule_games.get(game_id), now)
            source = "ESPN verified schedule"
        if item:
            changed += grade_game(p, item["home"], item["away"], item["home_score"],
                                  item["away_score"], key, now, local_day, source)
            continue
        competition = ((raw or {}).get("competitions") or [{}])[0]
        raw_status = ((competition.get("status") or (raw or {}).get("status") or {}).get("type") or {})
        scoreboard_state = f"{raw_status.get('name', '')} {raw_status.get('description', '')}"
        schedule_state = schedule_games.get(game_id, {}).get("status")
        if cancelled(scoreboard_state if raw else schedule_state):
            source = "ESPN public scoreboard" if raw else "ESPN verified schedule"
            changed += update_result(p, "void", None, now, local_day, source, "Game canceled")
    return changed


def settlement_days(entries, day):
    dates = {day + timedelta(days=offset) for offset in (-3, -2, -1, 0, 1)}
    for pick in entries:
        if pick.get("status") == "pending":
            try:
                game_day = date.fromisoformat(str(pick.get("date")))
            except (ValueError, TypeError):
                continue
            if game_day <= day:
                # ESPN may group a Pacific evening event under the next UTC day.
                dates.update(game_day + timedelta(days=offset) for offset in (-1, 0, 1))
    return dates


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--sport",choices=SPORTS,required=True)
    parser.add_argument("--phase", choices=("all", "settle", "forecast"), default="all")
    args=parser.parse_args()
    sport=args.sport
    config=SPORTS[sport]
    now=utc_now()
    day=now.astimezone(PT).date()
    schedule=load_json(ROOT/(sport+"-schedule.json"))
    official_file = ROOT / (sport + "-picks.json")
    official=load_json(official_file)
    outfile=ROOT/("auto-"+sport+"-picks.json")
    dataset=load_json(outfile)
    entries = dataset["picks"]
    official_entries = official["picks"]
    if not isinstance(entries, list) or not isinstance(official_entries, list):
        raise ValueError("Malformed prediction ledger")
    game_list=schedule.get("games") or []
    settled = official_settled = 0
    if args.phase != "forecast":
        schedule_games = {str(game["id"]): game for game in game_list if game.get("id")}
        missing_days = []
        outcomes = fetch_results(config, settlement_days(entries + official_entries, day), missing_days)
        settled = settle(entries, outcomes, now, config, schedule_games)
        official_settled = settle(official_entries, outcomes, now, config, schedule_games)
        if settled:
            dataset["modelDiagnostics"] = v2.diagnostics(entries)
            dataset["lastUpdated"] = stamp(now)
            write_json(outfile, dataset)
        if official_settled:
            official["lastUpdated"] = day.isoformat()
            write_json(official_file, official)
        print(f"{sport.upper()}: auto settled or corrected={settled}; official={official_settled}.")
        if missing_days:
            raise RuntimeError("ESPN result coverage incomplete: " + ", ".join(sorted(map(str, missing_days))))
        if args.phase == "settle":
            return

    # NHL auto picks are prepared for tomorrow as soon as that slate is available.
    # Today's visible schedule stays separate, and already-locked selections remain fixed.
    upcoming=[]
    if sport=="nhl" and schedule.get("nextDate")== (day+timedelta(days=1)).isoformat():
        upcoming=[g for g in (schedule.get("upcomingGames") or [])
                  if isinstance(g,dict)]
    forecast_games=game_list+upcoming

    expected_day = day.isoformat()
    if sport in ("nba","nhl") and schedule.get("date")!=expected_day:
        raise RuntimeError("Schedule isn't for today's Pacific day. No automatic picks will be posted.")
    if sport=="nfl":
        weekstart=day-timedelta(days=(day.weekday()-1)%7)
        if schedule.get("startDate")!=weekstart.isoformat():
            raise RuntimeError("NFL slate is out of date. Refusing to forecast an old week.")

    locked_ids = {str(p.get("gameId")) for p in entries}
    locked_ids.update(str(p.get("gameId")) for p in official_entries if p.get("locked"))
    upcoming = [game for game in forecast_games if game.get("id")
                and str(game["id"]) not in locked_ids and scheduled(game.get("status"))
                and (datetime_utc(game.get("dateUTC")) or now) > now]
    if not upcoming:
        print(f"{sport.upper()}: no unpublished pregame picks.")
        return

    past_days = {day - timedelta(days=i) for i in range(config["history_days"] + 1)}
    if config["prior_days"] and day.month in (10,11):
        spring=date(day.year,3,15)
        past_days.update(spring+timedelta(days=i) for i in range(config["prior_days"]))
    missing_days = []
    outcomes = fetch_results(config, past_days, missing_days)
    rates = expected_rates(config, outcomes, now)
    rows = [r for event in outcomes.values() if (r := final_event(event, now)) and r["season_type"] in (2,3)]
    rows = v3.enrich(rows, sport)
    saved_context = {str(pick["gameId"]): pick["pregameContext"] for pick in entries
                     if pick.get("automated") and pick.get("gameId") and isinstance(pick.get("pregameContext"), dict)}
    for row in rows:
        context = saved_context.get(str(row["id"]))
        recorded = v4.parse_time(context.get("recordedAt")) if context else None
        if recorded and recorded < row["date"]:
            row["context"] = context
    trained = v3.train(rows, sport)
    shadow_models = v4.prepare(rows, sport, trained_v3=trained)
    selection = load_selection(ROOT / f"model-performance-{sport}.json", sport, now)
    added = 0
    for g in sorted(upcoming, key=lambda game: str(game.get("dateUTC", ""))):
        game_id=str(g.get("id",""))
        game_at=datetime_utc(g.get("dateUTC"))
        if game_id in locked_ids or game_at <= utc_now():
            continue
        context = v3.pregame_context(sport, game_id, g.get("home"), g.get("away"))
        as_of = utc_now()
        context = {**context, "recordedAt": stamp(as_of)}
        record = forecast(g, config, rates, game_at, as_of, sport, rows, trained)
        if record:
            record["pregameContext"] = context
            record.update(homeTeamId=g.get("homeTeamId"), awayTeamId=g.get("awayTeamId"))
            record["dataCoverage"]["historyDaysRequested"] = len(past_days)
            record["dataCoverage"]["historyDaysMissing"] = len(missing_days)
            choice = publication_forecast(rows, g["home"], g["away"], as_of, sport, shadow_models,
                                          context, game_at, selection, entries,
                                          neutral=g.get("neutralSite") is True,
                                          postseason=g.get("postseason") is True)
            record["shadowPredictions"] = choice["shadowPredictions"]
            if rows:
                apply_publication(record, choice, config["score_key"])
            if game_at <= utc_now():
                continue
            entries.append(record)
            locked_ids.add(game_id)
            added += 1

    # Saved predictions never get their teams or projected scores recomputed.
    if added:
        dataset["modelDiagnostics"] = v2.diagnostics(entries)
        dataset["lastUpdated"] = stamp(utc_now())
        write_json(outfile, dataset)
    print(f"{sport.upper()}: new auto picks={added}; total automatic={len(entries)}.")


if __name__=="__main__":
    main()
