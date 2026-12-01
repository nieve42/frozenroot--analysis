import json
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import backtest_forecasts as backtest
import collect_forecast_history as collector
import forecast_v2 as v2
import forecast_v3 as v3
import forecast_v4 as v4


class BacktestTests(unittest.TestCase):
    def test_espn_scoreboard_queries_one_historical_day(self):
        observed = datetime(2026, 11, 30, tzinfo=timezone.utc)
        with patch.object(collector, "read_feed", return_value={"events": []}) as read:
            self.assertEqual(collector.espn_day("nba", date(2023, 10, 26), observed), [])
        self.assertEqual(read.call_args.args[1], {"dates": "20231026", "limit": 120})

    def test_past_result_and_later_box_score_are_separately_gated(self):
        start = datetime(2025,10,20,19,tzinfo=timezone.utc)
        row = {"date":start,"final_at":start+timedelta(hours=3),"advanced_at":start+timedelta(hours=8),
               "advanced":{"A":{"passEfficiency":8.}}}
        self.assertEqual(v2.known_history([row],start+timedelta(hours=2)),[])
        self.assertNotIn("advanced",v2.known_history([row],start+timedelta(hours=4))[0])
        self.assertEqual(v2.known_history([row],start+timedelta(hours=8)),[row])
        legacy = {"date":start}
        self.assertEqual(v2.known_history([legacy],start+timedelta(hours=4)),[])
        self.assertEqual(v2.known_history([legacy],start+timedelta(hours=4),verified_finals=True),[legacy])

    def test_strict_json_requires_observed_timestamps(self):
        raw = {"id":"12","date":"2025-10-20T17:00Z","home":"A","away":"B","home_score":20,"away_score":13}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/"history.json"
            path.write_text(json.dumps([raw]),encoding="utf-8")
            with self.assertRaisesRegex(ValueError,"final_at"):
                backtest.read_json(path,"nfl")
            raw["final_at"] = "2025-10-20T20:00Z"
            raw["advanced"] = {"A":{"passEfficiency":7}}
            path.write_text(json.dumps([raw]),encoding="utf-8")
            with self.assertRaisesRegex(ValueError,"advanced_at"):
                backtest.read_json(path,"nfl")

    def test_boxscore_cache_reuses_verified_metrics_and_ignores_empty_results(self):
        start = datetime(2025,10,20,19,tzinfo=timezone.utc)
        rows = [{"id":"12","date":start,"home":"A","away":"B","home_score":102,"away_score":100}]
        summary = {"boxscore":{"teams":[{"team":{"displayName":name},"statistics":[
            {"name":"totalTurnovers","displayValue":"11"}]} for name in ("A","B")]}}
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(v3,"fetch",return_value={}) as fetch:
                self.assertEqual(v3.enrich(rows,"nba",cache_dir=folder),rows)
                self.assertEqual(v3.enrich(rows,"nba",cache_dir=folder),rows)
                self.assertEqual(fetch.call_count,2)
            with patch.object(v3,"fetch",return_value=summary) as fetch:
                expected = v3.enrich(rows,"nba",cache_dir=folder)
                self.assertEqual(expected[0]["advanced"]["A"]["turnovers"],11)
                self.assertEqual(v3.enrich(rows,"nba",cache_dir=folder),expected)
                fetch.assert_called_once()

    def test_windows_grade_common_games_and_coverage_gates_late_snapshot(self):
        games = []
        for season in (2024,2025):
            for day in range(60):
                at = datetime(season,9,1,18,tzinfo=timezone.utc)+timedelta(days=day)
                scores = (21,14) if day%3 else (14,21)
                games.append({"id":f"{season}-{day}","date":at,"final_at":at+timedelta(hours=3),
                              "home":"A" if day%2 else "B","away":"B" if day%2 else "A",
                              "home_score":scores[0],"away_score":scores[1],"season":season,
                              "advanced_at":at+timedelta(hours=5),
                              "advanced":{"A":{"turnovers":day%3},"B":{"turnovers":day%5}},
                              "contexts":[{"recordedAt":(at-timedelta(hours=2)).isoformat(),"availability":{
                                  "home":{"starterRating":2+day%5/5,"unavailableImpact":0},
                                  "away":{"starterRating":2+day%7/7,"unavailableImpact":0}}}]})
        report = backtest.evaluate(games,"nfl",start_season=2025,early_hours=24,late_hours=1,refit_days=30,
                                   training_limit=70,minimum_training=45,history_limit=100,source="test",
                                   availability_policy=backtest.STRICT_AVAILABILITY)
        early, late = (report["windows"][k] for k in ("early","late"))
        self.assertEqual(early["commonGames"],60)
        self.assertEqual(early["commonGames"],late["commonGames"])
        self.assertEqual(early["availabilityExperiment"]["commonGames"],0)
        self.assertEqual(late["availabilityExperiment"]["commonGames"],60)
        self.assertEqual(early["models"]["v1"]["probabilityGames"],0)
        self.assertIsNotNone(early["models"]["v4-score"]["marginMae"])
        self.assertGreaterEqual(early["models"]["v3"]["brier"],0)
        self.assertEqual(early["commonGames"],early["bySeason"]["2025"]["commonGames"])
        for window in (early,late):
            passing = window["featureExperiments"]["passing-and-protection"]
            self.assertEqual(passing["status"],"insufficient-coverage")
            turnovers = window["featureExperiments"]["turnovers"]
            self.assertEqual(turnovers["status"],"graded")
            for model in ("baseline","candidate"):
                self.assertEqual(turnovers["models"][model]["winnerGames"],turnovers["commonGames"])
            for fold in window["folds"]:
                self.assertLessEqual(v4.parse_time(fold["lastFinalAt"]),v4.parse_time(fold["fitAt"]))

    def test_mlb_collector_keeps_only_supported_final_games(self):
        observed = datetime(2025,7,3,20,tzinfo=timezone.utc)
        start = observed-timedelta(days=2)
        final = {"gamePk":200,"gameType":"R","gameDate":start.isoformat(),"status":{"detailedState":"Final"},
                 "teams":{"home":{"score":2,"team":{"name":"A"}},"away":{"score":1,"team":{"name":"B"}}}}
        feed = {"dates":[{"games":[final,dict(final,gamePk=201,resumeDate="2025-07-03"),
                                    dict(final,gamePk=202,gameDate=(observed-timedelta(hours=14)).isoformat()),
                                    dict(final,gamePk=203,status={"detailedState":"Scheduled"})]}]}
        with patch.object(collector,"read_feed",return_value=feed):
            result = collector.collect("mlb",2025,2025,observed)
        self.assertEqual([game["id"] for game in result["games"]],["200"])
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/"scores.json"
            backtest.write_report(path,result)
            games, _, policy = backtest.read_json(path,"mlb")
        self.assertEqual(games[0]["final_at"],start+timedelta(days=1))
        self.assertEqual(policy,backtest.SCORE_FEED_AVAILABILITY)

    def test_nba_archived_utc_start_and_official_scores(self):
        feed = {"lscd":[{"mscd":{"g":[
            {"gid":"0022300451","stt":"Final","gdtutc":"2024-01-01","utctm":"20:00",
             "v":{"tid":1610612750,"s":"106"},"h":{"tid":1610612752,"s":"112"}}]}}]}
        observed = datetime(2025,1,1,tzinfo=timezone.utc)
        with patch.object(collector,"read_feed",return_value=feed):
            row, = collector.collect("nba",2023,2023,observed)["games"]
        self.assertEqual(row["date"],"2024-01-01T20:00:00+00:00")
        self.assertEqual(row["season"],2023)
        self.assertEqual(row["home_score"],112)

    def test_nhl_week_excludes_preseason_and_scores_in_progress(self):
        start = datetime(2025,10,8,18,tzinfo=timezone.utc)
        game = {"id":2025020001,"season":20252026,"gameType":2,"gameState":"OFF","startTimeUTC":start.isoformat(),
                "homeTeam":{"abbrev":"A","score":3},"awayTeam":{"abbrev":"B","score":1}}
        feed = {"gameWeek":[{"date":start.date().isoformat(),"games":[game,dict(game,id=2,gameState="LIVE"),
                                                                     dict(game,id=3,gameType=1)]}]}
        with patch.object(collector,"read_feed",return_value=feed):
            row, = collector.nhl_period(start.date(),start.date(),start+timedelta(days=3))
        self.assertEqual(row["id"],str(game["id"]))
        self.assertEqual(row["season"],2025)


if __name__ == "__main__":
    unittest.main()
