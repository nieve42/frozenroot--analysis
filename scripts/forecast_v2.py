"""Frozen Root v2: leakage-resistant score/Elo ensemble, no external dependencies.

Historical training uses observed final timestamps when provided. For older
rows, a 24-hour lag is used as a conservative proxy for final availability.
"""
import math
from collections import defaultdict
from datetime import timedelta

VERSION = "ensemble-v2"
CONFIG = {
    "nfl": (22., 2., 13.5, 42., 7.),
    "nba": (112., 2.5, 12., 24., 2.),
    "nhl": (3.05, .28, 2.4, 24., 2.),
    "mlb": (4.45, .26, 3.4, 35., 1.),
}

def sigmoid(x):
    return 1 / (1 + math.exp(-max(-30, min(30, x))))

def features(rows, home, away, at, sport):
    base, edge, scale, decay, normal_rest = CONFIG[sport]
    ratings = defaultdict(lambda: 1500.)
    totals = defaultdict(lambda: [0., 0., 0., 0])
    last = {}
    for r in rows:
        h, a = r["home"], r["away"]
        hs, as_ = r["home_score"], r["away_score"]
        age = max(0., (at-r["date"]).total_seconds()/86400)
        weight = math.exp(-age/decay)
        for team, scored, allowed in ((h, hs, as_), (a, as_, hs)):
            t = totals[team]
            t[0] += weight*scored
            t[1] += weight*allowed
            t[2] += weight
            t[3] += 1
            last[team] = r["date"]
        p = sigmoid((ratings[h]-ratings[a]+45)*math.log(10)/400)
        change = 20*((1. if hs>as_ else .5 if hs==as_ else 0.)-p)
        ratings[h] += change
        ratings[a] -= change
    def rates(t):
        s, a, w, n = totals[t]
        return (s+base*4)/(w+4), (a+base*4)/(w+4), n
    ho, hd, hn = rates(home)
    ao, ad, an = rates(away)
    eh, ea = max(.3, (ho+ad)/2+edge/2), max(.3, (ao+hd)/2-edge/2)
    def rest(t):
        return min(normal_rest*2, (at-last[t]).total_seconds()/86400) if t in last else normal_rest
    x = [(eh-ea)/scale, (ratings[home]-ratings[away]+45)/400, (rest(home)-rest(away))/normal_rest]
    return x, eh, ea, min(hn, an)

def loss(p,y):
    p=max(.000001,min(.999999,p))
    return -math.log(p if y else 1-p)

def predict(x, weights):
    return sigmoid(sum(a*b for a,b in zip(x,weights)))

def known_history(rows, at, *, verified_finals=False):
    """Return only results and advanced features available at the cutoff."""
    earlier = []
    for row in rows:
        if row["date"] >= at:
            continue
        final_at = row.get("final_at")
        if final_at is None:
            final_at = row["date"] if verified_finals else row["date"]+timedelta(days=1)
        if final_at > at:
            continue
        advanced_at = row.get("advanced_at")
        if advanced_at and advanced_at > at:
            row = {key: value for key, value in row.items() if key != "advanced"}
        earlier.append(row)
    return earlier

def probability(x, weights, sample):
    """Shrink both validation and served probabilities with limited history."""
    return .5+(predict(x,weights)-.5)*min(1.,sample/8)

def train(rows, sport):
    """Fit candidate weights on earlier games, test on later held-out games.
    Promote only if both accuracy and log loss match or beat score baseline.
    """
    ordered=sorted(rows,key=lambda r:r["date"])
    examples=[]
    for i,r in enumerate(ordered):
        if r["home_score"]==r["away_score"]:
            continue
        prior=known_history(ordered[:i],r["date"])
        x,_,_,n=features(prior,r["home"],r["away"],r["date"],sport)
        if n>=3:
            examples.append((x,int(r["home_score"]>r["away_score"]),n))
    return fit_examples(examples)

def fit_examples(examples):
    """Fit from precomputed chronological features shared by the replayer."""
    default=(1.6,0.,0.)
    report={"sampleGames":len(examples),"trainingGames":0,"validationGames":0,"promoted":False}
    if len(examples)<80:
        report["fallbackReason"]="insufficient-history"
        return default, report
    split=int(len(examples)*.7)
    training, validation=examples[:split], examples[split:]
    w=list(default)
    for _ in range(150):
        grad=[0.,0.,0.]
        for x,y,_ in training:
            err=predict(x,w)-y
            for j in range(3):
                grad[j]+=err*x[j]
        w=[v-.3*(g/len(training)+.015*v) for v,g in zip(w,grad)]
    def metrics(weights):
        ps=[(probability(x,weights,n),y) for x,y,n in validation]
        return {"accuracy":sum((p>=.5)==bool(y) for p,y in ps)/len(ps),
                "logLoss":sum(loss(p,y) for p,y in ps)/len(ps),
                "brier":sum((p-y)**2 for p,y in ps)/len(ps)}
    baseline,candidate=metrics(default),metrics(w)
    promote=candidate["accuracy"]>=baseline["accuracy"] and candidate["logLoss"]<baseline["logLoss"]
    report.update(trainingGames=len(training),validationGames=len(validation),
                  baseline=baseline,candidate=candidate,promoted=promote,
                  fallbackReason=None if promote else "chronological-validation")
    return tuple(w) if promote else default,report

def estimate(rows,home,away,at,sport,trained):
    weights,report=trained
    x,eh,ea,n=features(sorted(rows,key=lambda r:r["date"]),home,away,at,sport)
    p=probability(x,weights,n)
    return p,eh,ea,n,report

def diagnostics(entries):
    rows=[(p["winProbability"],int(p["status"]=="win")) for p in entries
          if p.get("status") in ("win","loss") and isinstance(p.get("winProbability"),(int,float))
          and .5<=p["winProbability"]<=1]
    if not rows:
        return {"graded":0}
    bins=[]
    for lo,hi in ((.5,.6),(.6,.7),(.7,.8),(.8,1.01)):
        group=[(p,y) for p,y in rows if lo<=p<hi]
        if group:
            bins.append({"from":lo,"to":min(hi,1),"games":len(group),
                         "meanProbability":sum(p for p,y in group)/len(group),
                         "winRate":sum(y for p,y in group)/len(group)})
    return {"graded":len(rows),"brier":sum((p-y)**2 for p,y in rows)/len(rows),
            "logLoss":sum(loss(p,y) for p,y in rows)/len(rows),"confidenceBins":bins}
