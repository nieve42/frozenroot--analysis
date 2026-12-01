#!/usr/bin/env python3
"""Replay one league through independently refitted early and late forecasts."""
import argparse
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
import csv
from datetime import datetime, timedelta, timezone
import json
from math import isfinite, sqrt
from pathlib import Path
import tempfile
from zoneinfo import ZoneInfo

import forecast_v2 as v2
import forecast_v3 as v3
import forecast_v4 as v4


STRICT_AVAILABILITY = "Observed final and feature availability timestamps supplied by the input."
HISTORICAL_BOX_SCORE_AVAILABILITY = ("Public scoreboards and historical box scores. Replay assumes final results were "
                                    "available 24 hours after scheduled start and box scores after 48 hours. "
                                    "Player estimates require separately timestamped pregame snapshots.")
SCORE_FEED_AVAILABILITY = ("Verified historical final scores. Final availability uses a conservative 24-hour delay "
                           "after scheduled start. This source contains no archived pregame player availability "
                           "or timestamped box-score features.")
NFLVERSE_AVAILABILITY = ("Historical nflverse game schedule and final scores. Final availability uses a conservative "
                         "24-hour delay after scheduled kickoff. This source contains no archived pregame player "
                         "availability or timestamped box-score features.")
FEATURE_TRAINING_MINIMUM = 60
FEATURE_GRADING_MINIMUM = 25
FEATURE_GROUPS = {
    "nfl": {
        "passing-and-protection": ("Passing and protection", ("passEfficiency", "yardsPerPlay", "sackRate")),
        "turnovers": ("Turnovers", ("turnovers",)),
        "expected-points": ("Expected points added", ("offEPA", "defEPA", "passEPA")),
    },
    "nba": {
        "ratings-and-pace": ("Efficiency ratings and pace", ("offRating", "defRating", "pace")),
        "shooting-and-turnovers": ("Shooting and turnovers", ("effectiveFG", "turnovers")),
    },
    "nhl": {
        "shots-and-saves": ("Shot share and team save rate", ("shotShare", "savePct")),
        "special-teams": ("Special teams", ("powerPlayPct", "penaltyKillPct")),
    },
    "mlb": {
        "offense": ("Batting", ("ops",)),
        "pitching": ("Pitching", ("strikeoutWalk", "fip")),
        "relief-workload": ("Relief workload", ("reliefPitches",)),
    },
}


def time_value(data, key, label):
    value = v4.parse_time(data.get(key))
    if not value:
        raise ValueError(f"{label}: {key} must be an ISO 8601 time with a timezone")
    return value


def read_json(path, sport):
    with path.open(encoding="utf-8-sig") as f:
        data = [json.loads(line) for line in f if line.strip()] if path.suffix == ".jsonl" else json.load(f)
    source = data.get("source", path.name) if isinstance(data, dict) else path.name
    availability_mode = data.get("availabilityMode") if isinstance(data,dict) else None
    score_feed = availability_mode == "schedule-plus-24-hours"
    archived_boxscores = availability_mode == "historical-boxscore-lag"
    raw = data.get("games") if isinstance(data, dict) else data
    if not isinstance(raw, list):
        raise ValueError("History must contain a games list or one JSON object per JSONL line")
    games = []
    for index, row in enumerate(raw, start=1):
        label = f"Game {index}"
        if not isinstance(row, dict):
            raise ValueError(f"{label}: expected an object")
        row_sport = row.get("sport",sport)
        if not isinstance(row_sport,str) or row_sport.lower() not in v2.CONFIG:
            raise ValueError(f"{label}: sport must be NFL, NBA, NHL or MLB")
        if row_sport.lower() != sport:
            continue
        start = time_value(row,"date",label)
        final = time_value(row,"final_at",label)
        if final <= start:
            raise ValueError(f"{label}: final_at must follow the game start")
        if (score_feed or archived_boxscores) and final != start+timedelta(days=1):
            raise ValueError(f"{label}: expected the declared 24-hour delay after scheduled start")
        home, away = row.get("home"), row.get("away")
        if not all(isinstance(team,str) and team.strip() for team in (home,away)) or home == away:
            raise ValueError(f"{label}: home and away must be distinct team identifiers")
        if row.get("id") is None or not str(row["id"]).strip():
            raise ValueError(f"{label}: missing id")
        hs, aw = row.get("home_score"), row.get("away_score")
        if any(type(score) is not int or score < 0 for score in (hs,aw)):
            raise ValueError(f"{label}: expected verified, nonnegative whole-number final scores")
        advanced = row.get("advanced",{})
        if not isinstance(advanced,dict) or any(team not in (home,away) or not isinstance(values,dict)
                                                for team,values in advanced.items()):
            raise ValueError(f"{label}: advanced must map team identifiers to metrics")
        advanced_at = time_value(row,"advanced_at",label) if any(advanced.values()) else None
        if advanced_at and advanced_at < final:
            raise ValueError(f"{label}: advanced_at cannot predate the verified final")
        if archived_boxscores and advanced_at and advanced_at != start+timedelta(days=2):
            raise ValueError(f"{label}: expected the declared 48-hour delay for archived box scores")
        if any(name in v3.METRICS[sport] and (type(value) not in (int,float) or not isfinite(value))
               for values in advanced.values() for name,value in values.items()):
            raise ValueError(f"{label}: advanced metrics must be finite numbers")
        contexts = row.get("contexts",[])
        if not isinstance(contexts,list) or any(not isinstance(c,dict) for c in contexts):
            raise ValueError(f"{label}: contexts must be a list of timestamped snapshots")
        if any(time_value(c,"recordedAt",label) >= start for c in contexts):
            raise ValueError(f"{label}: context snapshots must be recorded before game start")
        if score_feed and (advanced_at or contexts):
            raise ValueError(f"{label}: score-only feeds cannot attach postgame-derived context or features")
        season = row.get("season",v4.season_key(start,sport))
        if type(season) is not int:
            raise ValueError(f"{label}: season must be an integer")
        games.append(dict(row,id=str(row["id"]),date=start,final_at=final,advanced=advanced,
                          advanced_at=advanced_at,contexts=contexts,season=season))
    policy = (SCORE_FEED_AVAILABILITY if score_feed else
              HISTORICAL_BOX_SCORE_AVAILABILITY if archived_boxscores else STRICT_AVAILABILITY)
    return games,str(source),policy


def read_nflverse(path):
    """Load NFL regular/postseason final scores from the nflverse schedule CSV."""
    games = []
    eastern = ZoneInfo("America/New_York")
    with path.open(encoding="utf-8-sig",newline="") as f:
        reader = csv.DictReader(f)
        required = {"game_id","season","game_type","gameday","gametime","home_team","away_team","home_score","away_score"}
        if not required <= set(reader.fieldnames or ()):
            raise ValueError("The nflverse CSV is missing required schedule columns")
        for row in reader:
            if (row["game_type"] not in ("REG","WC","DIV","CON","SB") or
                not row["home_score"] or not row["away_score"] or not row["gametime"]):
                continue
            start = datetime.fromisoformat(f'{row["gameday"]}T{row["gametime"]}').replace(tzinfo=eastern)
            start = start.astimezone(timezone.utc)
            games.append({"id":row["game_id"],"date":start,"final_at":start+timedelta(days=1),
                          "home":row["home_team"],"away":row["away_team"],"home_score":int(row["home_score"]),
                          "away_score":int(row["away_score"]),"season":int(row["season"]),"neutral":row.get("location")=="Neutral",
                          "postseason":row["game_type"]!="REG","advanced":{},"contexts":[]})
    return games,"nflverse public NFL schedule and final scores",NFLVERSE_AVAILABILITY


def latest_context(game, cutoff):
    snapshots = [(v4.parse_time(c["recordedAt"]),c) for c in game.get("contexts",[])]
    eligible = [(stamp,c) for stamp,c in snapshots if stamp is not None and stamp <= cutoff]
    return v4.context_features(max(eligible,key=lambda x:x[0])[1],cutoff) if eligible else None


def feature_group_positions(sport, games):
    available = {metric for game in games for stats in game.get("advanced", {}).values() for metric in stats}
    metric_names = tuple(name for name, direction in v3.METRICS[sport].items() if direction)
    metric_count = len(metric_names)
    position = {name: i - metric_count for i, name in enumerate(metric_names)}
    return {group: (metrics, tuple(position[m] for m in metrics), metric_count)
            for group, (_, metrics) in FEATURE_GROUPS[sport].items() if available.issuperset(metrics)}


def group_predictors(features, metrics, positions, metric_count):
    if not all(metric in features.coverage for metric in metrics):
        return None
    base = features.legacy[:-metric_count] + features.extra
    return base, tuple(features.legacy[index] for index in positions)


def fit_feature_groups(examples, groups):
    fitted = {}
    for group, setting in groups.items():
        controls, candidates = [], []
        for example in examples:
            if example.home_score == example.away_score:
                continue
            predictors = group_predictors(example.features, *setting)
            if predictors is None:
                continue
            base, extra = predictors
            won = int(example.home_score > example.away_score)
            controls.append((base, won))
            candidates.append((base + extra, won))
        if len(controls) < FEATURE_TRAINING_MINIMUM:
            continue
        control = v4.fit_linear(controls, classification=True)
        candidate = v4.fit_linear(candidates, classification=True)
        if control is not None and candidate is not None:
            fitted[group] = (control, candidate, len(controls))
    return fitted


def predict_feature_groups(features, fitted, groups):
    predictions = {}
    for group, (control, candidate, _) in fitted.items():
        predictors = group_predictors(features, *groups[group])
        if predictors is not None:
            base, extra = predictors
            predictions[group] = {
                "baseline": v4.prediction(control.estimate(base), None, None, "score-and-form"),
                "candidate": v4.prediction(candidate.estimate(base + extra), None, None, group),
            }
    return predictions


def replay_window(games, sport, hours, start_season, refit_days, training_limit, minimum_training, history_limit, groups):
    forecasts = {}
    experiments = {}
    folds = []
    by_start = [g["date"] for g in games]
    by_final = sorted(games,key=lambda g:g["final_at"])
    complete_at = [g["final_at"] for g in by_final]
    examples = {}
    active_models = None
    feature_models = {}
    fit_at = None
    for game in games:
        at = game["date"]-timedelta(hours=hours)
        before = bisect_left(by_start,at)
        history = games[max(0,before-history_limit):before]
        features = v4.feature_state(history,game["home"],game["away"],at,sport,start=game["date"],
                                    neutral=bool(game.get("neutral")),postseason=bool(game.get("postseason")))
        context = latest_context(game,at)
        if game["season"] >= start_season:
            if fit_at is None or at-fit_at >= timedelta(days=refit_days):
                final_index = bisect_right(complete_at,at)
                train_games = by_final[:final_index]
                eligible = [(g, examples[g["id"]]) for g in train_games if g["id"] in examples]
                eligible.sort(key=lambda item:item[1].start)
                eligible = eligible[-training_limit:]
                if len(eligible) >= minimum_training:
                    fit_at = at
                    cutoff = eligible[int(len(eligible)*.7)][1].start
                    has_boxscore = sum(any(g.get("advanced",{}).values()) and g.get("advanced_at",g["final_at"]) <= at
                                       for g,_ in eligible)
                    training_examples = [ex for _,ex in eligible]
                    active_models = v4.prepare_examples(training_examples,sport,cutoff=cutoff,
                                                        boxscore_games=has_boxscore)
                    if groups:
                        feature_models = fit_feature_groups(training_examples, groups)
                    folds.append({"fitAt":at.isoformat(),"trainingGames":len(eligible),
                                  "availabilityTrainingGames":active_models["availabilityGames"],
                                  "featureTrainingGames": {group: n for group, (_, _, n) in feature_models.items()},
                                  "lastFinalAt":max(g["final_at"] for g,_ in eligible).isoformat()})
            if active_models is not None:
                forecasts[game["id"]] = v4.forecast_features(features,sport,active_models,context)
                if feature_models:
                    experiments[game["id"]] = predict_feature_groups(features, feature_models, groups)
        if features.sample >= 3:
            examples[game["id"]] = v4.Example(features,game["home_score"],game["away_score"],game["date"],context)
    return forecasts,folds,experiments


def winner_interval(wins, total):
    """Wilson interval around the observed winner hit rate."""
    if not total:
        return None
    center = wins/total
    z = 1.96
    den = 1+z*z/total
    mid = (center+z*z/(2*total))/den
    width = z*sqrt(center*(1-center)/total+z*z/(4*total**2))/den
    return [max(0.,mid-width),min(1.,mid+width)]


def grade(pairs):
    wins = winner_games = 0
    losses = []
    calibration = defaultdict(list)
    score_errors = []
    models = Counter()
    for game,p in pairs:
        hs, aw = game["home_score"],game["away_score"]
        models[p["activeModel"]] += 1
        prob = p["homeWinProbability"]
        if hs != aw:
            winner_games += 1
            y = int(hs>aw)
            wins += int(p["pickedHome"] == bool(y))
            if prob is not None:
                losses.append((v2.loss(prob,y),(prob-y)**2))
                calibration[min(9,int(prob*10))].append((prob,y))
        h, a = p["projectedHomeScore"],p["projectedAwayScore"]
        if h is not None and a is not None:
            score_errors.append((abs(h-a-(hs-aw)),abs(h+a-(hs+aw)),abs(h-hs),abs(a-aw)))

    def mean(values, column):
        return sum(v[column] for v in values)/len(values) if values else None

    bins = [{"from":i/10,"to":(i+1)/10,"games":len(values),"meanProbability":mean(values,0),"winRate":mean(values,1)}
            for i,values in sorted(calibration.items())]
    return {"winnerGames":winner_games,"correctWinners":wins,"accuracy":wins/winner_games if winner_games else None,
            "accuracyInterval95":winner_interval(wins,winner_games),"probabilityGames":len(losses),
            "logLoss":mean(losses,0),"brier":mean(losses,1),"calibration":bins,"scoreGames":len(score_errors),
            "marginMae":mean(score_errors,0),"totalMae":mean(score_errors,1),"homeMae":mean(score_errors,2),
            "awayMae":mean(score_errors,3),"activeModels":dict(models)}


def report_groups(rows, experiments, sport):
    results = {}
    for group, (label, metrics) in FEATURE_GROUPS[sport].items():
        comparable = [(game, experiments[game["id"]][group]) for game, _ in rows
                      if group in experiments.get(game["id"], {}) and game["home_score"] != game["away_score"]
                      ] if experiments else []
        graded = len(comparable) >= FEATURE_GRADING_MINIMUM
        results[group] = {"label": label, "features": list(metrics), "commonGames": len(comparable),
                          "trainingMinimum": FEATURE_TRAINING_MINIMUM, "gradingMinimum": FEATURE_GRADING_MINIMUM,
                          "status": "graded" if graded else "insufficient-coverage",
                          "models": {name: grade((game, p[name]) for game, p in comparable)
                                     for name in ("baseline", "candidate")} if graded else {}}
    return results


def report_breakdown(rows, experiments, sport):
    shared_models = set.intersection(*(set(p) for _, p in rows)) - {"v4-availability"}
    availability_rows = [(game, p) for game, p in rows if "v4-availability" in p and "v4-form" in p]
    return {"commonGames": len(rows), "firstGameAt": rows[0][0]["date"].isoformat(),
            "lastGameAt": rows[-1][0]["date"].isoformat(),
            "models": {name: grade((game, p[name]) for game, p in rows) for name in sorted(shared_models)},
            "availabilityExperiment": {"commonGames": len(availability_rows), "models": {
                name: grade((game, p[name]) for game, p in availability_rows)
                for name in ("v4-form", "v4-availability")} if availability_rows else {}},
            "featureExperiments": report_groups(rows, experiments, sport)}


def evaluate(games, sport, *, start_season, early_hours, late_hours, refit_days, training_limit,
             minimum_training, history_limit, source, availability_policy):
    verified_games = []
    for game in games:
        if any(game.get("advanced", {}).values()):
            when = game.get("advanced_at")
            if not isinstance(when, datetime) or when.tzinfo is None or when < game["final_at"]:
                game = dict(game, advanced={})
        verified_games.append(game)
    games = sorted(verified_games, key=lambda g: (g["date"], g["id"]))
    if len({g["id"] for g in games}) != len(games):
        raise ValueError("Game IDs must be unique within a league")
    windows = {}
    groups = feature_group_positions(sport, games)
    for key,hours in (("early",early_hours),("late",late_hours)):
        windows[key] = (hours,*replay_window(games,sport,hours,start_season,refit_days,training_limit,
                                           minimum_training,history_limit,groups))
    common = set(windows["early"][1]) & set(windows["late"][1])
    matchups = [g for g in games if g["id"] in common]
    if not matchups:
        raise ValueError("No common evaluation games. Add earlier history or choose a lower training minimum.")
    output = {}
    for key,(hours,predictions,folds,experiments) in windows.items():
        rows = [(g,predictions[g["id"]]) for g in matchups]
        season_rows = defaultdict(list)
        for game, predictions_for_game in rows:
            season_rows[game["season"]].append((game, predictions_for_game))
        output[key] = {"hoursBeforeStart": hours, "folds": folds, **report_breakdown(rows, experiments, sport),
                       "bySeason": {str(season): report_breakdown(played, experiments, sport)
                                    for season, played in sorted(season_rows.items())}}
    return {"schemaVersion":1,"sport":sport,"generatedAt":datetime.now(timezone.utc).isoformat(),"source":source,
            "availabilityPolicy":availability_policy,"trainingRefitDays":refit_days,
            "seasons":sorted({g["season"] for g in matchups}),"windows":output}


def write_report(path, report):
    path.parent.mkdir(parents=True,exist_ok=True)
    temp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w",encoding="utf-8",dir=path.parent,delete=False) as f:
            temp = Path(f.name)
            json.dump(report, f, separators=(",", ":"), allow_nan=False)
            f.write("\n")
        temp.replace(path)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sport",required=True,choices=v2.CONFIG)
    parser.add_argument("--input",required=True,type=Path)
    parser.add_argument("--format",choices=("json","nflverse"),default="json",help="JSON includes .jsonl inputs")
    parser.add_argument("--output",required=True,type=Path)
    parser.add_argument("--from-season",type=int,help="First evaluation season, with earlier games for training")
    parser.add_argument("--history-from-season",type=int,help="Optional earliest season to load, including warmup")
    parser.add_argument("--early-hours",type=float,default=24)
    parser.add_argument("--late-hours",type=float,default=1)
    parser.add_argument("--refit-days",type=int,default=28)
    parser.add_argument("--training-games",type=int,default=600,help="Maximum of the most recent historical examples per refit")
    parser.add_argument("--minimum-training",type=int,default=100)
    parser.add_argument("--history-games",type=int,default=700,help="Recent games considered for per-matchup features")
    args = parser.parse_args()
    if args.format == "nflverse" and args.sport != "nfl":
        parser.error("nflverse schedule CSV import only supports NFL")
    if not args.early_hours > args.late_hours > 0 or not isfinite(args.early_hours):
        parser.error("forecast windows must be finite, before kickoff, and early must precede late")
    if min(args.refit_days,args.minimum_training,args.history_games)<1 or args.training_games<args.minimum_training:
        parser.error("use positive refit/history/minimum values and enough training games")
    try:
        (games,source,policy) = read_nflverse(args.input) if args.format == "nflverse" else read_json(args.input,args.sport)
        seasons = sorted({row["season"] for row in games})
        if not seasons:
            raise ValueError("No final games found for the selected league")
        start = args.from_season if args.from_season is not None else seasons[max(0,len(seasons)-3)]
        history_from = args.history_from_season if args.history_from_season is not None else start-2
        games = [g for g in games if g["season"]>=history_from]
        report = evaluate(games,args.sport,start_season=start,early_hours=args.early_hours,late_hours=args.late_hours,
                          refit_days=args.refit_days,training_limit=args.training_games,minimum_training=args.minimum_training,
                          history_limit=args.history_games,source=source,availability_policy=policy)
        write_report(args.output,report)
    except (OSError,ValueError,KeyError) as error:
        parser.error(str(error))
    print(f'Wrote {args.output} ({report["windows"]["early"]["commonGames"]} common games).')


if __name__ == "__main__":
    main()
