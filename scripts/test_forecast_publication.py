"""Regression tests for pregame locks, delayed fixtures and verified corrections."""
import json
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import auto_mlb_picks as mlb
import auto_sports_picks as sports
from forecast_records import season_for_game, write_json
from model_selection import apply_publication, choose_models, probability_calibration, team_comparison
from publication_status import record_stage


NOW = datetime(2026, 11, 30, 2, tzinfo=timezone.utc)
PAST = "2026-11-30T00:00:00Z"


def automatic_pick(game_id, unit):
    return {"gameId": game_id, "team": "Home", "opponent": "Away", "status": "pending",
            "locked": True, "automated": True, "projectedScore": {"team" + unit: 25},
            "winProbability": 0.6}


def mlb_game(away, home, state="Final"):
    return {"gameDate": PAST, "status": {"detailedState": state}, "teams": {
        "home": {"team": {"name": "Home"}, "score": home},
        "away": {"team": {"name": "Away"}, "score": away},
    }}


class PublicationTest(unittest.TestCase):
    def test_team_comparison_uses_latest_unique_finals_and_complete_box_score_windows(self):
        def game(i, team, days):
            return {"id": str(i), "date": NOW - timedelta(days=days), "home": team, "away": "Opponent",
                    "home_score": 108, "away_score": 100,
                    "advanced": {team: {"offRating": 110 + i, "effectiveFG": .5}}}
        rows = [game(i, "Home", i) for i in (1, 2, 3)] + [game(i, "Away", i - 3) for i in (4, 5, 6)]
        rows[0]["advanced"]["Home"].pop("effectiveFG")
        duplicate = dict(rows[0])
        late = dict(game(9, "Home", 0.25), final_at=NOW + timedelta(hours=1))
        form = team_comparison([*rows, duplicate, late], "Home", "Away", NOW, "nba")
        self.assertEqual([row["gameId"] for row in form["home"]["recent"]], ["1", "2", "3"])
        self.assertEqual(form["away"]["recent"][0]["opponent"], "Opponent")
        self.assertEqual(form["metrics"], {"offRating": {"home": 112, "away": 115, "games": 3}})

    def test_league_selection_requires_completed_holdout_and_independent_score_gain(self):
        def models(elo_accuracy, total_error):
            base = {"winnerGames": 250, "accuracy": .60, "brier": .23,
                    "scoreGames": 250, "marginMae": 10., "totalMae": 12.}
            return {"v2": base, "elo": {**base, "accuracy": elo_accuracy, "brier": .22},
                    "v4-score": {**base, "marginMae": 9., "totalMae": total_error}}
        seasons = {"2024": {"models": models(.64, 11.)}, "2025": {"models": models(.62, 11.)},
                   "2026": {"models": models(.54, 14.)}}
        report = {"windows": {"early": {"bySeason": seasons}}}
        self.assertEqual(choose_models(report, 2026), ("elo", "v4-score"))
        self.assertEqual(choose_models(report, 2027), ("v2", "v2"))

    def test_independent_score_does_not_rewrite_winner_or_force_score_orientation(self):
        record = {"home": "Home", "away": "Away", "dataCoverage": {}}
        forecast = {"winnerHome": False, "modelVersion": "elo-v4", "usedAdvancedFeatures": [],
                    "modelSelection": {"score": "v4-score"},
                    "rawScoreProjection": {"home": 25.3, "away": 21.2}}
        apply_publication(record, forecast, "Points")
        self.assertEqual(record["team"], "Away")
        self.assertEqual(record["projectedScore"], {"teamPoints": 21, "opponentPoints": 25})

    def test_calibration_uses_only_results_verified_at_the_cutoff(self):
        picks = []
        for sample in range(110):
            created = NOW - timedelta(days=111 - sample)
            picks.append({"status": "win" if sample % 2 == 0 else "loss", "modelVersion": "elo-v4",
                          "automated": True, "createdAt": created.isoformat(), "rawWinProbability": .8,
                          "resultVerifiedAt": (created + timedelta(hours=1)).isoformat()})
        self.assertEqual(probability_calibration(picks, "elo-v4", NOW)[0], .5)
        for pick in picks[70:]:
            pick["resultVerifiedAt"] = (NOW + timedelta(days=1)).isoformat()
        self.assertEqual(probability_calibration(picks, "elo-v4", NOW), (1., 0))

    def test_espn_postponement_preserves_pick_and_correction_preserves_forecast(self):
        pick = automatic_pick("fixture", "Points")
        visible = {"fixture": {"dateUTC": PAST, "home": "Home", "away": "Away", "status": "Postponed"}}
        config = sports.SPORTS["nfl"]
        self.assertEqual(sports.settle([pick], {}, NOW, config, visible), 0)
        self.assertEqual(pick["status"], "pending")
        visible["fixture"].update(status="Final", homeScore=20, awayScore=16)
        self.assertEqual(sports.settle([pick], {}, NOW, config, visible), 1)
        self.assertEqual(pick["status"], "win")
        visible["fixture"].update(awayScore=22)
        self.assertEqual(sports.settle([pick], {}, NOW, config, visible), 1)
        self.assertEqual(sports.settle([pick], {}, NOW, config, visible), 0)
        self.assertEqual(pick["status"], "loss")
        self.assertEqual(pick["resultCorrections"][0]["previousActualScore"], {"teamPoints": 20, "opponentPoints": 16})
        self.assertEqual(pick["projectedScore"], {"teamPoints": 25})
        self.assertEqual(pick["winProbability"], 0.6)

    def test_mlb_doubleheader_uses_exact_game_id_and_cancel_is_void(self):
        picks = [automatic_pick(str(i), "Runs") for i in range(1, 4)]
        games = {"1": mlb_game(2, 3), "2": mlb_game(4, 1), "3": mlb_game(None, None, "Cancelled")}
        self.assertEqual(mlb.settle(picks, games, [], NOW), 3)
        self.assertEqual([p["status"] for p in picks], ["win", "loss", "void"])
        self.assertNotIn("actualScore", picks[2])

    def test_historical_owner_override_remains(self):
        pick = {"gameId": "fixture", "team": "Home", "opponent": "Away",
                "locked": True, "status": "void", "resultSource": "Adjudicated by owner"}
        game = {"dateUTC": PAST, "home": "Home", "away": "Away",
                "status": "Final", "homeScore": 15, "awayScore": 6}
        self.assertEqual(sports.settle([pick], {}, NOW, sports.SPORTS["nfl"], {"fixture": game}), 0)
        self.assertEqual(pick["status"], "void")

    def test_new_forecast_keeps_coverage_season_and_pregame_cutoff(self):
        game = {"id": "fixture", "dateUTC": "2026-11-30T03:00:00Z", "home": "Home", "away": "Away"}
        start = sports.datetime_utc(game["dateUTC"])
        pick = sports.forecast(game, sports.SPORTS["nfl"], {}, start, NOW, "nfl")
        self.assertEqual(pick["seasonId"], 2026)
        self.assertTrue(pick["dataCoverage"]["limited"])
        self.assertIn("rawScoreProjection", pick)
        self.assertIsNone(sports.forecast(game, sports.SPORTS["nfl"], {}, start, start, "nfl"))
        self.assertEqual(season_for_game("nba", date(2027, 3, 10), None), 2026)

    def test_forecast_phase_locks_comparison_once(self):
        game = {"id": "fixture", "dateUTC": "2026-11-30T03:00:00Z", "home": "Home", "away": "Away"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            auto_file = root / "auto-nfl-picks.json"
            write_json(auto_file, {"picks": []})
            write_json(root / "nfl-picks.json", {"picks": []})
            write_json(root / "nfl-schedule.json", {"startDate": "2026-11-24", "games": [game]})
            with (patch.object(sys, "argv", ["auto_sports_picks.py", "--sport", "nfl", "--phase", "forecast"]),
                  patch.object(sports, "ROOT", root), patch.object(sports, "utc_now", return_value=NOW),
                  patch.object(sports, "fetch_results", return_value={}) as source,
                  patch.object(sports.v3, "pregame_context", return_value={"status": "unavailable"})):
                sports.main()
                first = auto_file.read_text(encoding="utf-8")
                sports.main()
                self.assertEqual(source.call_count, 1)
            self.assertEqual(auto_file.read_text(encoding="utf-8"), first)
            pick = json.loads(first)["picks"][0]
            self.assertIn("v2", pick["shadowPredictions"])
            self.assertIn("v3", pick["shadowPredictions"])
            self.assertEqual(pick["pregameContext"]["recordedAt"], "2026-11-30T02:00:00Z")
            self.assertEqual(pick["fallbackReason"], "insufficient-history")

    def test_failed_or_skipped_stage_preserves_last_success(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "publication.json"
            record_stage(path, "nfl", "schedule", "success", NOW)
            record_stage(path, "nfl", "schedule", "failure", NOW + timedelta(hours=1))
            record_stage(path, "nfl", "predictions", "skipped", NOW + timedelta(hours=1))
            status = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(status["schedule"]["updatedAt"], "2026-11-30T02:00:00Z")
            self.assertEqual(status["schedule"]["status"], "failure")
            self.assertEqual(status["predictions"]["status"], "skipped")
            self.assertIsNone(status["predictions"]["updatedAt"])


if __name__ == "__main__":
    unittest.main()
