import unittest
from datetime import datetime, timezone, timedelta
from unittest.mock import patch
import forecast_v3 as v3

class AdvancedTests(unittest.TestCase):
    def test_nba_efficiency_and_pace(self):
        s={"fieldgoals":"40-80","threepointfieldgoals":"10-30","freethrows":"10-20","offensiverebounds":"10","totalturnovers":"12"}
        d=v3.espn_metrics("nba",[("A",s),("B",s)],{"A":100,"B":90})
        self.assertAlmostEqual(d["A"]["pace"],90.8)
        self.assertAlmostEqual(d["A"]["offRating"],10000/90.8)
        self.assertGreater(d["A"]["effectiveFG"],.5)
    def test_missing_metrics(self):
        self.assertEqual(v3.espn_metrics("nfl",[("A",{}),("B",{})],{"A":20,"B":10}),{"A":{},"B":{}})
        self.assertEqual(v3.mlb_metrics({}),{})
    def test_nfl_yards_per_play_uses_offensive_plays(self):
        teams = [("A", {"totalyards": "330", "totaloffensiveplays": "60"}),
                 ("B", {"yardspergame": "300"})]
        metrics = v3.espn_metrics("nfl", teams, {"A": 20, "B": 10})
        self.assertEqual(metrics["A"]["yardsPerPlay"], 5.5)
        self.assertNotIn("yardsPerPlay", metrics["B"])
    def test_training_and_fallback(self):
        now=datetime(2026,11,29,tzinfo=timezone.utc)
        rows=[dict(id=str(i),date=now-timedelta(days=150-i),home="A" if i%2 else "B",away="B" if i%2 else "A",
                   home_score=24 if i%2 else 14,away_score=14 if i%2 else 24,
                   advanced={"A":{"passEfficiency":8.},"B":{"passEfficiency":5.}}) for i in range(140)]
        m=v3.train(rows,"nfl")
        p,eh,ea,n,report=v3.estimate(rows,"A","B",now,"nfl",m)
        self.assertGreater(p,.5)
        self.assertIn("passEfficiency",report["availableFeatures"])
        self.assertTrue(0<=p<=1)
        p,*_=v3.estimate([],"A","B",now,"nfl",v3.train([],"nfl"))
        self.assertEqual(p,.5)
    def test_failure_does_not_invent_stats(self):
        with patch.object(v3,"fetch",return_value={}):
            now=datetime(2026,11,29,tzinfo=timezone.utc)
            r=dict(id="1",date=now,home="A",away="B",home_score=3,away_score=2)
            self.assertEqual(v3.enrich([r],"nhl"),[r])

if __name__=="__main__":unittest.main()
