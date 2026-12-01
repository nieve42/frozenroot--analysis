#!/usr/bin/env python3
"""Frozen Root MLB automatic pregame winner and run forecasts.

Uses MLB Stats API final scores, not sportsbook odds or ChatGPT. Auto forecasts
are deliberately separate from the official owner-locked site.json ledger.
No backfilling: a forecast is first published only before scheduled first pitch.
A forecast's winner and projected score never change after publication.
"""
import argparse
import json
import math
import forecast_v2 as v2
import forecast_v3 as v3
import forecast_v4 as v4
import sys
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone, date
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

from forecast_records import cancelled, forecast_details, grade_game, scheduled
from forecast_records import season_for_game, selection_method, stamp, update_result, write_json
from model_selection import apply_publication, load_selection, publication_forecast

ROOT = Path(__file__).resolve().parents[1]
PACIFIC = ZoneInfo("America/Los_Angeles")
API = "https://statsapi.mlb.com/api/v1/schedule"
AUTO_FILE = ROOT / "auto-mlb-picks.json"
DAY_FILE = ROOT / "schedule.json"
GAME_TYPES = {"R", "F", "D", "L", "W"}
PLAYOFF_TYPES = {"F", "D", "L", "W"}


def utc_dt(value):
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt.astimezone(timezone.utc) if dt.tzinfo is not None else None
    except (ValueError, TypeError, AttributeError):
        return None


def get_schedule(start, end):
    args = {"sportId": 1, "startDate": start.isoformat(),
            "endDate": end.isoformat(), "gameTypes": ",".join(sorted(GAME_TYPES))}
    request = Request(API + "?" + urlencode(args), headers={
        "User-Agent": "FrozenRootAutoMLB/1.0", "Accept": "application/json"})
    error = None
    for attempt in range(3):
        try:
            with urlopen(request, timeout=30) as response:
                data = json.load(response)
            if not isinstance(data.get("dates"), list):
                raise ValueError("MLB Stats API schedule has no dates array")
            return [g for row in data["dates"] for g in row.get("games", [])
                    if isinstance(g, dict)]
        except Exception as exc:
            error = exc
            if attempt != 2:
                time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"MLB Stats API failed for {start} to {end}: {error}")


def status(game):
    return str((game.get("status") or {}).get("detailedState") or "").lower()


def team_name(game, side):
    return str(((game.get("teams") or {}).get(side) or {}).get("team", {}).get("name") or "")


def completed(game):
    state = status(game)
    if any(value in state for value in ("cancel", "postpon", "suspend", "delay", "progress")):
        return None
    if not ("final" in state or state in ("completed", "game over")):
        return None
    teams = game.get("teams") or {}
    try:
        away = teams["away"]["score"]
        home = teams["home"]["score"]
        if type(away) is not int or type(home) is not int or min(away, home) < 0:
            return None
    except (KeyError, TypeError):
        return None
    return {"away": away, "home": home}


def load_json(path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def source_games(today, existing, need_model):
    """Fetch recent source records and any older pending games for settlement."""
    if need_model:
        # Use this season's final scores and a small amount of last year's late
        # season scoring as a prior. League-wide regression prevents overfitting.
        start = max(date(today.year, 3, 1), today - timedelta(days=100))
        prior_year = today.year - 1
        prior_start = date(prior_year, 9, 1)
        prior_end = date(prior_year, 10, 31)
    else:
        start = today - timedelta(days=3)
        prior_start = prior_end = None
    old_pending_days = set()
    for p in existing:
        if p.get("status") == "pending":
            try:
                pick_day = date.fromisoformat(p["date"])
                if pick_day < start:
                    old_pending_days.add(pick_day)
            except (ValueError, TypeError, KeyError):
                pass
    recent = get_schedule(start, today)
    previous = get_schedule(prior_start, prior_end) if need_model else []
    for pick_day in sorted(old_pending_days):
        previous.extend(get_schedule(pick_day, min(pick_day + timedelta(days=1), today)))
    records = {}
    for g in previous + recent:
        game_id = str(g.get("gamePk") or "")
        if game_id:
            records[game_id] = g
    return records


def rates_for(games, now, playoff):
    """Team runs for/against, time-weighted; no future or partial scores."""
    rows = defaultdict(list)
    for g in games.values():
        game_type = str(g.get("gameType") or "")
        if playoff and game_type not in PLAYOFF_TYPES:
            # The playoff model uses postseason results only; if samples are
            # missing, the league baseline takes over (no fake postseason stats).
            continue
        if not playoff and game_type != "R":
            continue
        when = utc_dt(g.get("gameDate"))
        if not when or when >= now:
            continue
        final = completed(g)
        if not final:
            continue
        away, home = team_name(g, "away"), team_name(g, "home")
        if not away or not home:
            continue
        age = max(0, (now-when).total_seconds()/86400)
        # Previous-season results are heavily downweighted, not treated as fresh.
        previous = when.year < now.astimezone(PACIFIC).year
        weight = (0.20 if previous else 1.0) * math.exp(-age/(45 if playoff else 32))
        if previous:
            # Exponential age would otherwise erase off-season carryover.
            weight = 0.14 * math.exp(-max(0, (date(when.year,10,31)-when.date()).days)/45)
        rows[away].append((final["away"], final["home"], weight))
        rows[home].append((final["home"], final["away"], weight))
    baseline = 4.45
    result = {}
    for team,values in rows.items():
        effective = sum(v[2] for v in values)
        pseudo = 8.0
        scored = (pseudo*baseline+sum(a*w for a,b,w in values))/(pseudo+effective)
        allowed = (pseudo*baseline+sum(b*w for a,b,w in values))/(pseudo+effective)
        result[team] = scored, allowed, len(values)
    return result


def make_pick(g, rates, now, rows=None, trained=None):
    game_id = str(g.get("gamePk") or "")
    away, home = str(g.get("away") or ""), str(g.get("home") or "")
    game_time = utc_dt(g.get("startUTC"))
    if (not game_id or not game_time or game_time <= now or not away or not home or away == home
            or any(team.lower().endswith("tbd") for team in (away, home))):
        return None
    kind = str(g.get("gameType") or "")
    if kind not in GAME_TYPES:
        return None
    if not scheduled(g.get("status")):
        return None
    neutral = 4.45
    away_for, away_against, na = rates.get(away, (neutral, neutral, 0))
    home_for, home_against, nh = rates.get(home, (neutral, neutral, 0))
    away_runs = max(0.6, (away_for+home_against)/2-0.13)
    home_runs = max(0.6, (home_for+away_against)/2+0.13)
    p_home = None
    report = {}
    if rows is not None and trained is not None:
        p_home, home_runs, away_runs, _, report = (v3.estimate if len(trained)==3 else v2.estimate)(rows, home, away, now, 'mlb', trained)
        report.setdefault("activeModel", v2.VERSION)
    take_home = p_home >= .5 if p_home is not None else home_runs >= away_runs
    ra, rh = max(0, int(away_runs+0.5)), max(0, int(home_runs+0.5))
    if ra == rh:
        if take_home:
            rh += 1
        else:
            ra += 1
    if (rh > ra) != take_home:
        if take_home:
            rh = ra+1
        else:
            ra = rh+1
    winner, opponent = (home, away) if take_home else (away, home)
    score = {"teamRuns": rh if take_home else ra,
             "opponentRuns": ra if take_home else rh}
    local_day = game_time.astimezone(PACIFIC).date()
    low_data = min(na, nh) < 5
    postseason = kind in PLAYOFF_TYPES
    scope = "postseason-only" if postseason else "regular-season"
    return {
        "id": "mlb-auto-" + game_id,
        "sport": "MLB",
        "gameId": game_id,
        "date": local_day.isoformat(),
        "seasonId": season_for_game("mlb", local_day, g.get("seasonId")),
        "dateUTC": game_time.isoformat().replace("+00:00","Z"),
        "team": winner, "opponent": opponent,
        "away": away, "home": home,
        "pickType": "moneyline",
        "createdBy": "Frozen Root automatic statistical model (not ChatGPT)",
        "automated": True, "locked": True,
        "createdAt": stamp(now),
        "status": "pending", "projectedScore": score,
        "modelVersion": report.get("activeModel",v2.VERSION) if p_home is not None else "mlb-score-form-v1",
        **({"winProbability":round(max(p_home,1-p_home),4), "probabilityStatus":"experimental estimate", "validation":report} if p_home is not None else {}),
        **forecast_details(report, nh, na, home_runs, away_runs, 5),
        "risk": "LOW DATA" if low_data else "MODEL ESTIMATE",
        "analysis": f"{selection_method(report)} Recent game samples: {away} {na}, {home} {nh}. "
                     "Statistical forecast only; probable pitchers and weather may be captured as context, not weighted inputs. "
                    "No confirmed lineup or injury adjustments. No sportsbook odds are used."
    }


def settle(entries, source_records, slate_games, now):
    records = dict(source_records)
    for game in slate_games:
        game_id = str(game.get("gamePk") or "")
        if game_id and game_id not in records:
            records[game_id] = {
                "gameDate": game.get("startUTC"),
                "status": {"detailedState": game.get("status")},
                "teams": {side: {"team": {"name": game.get(side)}, "score": game.get(side + "Score")}
                          for side in ("home", "away")},
            }
    settled = 0
    local_day = now.astimezone(PACIFIC).date()
    for pick in entries:
        game = records.get(str(pick.get("gameId")))
        if not game:
            continue
        result = completed(game)
        game_time = utc_dt(game.get("gameDate"))
        if result and game_time and game_time < now:
            settled += grade_game(pick, team_name(game, "home"), team_name(game, "away"),
                                  result["home"], result["away"], "Runs", now, local_day,
                                  "MLB Stats API final scores")
        elif cancelled(status(game)):
            settled += update_result(pick, "void", None, now, local_day,
                                     "MLB Stats API schedule", "Game canceled")
    return settled


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--phase", choices=("all", "settle", "forecast"), default="all")
    args = parser.parse_args()
    now = datetime.now(timezone.utc)
    today = now.astimezone(PACIFIC).date()
    slate = load_json(DAY_FILE)
    dataset = load_json(AUTO_FILE)
    entries = dataset.get("picks")
    if not isinstance(entries, list):
        raise RuntimeError("Malformed MLB auto-picks history")
    games = slate.get("games") or []
    if args.phase != "forecast":
        outcomes = source_games(today, entries, need_model=False)
        settled = settle(entries, outcomes, games, now)
        if settled:
            dataset["modelDiagnostics"] = v2.diagnostics(entries)
            dataset["lastUpdated"] = stamp(now)
            write_json(AUTO_FILE, dataset)
        print(f"MLB: automatic settled or corrected={settled}.")
        if args.phase == "settle":
            return

    if slate.get("date") != today.isoformat():
        raise RuntimeError("MLB daily schedule is stale; refusing to predict.")
    known = {str(p.get("gameId")) for p in entries}
    upcoming = [g for g in games if g.get("gamePk") and str(g["gamePk"]) not in known
                and (utc_dt(g.get("startUTC")) or now) > now
                and str(g.get("gameType")) in GAME_TYPES and scheduled(g.get("status"))]
    if not upcoming:
        print("MLB: no unpublished pregame picks.")
        return

    final_games = source_games(today, [], need_model=True)
    rows = []
    for game in final_games.values():
        when, result = utc_dt(game.get("gameDate")), completed(game)
        home, away = team_name(game, "home"), team_name(game, "away")
        if when and when < now and result and home and away and game.get("gameType") in GAME_TYPES:
            rows.append(dict(id=game.get("gamePk"), date=when, home=home, away=away,
                             postseason=game.get("gameType") in PLAYOFF_TYPES,
                             home_score=result["home"], away_score=result["away"]))
    rows = v3.enrich(rows, "mlb")
    trained = v3.train(rows, "mlb")
    shadow_models = v4.prepare(rows, "mlb", trained_v3=trained)
    selection = load_selection(ROOT / "model-performance-mlb.json", "mlb", now)
    rates_cache = {}
    added = 0
    for game in sorted(upcoming, key=lambda row: str(row.get("startUTC") or "")):
        game_id = str(game["gamePk"])
        game_time = utc_dt(game.get("startUTC"))
        if game_id in known or game_time <= datetime.now(timezone.utc):
            continue
        playoff = str(game.get("gameType")) in PLAYOFF_TYPES
        if playoff not in rates_cache:
            rates_cache[playoff] = rates_for(final_games, now, playoff)
        context = v3.pregame_context("mlb", game_id, game.get("home"), game.get("away"))
        as_of = datetime.now(timezone.utc)
        context = {**context, "recordedAt": stamp(as_of)}
        pick = make_pick(game, rates_cache[playoff], as_of, rows, trained)
        if pick:
            pick["pregameContext"] = context
            pick.update(homeTeamId=game.get("homeTeamId"), awayTeamId=game.get("awayTeamId"))
            choice = publication_forecast(rows, game["home"], game["away"], as_of, "mlb", shadow_models,
                                          context, game_time, selection, entries, postseason=playoff)
            pick["shadowPredictions"] = choice["shadowPredictions"]
            if rows:
                apply_publication(pick, choice, "Runs")
            if game_time <= datetime.now(timezone.utc):
                continue
            entries.append(pick)
            known.add(game_id)
            added += 1
    if added:
        dataset["modelDiagnostics"] = v2.diagnostics(entries)
        dataset["lastUpdated"] = stamp(datetime.now(timezone.utc))
        write_json(AUTO_FILE, dataset)
    print(f"MLB automatic picks: {added} new; {len(entries)} total.")

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"MLB forecast failed: {exc}", file=sys.stderr)
        sys.exit(1)
