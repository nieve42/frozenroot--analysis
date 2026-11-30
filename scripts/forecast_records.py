"""Shared publication helpers for newly locked forecasts and verified results."""
import json
from datetime import timezone


SETTLED = {"win", "loss", "push", "void"}
AUTOMATED_RESULT_SOURCES = {"ESPN public scoreboard", "ESPN verified schedule", "MLB Stats API final scores"}
SEASON_CUTOFFS = {"nfl": "02-22", "nba": "07-01", "nhl": "07-01"}
INELIGIBLE_STATES = (
    "final", "complet", "closed", "cancel", "postpon", "progress", "quarter",
    "period", "live", "half", "intermission", "delay", "suspend",
)


def stamp(when):
    return when.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def write_json(path, data):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    temporary.replace(path)


def season_for_game(sport, local_day, supplied):
    if type(supplied) is int and 1900 <= supplied <= 2200:
        return supplied
    if sport == "mlb":
        return local_day.year
    return local_day.year - int(local_day.strftime("%m-%d") < SEASON_CUTOFFS[sport])


def scheduled(status):
    return not any(state in str(status or "").lower() for state in INELIGIBLE_STATES)


def cancelled(status):
    return "cancel" in str(status or "").lower()


def score_value(value):
    if type(value) is int:
        return value if value >= 0 else None
    if isinstance(value, str) and value.isascii() and value.isdecimal():
        return int(value)
    return None


def update_result(pick, status, score, now, local_day, source, reason=None):
    previous = pick.get("status") or "pending"
    previous_score = pick.get("actualScore")
    if (previous == status and previous_score == score) or (status == "void" and previous in SETTLED):
        return False
    if previous in SETTLED:
        if not pick.get("automated") and not pick.get("resultVerifiedAt") and pick.get("resultSource") not in AUTOMATED_RESULT_SOURCES:
            return False  # Keep adjudications recorded by the owner outside the automatic pipeline.
        pick.setdefault("resultCorrections", []).append({
            "verifiedAt": stamp(now), "previousStatus": previous,
            "previousActualScore": previous_score, "status": status,
            "actualScore": score, "source": source,
        })
    pick["status"] = status
    if score is None:
        pick.pop("actualScore", None)
    else:
        pick["actualScore"] = score
    pick["resultVerifiedOn"] = local_day.isoformat()
    pick["resultVerifiedAt"] = stamp(now)
    pick["resultSource"] = source
    if reason:
        pick["settlementReason"] = reason
    else:
        pick.pop("settlementReason", None)
    return True


def grade_game(pick, home, away, home_score, away_score, unit, now, local_day, source):
    names = (pick.get("team"), pick.get("opponent"))
    if names == (home, away):
        team, opponent = home_score, away_score
    elif names == (away, home):
        team, opponent = away_score, home_score
    else:
        return False
    status = "win" if team > opponent else "loss" if team < opponent else "push"
    return update_result(pick, status, {"team" + unit: team, "opponent" + unit: opponent},
                         now, local_day, source)


def forecast_details(report, home_games, away_games, raw_home, raw_away, minimum):
    active = report.get("activeModel")
    features = list(report.get("availableFeatures", [])) if active == "advanced-v3" else []
    reason = report.get("fallbackReason")
    if active == "ensemble-v2" and not reason:
        if report.get("trainingGames", 0) < 60 or report.get("validationGames", 0) < 25:
            reason = "insufficient-validation-games"
        else:
            reason = "advanced-model-validation"
    return {
        "dataCoverage": {"homeGames": home_games, "awayGames": away_games,
                         "limited": min(home_games, away_games) < minimum,
                         "availableAdvancedFeatures": list(report.get("availableFeatures", [])),
                         "usedAdvancedFeatures": features},
        "fallbackReason": reason,
        "rawScoreProjection": {"home": round(raw_home, 3), "away": round(raw_away, 3)},
    }


def selection_method(report):
    if report.get("activeModel") == "advanced-v3":
        return "The advanced model weighs scoring, Elo, schedule pressure and covered league statistics."
    if (report.get("v2") or report).get("promoted"):
        return "The model weighs recent scoring, Elo and team rest."
    return "The scoring baseline uses recent scoring and home advantage."
