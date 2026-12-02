"""Select winner and score models with independent out-of-time checks."""
import json
from math import isfinite, log
from statistics import mean

import forecast_v4 as v4
from forecast_v2 import known_history
from forecast_v3 import METRICS
from forecast_records import stamp

METRIC_LABELS = {
    "passEfficiency": "Passing efficiency", "yardsPerPlay": "Yards per play", "sackRate": "Pass protection",
    "turnovers": "Turnovers", "offEPA": "Offensive expected points added", "defEPA": "Defensive expected points added",
    "passEPA": "Passing expected points added", "offRating": "Offensive efficiency",
    "defRating": "Defensive efficiency", "pace": "Pace", "effectiveFG": "Effective field goal percentage",
    "savePct": "Team save rate", "powerPlayPct": "Power play", "penaltyKillPct": "Penalty kill", "shotShare": "Shot share",
    "ops": "Batting OPS", "strikeoutWalk": "Strikeouts minus walks", "fip": "Fielding-independent pitching",
    "reliefPitches": "Relief workload",
}


def choose_models(report, current_season):
    early = report.get("windows", {}).get("early", {})
    seasons = [window["models"] for year, window in sorted(early.get("bySeason", {}).items())
               if year.isdigit() and int(year) < current_season and "v2" in window.get("models", {})]
    if len(seasons) < 2:
        return "v2", "v2"
    training, holdout = seasons[:-1], seasons[-1]

    def same_sample(rows, key, count, measures):
        return all(row.get(key, {}).get(count) == row["v2"].get(count)
                   and (row["v2"].get(count) or 0) >= 100
                   and all(isinstance(row.get(model, {}).get(measure), (int, float))
                           for model in (key, "v2") for measure in measures)
                   for row in rows)

    def weighted(key, measure, count):
        return sum(row[key][measure] * row[key][count] for row in training) / sum(row[key][count] for row in training)

    def winner_qualifies(key):
        count = "winnerGames"
        return (same_sample(seasons, key, count, ("accuracy", "brier"))
                and weighted(key, "accuracy", count) >= weighted("v2", "accuracy", count) + .005
                and weighted(key, "brier", count) <= weighted("v2", "brier", count)
                and holdout[key]["accuracy"] >= holdout["v2"]["accuracy"]
                and holdout[key]["brier"] <= holdout["v2"]["brier"] + .005)

    # Select on older seasons and check once on the most recent completed season.
    candidates = [key for key in ("elo", "v3") if winner_qualifies(key)]
    winner = max(candidates, key=lambda key: weighted(key, "accuracy", "winnerGames"), default="v2")
    score = "v4-score"
    measures = ("marginMae", "totalMae")
    score_qualifies = same_sample(seasons, score, "scoreGames", measures) and (
        all(weighted(score, field, "scoreGames") <= weighted("v2", field, "scoreGames")
            and holdout[score][field] <= holdout["v2"][field] for field in measures))
    return winner, score if score_qualifies else "v2"


def load_selection(path, sport, now):
    try:
        report = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "v2", "v2"
    return choose_models(report, v4.season_key(now, sport)) if report.get("sport") == sport else ("v2", "v2")


def probability_calibration(entries, model, now):
    samples = []
    for entry in entries:
        verified = v4.parse_time(entry.get("resultVerifiedAt"))
        created = v4.parse_time(entry.get("createdAt"))
        raw = entry.get("rawWinProbability")
        if (entry.get("automated") is True and entry.get("modelVersion") == model
                and entry.get("status") in ("win", "loss") and created and verified and created < verified <= now
                and type(raw) in (int, float) and .5 <= raw <= 1):
            samples.append((created, verified, raw, int(entry["status"] == "win")))
    samples.sort()
    if len(samples) < 100:
        return 1., 0
    split = round(len(samples) * .7)
    cutoff = samples[split][0]
    training = [(raw, won) for created, verified, raw, won in samples[:split] if verified < cutoff]
    holdout = [(raw, won) for created, verified, raw, won in samples[split:] if created >= cutoff]
    if len(training) < 60 or len(holdout) < 25:
        return 1., 0

    def error(rows, scale):
        return mean((rescale(raw, scale) - won) ** 2 for raw, won in rows)

    scale = min((1., .5, .65, .8, .9, 1.1, 1.2), key=lambda value: error(training, value))
    return (scale, len(holdout)) if error(holdout, scale) < error(holdout, 1.) else (1., 0)


def rescale(probability, scale):
    return min(.99, .5 + (probability - .5) * scale) if scale != 1. else probability


FORM_METRICS = {
    "mlb": ("ops", "strikeoutWalk"),
    "nfl": ("yardsPerPlay", "turnovers", "offEPA"),
    "nba": ("offRating", "defRating", "effectiveFG"),
    "nhl": ("shotShare", "savePct", "powerPlayPct"),
}


def team_comparison(rows, home, away, as_of, sport):
    """Freeze verified team results and covered box-score averages at forecast time."""
    history = sorted(known_history(rows, as_of, verified_finals=True),
                     key=lambda row: row["date"], reverse=True)
    source = "MLB Stats API finals and box scores" if sport == "mlb" else "ESPN finals and box scores"
    if sport == "nfl":
        source += ", with nflverse EPA where available"
    snapshot = {"recordedAt": stamp(as_of), "source": source}
    for side, team in (("away", away), ("home", home)):
        recent = []
        seen = set()
        for row in history:
            if team not in (row["away"], row["home"]):
                continue
            ident = str(row.get("id") or "")
            if not ident or ident in seen:
                continue
            seen.add(ident)
            role, other = ("home", "away") if row["home"] == team else ("away", "home")
            recent.append({"gameId": ident, "start": stamp(row["date"]), "opponent": row[other],
                           "scored": row[role + "_score"], "allowed": row[other + "_score"]})
            if len(recent) == 5:
                break
        snapshot[side] = {"team": team, "recent": recent}
    sample = min(len(snapshot["away"]["recent"]), len(snapshot["home"]["recent"]))
    # Compare the same number of games. Require every game in that window to have the metric.
    by_id = {str(row.get("id") or ""): row.get("advanced", {}) for row in history}
    if sample >= 3:
        for key in FORM_METRICS[sport]:
            values = [[by_id[game["gameId"]].get(snapshot[side]["team"], {}).get(key)
                       for game in snapshot[side]["recent"][:sample]] for side in ("away", "home")]
            if all(type(value) in (int, float) and isfinite(value) for series in values for value in series):
                snapshot.setdefault("metrics", {})[key] = {
                    "away": round(mean(values[0]), 4), "home": round(mean(values[1]), 4), "games": sample,
                }
    return snapshot


def publication_forecast(rows, home, away, as_of, sport, models, context, start, selection, entries,
                         *, neutral=False, postseason=False):
    features = v4.feature_state(rows, home, away, as_of, sport, start=start, neutral=neutral,
                                postseason=postseason, verified_finals=True)
    shadow = v4.forecast_features(features, sport, models, v4.context_features(context, as_of))
    winner_key, score_key = selection
    winner = shadow[winner_key]
    if winner_key == "v3" and winner["activeModel"] != "advanced-v3":
        winner_key, winner = "v2", shadow["v2"]
    score = shadow.get(score_key, shadow["v2"])
    model = "elo-v4" if winner_key == "elo" else winner["activeModel"]
    p_home = winner["homeWinProbability"]
    raw = max(p_home, 1 - p_home)
    scale, sample = probability_calibration(entries, model, as_of)
    labels = ["Scoring matchup", "Elo team strength", "Rest advantage", "Opponent-adjusted form", "Schedule workload"]
    labels.extend(METRIC_LABELS[name] for name in METRICS[sport])
    weights = models["v3"][1 if winner_key == "v3" else 0]
    if winner_key == "elo":
        weights = (0., log(10))
    factors = [{"feature": label, "contribution": round(value * weight, 5)}
               for label, value, weight in zip(labels, features.legacy, weights) if abs(value * weight) >= .00001]
    factors.sort(key=lambda factor: abs(factor["contribution"]), reverse=True)
    return {
        "winnerHome": winner["pickedHome"], "homeWinProbability": p_home,
        "winProbability": round(rescale(raw, scale), 4), "rawWinProbability": round(raw, 4),
        "probabilityStatus": "holdout-calibrated estimate" if sample else "experimental estimate",
        "calibrationGames": sample,
        "modelVersion": model, "scoreModelVersion": "independent-score-v4" if score is shadow.get("v4-score") else "team-scoring-v2",
        "rawScoreProjection": {"home": score["projectedHomeScore"], "away": score["projectedAwayScore"]},
        "modelSelection": {"winner": winner_key, "score": score_key if score_key in shadow else "v2",
                           "requestedWinner": selection[0], "evaluatedAt": stamp(as_of)},
        "usedAdvancedFeatures": list(features.coverage) if winner_key == "v3" else [],
        "explanation": {"factors": factors[:5]},
        "teamComparison": team_comparison(rows, home, away, as_of, sport),
        "shadowPredictions": shadow,
    }


def apply_publication(record, forecast, unit):
    home_wins = forecast["winnerHome"]
    home, away = record["home"], record["away"]
    record["team"], record["opponent"] = (home, away) if home_wins else (away, home)
    raw = forecast["rawScoreProjection"]
    h, a = (max(0, int(raw[side] + .5)) for side in ("home", "away"))
    # Independent score forecasts preserve their own orientation, including any draw estimate.
    if forecast["modelSelection"]["score"] == "v2" and (h == a or (h > a) != home_wins):
        h, a = (a + 1, a) if home_wins else (h, h + 1)
    record["projectedScore"] = {"team" + unit: h if home_wins else a, "opponent" + unit: a if home_wins else h}
    record.update({key: value for key, value in forecast.items()
                   if key not in ("homeWinProbability", "winnerHome", "usedAdvancedFeatures")})
    record["rawScoreProjection"] = {side: round(value, 3) for side, value in raw.items()}
    validation = {**record.get("validation", {}), "activeModel": forecast["modelVersion"]}
    validation.pop("fallbackReason", None)
    record.update(validation=validation, fallbackReason=None)
    record["dataCoverage"]["usedAdvancedFeatures"] = forecast["usedAdvancedFeatures"]
    record["analysis"] = (
        "The winner and score models were selected using league-specific historical comparisons. "
        "The displayed factors come from the selected winner model. "
        "Source-reported player availability remains separate from the public winner forecast."
    )
