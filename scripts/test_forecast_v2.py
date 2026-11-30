import unittest
from datetime import datetime, timezone, timedelta
import forecast_v2 as v2
import auto_sports_picks as sports
import auto_mlb_picks as mlb

class ForecastTests(unittest.TestCase):
    def setUp(self):
        self.now=datetime(2026,11,29,tzinfo=timezone.utc)
        self.rows=[dict(date=self.now-timedelta(days=150-i),
                        home="A" if i%2 else "B",away="B" if i%2 else "A",
                        home_score=24 if i%2 else 14,away_score=14 if i%2 else 24)
                   for i in range(140)]
    def test_train_and_estimate(self):
        model=v2.train(self.rows,"nfl")
        self.assertGreater(model[1]["validationGames"],0)
        p,*_=v2.estimate(self.rows,"A","B",self.now,"nfl",model)
        self.assertGreater(p,.5)
        self.assertLess(p,1)
    def test_no_data(self):
        for sport in v2.CONFIG:
            p,*_=v2.estimate([],"A","B",self.now,sport,v2.train([],sport))
            self.assertEqual(p,.5)
    def test_diagnostics(self):
        d=v2.diagnostics([{"status":"win","winProbability":.8},
                          {"status":"loss","winProbability":.6},
                          {"status":"pending","winProbability":.8},
                          {"status":"win"}])
        self.assertEqual(d["graded"],2)
        self.assertAlmostEqual(d["brier"],.2)
    def test_sports_integration(self):
        for sport,config in sports.SPORTS.items():
            t=self.now+timedelta(days=1)
            g=dict(id="1",away="B",home="A",dateUTC=t.isoformat())
            p=sports.forecast(g,config,{},t,self.now,sport,self.rows,v2.train(self.rows,sport))
            self.assertGreaterEqual(p["winProbability"],.5)
            self.assertGreater(p["projectedScore"]["team"+config["score_key"]],
                               p["projectedScore"]["opponent"+config["score_key"]])
            self.assertIsNone(sports.forecast(g,config,{},self.now,self.now,sport))
    def test_mlb_integration(self):
        g=dict(gamePk="1",away="B",home="A",gameType="R",status="Scheduled",
               startUTC=(self.now+timedelta(days=1)).isoformat())
        p=mlb.make_pick(g,{},self.now,[],v2.train([],"mlb"))
        self.assertEqual(p["winProbability"],.5)
        self.assertGreater(p["projectedScore"]["teamRuns"],p["projectedScore"]["opponentRuns"])
        g["startUTC"]=self.now.isoformat()
        self.assertIsNone(mlb.make_pick(g,{},self.now))

if __name__=="__main__":
    unittest.main()
