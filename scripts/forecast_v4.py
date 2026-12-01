"""Experimental forecasts used by shadow logging and historical replay."""
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from math import exp, isfinite, log, sqrt

import forecast_v2 as v2
import forecast_v3 as v3


@dataclass(frozen=True)
class Features:
    legacy: tuple
    extra: tuple
    home_score: float
    away_score: float
    sample: int
    coverage: tuple
    home_rate: float
    legacy_home: float
    legacy_away: float


@dataclass(frozen=True)
class Example:
    features: Features
    home_score: int
    away_score: int
    start: datetime
    context: tuple | None = None


def season_key(at, sport):
    season_month = {"nfl": 3, "nba": 7, "nhl": 7, "mlb": 1}[sport]
    return at.year - (at.month < season_month)


def parse_time(value):
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return stamp.astimezone(timezone.utc) if stamp.tzinfo else None


def context_features(context, at):
    """Use structured, explicitly timestamped availability estimates only."""
    if not isinstance(context, dict):
        return None
    observed = parse_time(context.get("recordedAt"))
    if not observed or observed > at:
        return None
    report = context.get("availabilityReports")
    if isinstance(report, dict):
        home, away = report.get("home"), report.get("away")
        if isinstance(home, dict) and isinstance(away, dict):
            counts = [(home.get(status), away.get(status)) for status in ("out", "doubtful", "questionable")]
            if all(type(value) is int and value >= 0 for pair in counts for value in pair):
                return tuple(h - a for h, a in counts)
    availability = context.get("availability")
    if not isinstance(availability, dict):
        return None
    home, away = availability.get("home"), availability.get("away")
    if not isinstance(home, dict) or not isinstance(away, dict):
        return None
    differences = []
    for name in ("starterRating", "unavailableImpact"):
        h, a = home.get(name), away.get(name)
        if any(type(value) not in (int, float) or not isfinite(value) for value in (h, a)):
            return None
        differences.append(h - a)
    return tuple(differences)


def score_form(rows, home, away, at, sport, postseason=False):
    """Replay the score-only V1 rule within its original recent-form window."""
    base, edge, _, decay, _ = v2.CONFIG[sport]
    regular_days = {"nfl": 49, "nba": 24, "nhl": 24, "mlb": 100}[sport]
    spring_days = {"nfl": 0, "nba": 30, "nhl": 10, "mlb": 0}[sport]
    pseudo = 8. if sport == "mlb" else (4. if base > 10 else 5.)
    totals = {team: [base*pseudo, base*pseudo, pseudo] for team in (home, away)}
    for row in rows:
        when = row["date"]
        age = (at-when).total_seconds()/86400
        if sport == "mlb":
            if row.get("postseason", False) != postseason:
                continue
            if when.year < at.year and when.month in (9, 10):
                october = datetime(when.year, 10, 31, tzinfo=timezone.utc)
                weight = .14*exp(-max(0, (october-when).days)/45)
            elif when.year == at.year and age <= regular_days:
                weight = exp(-age/(45 if postseason else 32))
            else:
                continue
        elif age <= regular_days:
            weight = exp(-age/decay)
        elif spring_days and at.month in (10, 11) and when.year == at.year:
            spring_start = datetime(at.year, 3, 15, tzinfo=timezone.utc)
            if not spring_start <= when < spring_start+timedelta(days=spring_days):
                continue
            spring_end = spring_start+timedelta(days=31)
            weight = .36*exp(-max(0., (spring_end-when).total_seconds()/86400)/40)
        else:
            continue
        for team, f, a in ((row["home"], row["home_score"], row["away_score"]),
                           (row["away"], row["away_score"], row["home_score"])):
            if team in totals:
                bucket = totals[team]
                bucket[0] += weight*f
                bucket[1] += weight*a
                bucket[2] += weight
    ho, hd, hw = totals[home]
    ao, ad, aw = totals[away]
    floor = .6 if sport == "mlb" else .3
    return max(floor, (ho/hw+ad/aw+edge)/2), max(floor, (ao/aw+hd/hw-edge)/2)


def feature_state(rows, home, away, at, sport, *, start=None, neutral=False, postseason=False, verified_finals=False):
    """Build pregame model features from timestamp-eligible final rows."""
    base, _, scale, _, normal_rest = v2.CONFIG[sport]
    rows = v2.known_history(sorted(rows,key=lambda r:r["date"]),at,verified_finals=verified_finals)
    x, eh, ea, n, coverage = v3.advanced_features(rows, home, away, at, sport)
    start = start or at
    ratings = defaultdict(lambda:1500.)
    season_games = defaultdict(int)
    recent = defaultdict(list)
    current_season = None
    decided = home_wins = 0
    for row in rows:
        h, a = row["home"], row["away"]
        hs, aw = row["home_score"], row["away_score"]
        season = season_key(row["date"], sport)
        if season != current_season:
            ratings = defaultdict(lambda:1500., {team:1500.+.68*(rating-1500.) for team,rating in ratings.items()})
            season_games.clear()
            current_season = season
        edge = 0 if row.get("neutral") else 45
        expect = v2.sigmoid((ratings[h]-ratings[a]+edge)*log(10)/400)
        actual = 1. if hs > aw else .5 if hs == aw else 0.
        change = 20*(actual-expect)
        ratings[h] += change
        ratings[a] -= change
        season_games[h] += 1
        season_games[a] += 1
        if hs != aw and not row.get("neutral"):
            decided += 1
            home_wins += int(hs > aw)
        if (start-row["date"]).total_seconds()/86400 <= 4*normal_rest:
            recent[h].append(row["date"])
            recent[a].append(row["date"])
    if current_season != season_key(start, sport):
        ratings = defaultdict(lambda:1500., {team:1500.+.68*(rating-1500.) for team,rating in ratings.items()})
        season_games.clear()
    context_elo = (ratings[home]-ratings[away]+(0 if neutral else 45))/400
    early = 1/(1+min(season_games[home],season_games[away])/8)
    def rest(team):
        return min(2., (start-recent[team][-1]).total_seconds()/86400/normal_rest) if recent[team] else 2.
    def count(team, days):
        return sum(start-date <= timedelta(days=days) for date in recent[team])
    extras = (context_elo, context_elo*early, rest(home)-rest(away),
              count(away, 1)-count(home, 1), count(away, 3*normal_rest)-count(home, 3*normal_rest),
              (eh+ea-2*base)/scale, float(neutral))
    legacy_home, legacy_away = score_form(rows, home, away, at, sport, postseason)
    home_rate = (home_wins+5)/(decided+10)
    return Features(tuple(x), extras, eh, ea, n, tuple(coverage), home_rate, legacy_home, legacy_away)


@dataclass(frozen=True)
class Fitted:
    location: tuple
    scale: tuple
    weights: tuple
    classification: bool

    def estimate(self, predictors):
        value = self.weights[0]+sum(w*max(-4., min(4., (x-m)/s))
                                    for x,m,s,w in zip(predictors,self.location,self.scale,self.weights[1:]))
        return v2.sigmoid(value) if self.classification else value


def fit_linear(samples, *, classification=False):
    """Standardized ridge regression or logistic regression with L2 penalty."""
    if len(samples) < 40 or (classification and len({y for _,y in samples}) < 2):
        return None
    n = len(samples)
    columns = list(zip(*(x for x,_ in samples)))
    location = tuple(sum(c)/n for c in columns)
    scale = tuple(max(.1, sqrt(sum((x-m)**2 for x in c)/n)) for c,m in zip(columns,location))
    prepared = [(tuple([1.]+[max(-4., min(4., (a-m)/s)) for a,m,s in zip(x,location,scale)]),y)
                for x,y in samples]
    weights = [0.]*(1+len(location))
    step = .5 if classification else .20/len(weights)
    for _ in range(110):
        grad = [0.]*len(weights)
        for x,y in prepared:
            value = sum(a*b for a,b in zip(x,weights))
            error = (v2.sigmoid(value) if classification else value)-y
            for i,v in enumerate(x):
                grad[i] += error*v
        weights = [w-step*(g/n+(.04*w if i else 0)) for i,(w,g) in enumerate(zip(weights,grad))]
    return Fitted(location,scale,tuple(weights),classification)


def candidate_inputs(features):
    return features.legacy+features.extra


def prepare_examples(examples, sport, trained_v3=None, cutoff=None, boxscore_games=0):
    """Fit all shadow candidates from chronologically eligible training examples."""
    base, _, scale, _, _ = v2.CONFIG[sport]
    decided = [e for e in examples if e.home_score != e.away_score]
    if trained_v3 is None:
        samples = [(e.features.legacy,int(e.home_score>e.away_score),e.start,e.features.sample)
                   for e in decided if e.features.sample >= 3]
        trained_v3 = v3.fit_examples(samples, cutoff, boxscore_games)
    form = fit_linear([(candidate_inputs(e.features),int(e.home_score>e.away_score)) for e in decided],
                      classification=True)
    eligible = [e for e in decided if e.context is not None]
    availability = {
        width: fit_linear([(candidate_inputs(e.features)+e.context,int(e.home_score>e.away_score))
                           for e in eligible if len(e.context) == width], classification=True)
        for width in {len(e.context) for e in eligible}
    }
    margin = fit_linear([(candidate_inputs(e.features),(e.home_score-e.away_score)/scale) for e in examples])
    total = fit_linear([(candidate_inputs(e.features),(e.home_score+e.away_score-2*base)/scale) for e in examples])
    return {"v3":trained_v3,"form":form,"availability":availability,"availabilityGames":len(eligible),
            "margin":margin,"total":total}


def prepare(rows, sport, trained_v3=None):
    """Prepare candidates for a current scheduled run without refitting V3 twice."""
    rows = sorted(rows,key=lambda row:row["date"])
    if trained_v3 is None:
        trained_v3 = v3.train(rows,sport)
    examples = []
    for i,row in enumerate(rows):
        at = row["date"]
        features = feature_state(rows[:i],row["home"],row["away"],at,sport,
                                 neutral=row.get("neutral",False),postseason=row.get("postseason",False))
        if features.sample >= 3:
            examples.append(Example(features,row["home_score"],row["away_score"],at,context_features(row.get("context"),at)))
    return prepare_examples(examples,sport,trained_v3)


def prediction(probability, home_score, away_score, active, *, picked_home=None):
    return {"pickedHome":probability >= .5 if picked_home is None else picked_home,
            "homeWinProbability":probability,"projectedHomeScore":home_score,"projectedAwayScore":away_score,
            "activeModel":active}


def forecast_features(features, sport, models, context=None):
    base, _, scale, _, _ = v2.CONFIG[sport]
    base_weights, advanced_weights, report = models["v3"]
    eh, ea = features.home_score,features.away_score
    x = features.legacy
    v2_p = v2.probability(x,base_weights,features.sample)
    v3_p = v2.probability(x,advanced_weights or base_weights,features.sample)
    v3_active = "advanced-v3" if advanced_weights else "ensemble-v2"
    v1h,v1a = features.legacy_home,features.legacy_away
    result = {"home":prediction(features.home_rate,None,None,"home-team",picked_home=True),
              "elo":prediction(v2.sigmoid(x[1]*log(10)),None,None,"elo"),
              "v1":prediction(None,v1h,v1a,"score-form-v1",picked_home=v1h>=v1a),
              "v2":prediction(v2_p,eh,ea,"ensemble-v2" if report["v2"].get("promoted") else "score-baseline-v2"),
              "v3":prediction(v3_p,eh,ea,v3_active)}
    predictors = candidate_inputs(features)
    if models["form"]:
        result["v4-form"] = prediction(models["form"].estimate(predictors),eh,ea,"experimental-form-v4")
    availability_model = models["availability"].get(len(context)) if context is not None else None
    if availability_model:
        p = availability_model.estimate(predictors+context)
        result["v4-availability"] = prediction(p,eh,ea,"experimental-availability-v4")
    if models["margin"] and models["total"]:
        t = max(0,models["total"].estimate(predictors)*scale+2*base)
        raw_margin = models["margin"].estimate(predictors)*scale
        m = max(-t,min(t,raw_margin))
        result["v4-score"] = prediction(v3_p,(t+m)/2,(t-m)/2,"experimental-score-v4")
    return result


def shadow(rows, home, away, as_of, sport, models, context=None, *, start=None, neutral=False, postseason=False):
    features = feature_state(rows,home,away,as_of,sport,start=start,neutral=neutral,postseason=postseason,
                             verified_finals=True)
    return forecast_features(features,sport,models,context_features(context,as_of))
