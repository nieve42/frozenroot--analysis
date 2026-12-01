"""V3 experimental sport-specific box-score candidate.
Network errors or missing fields never become fabricated statistics.
Only historical final games enter training; candidate must beat V2 on
chronological validation before it can influence an official auto forecast.
"""
import math
import json
import csv
import gzip
import io
import os
import tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.parse import urlencode
from collections import defaultdict
import forecast_v2 as v2

ESPN={"nfl":"football/nfl","nba":"basketball/nba","nhl":"hockey/nhl"}
LIMITS={"nfl":140,"nba":220,"nhl":220,"mlb":220}
# Each metric is oriented so a higher number is better except where noted.
METRICS={
 "nfl":{"passEfficiency":1,"yardsPerPlay":1,"sackRate":-1,"turnovers":-1,"offEPA":1,"defEPA":-1,"passEPA":1},
 "nba":{"offRating":1,"defRating":-1,"pace":1,"effectiveFG":1,"turnovers":-1},
 "nhl":{"savePct":1,"powerPlayPct":1,"penaltyKillPct":1,"shotShare":1},
 "mlb":{"ops":1,"strikeoutWalk":1,"fip":-1,"reliefPitches":-1}
}
def fetch(url):
    try:
        with urlopen(Request(url,headers={"User-Agent":"FrozenRootResearch/3.0","Accept":"application/json"}),timeout=8) as r:
            return json.load(r)
    except Exception:
        return {}

def number(x):
    try:
        if isinstance(x,bool): return None
        y=float(str(x).replace(",","").replace("%",""))
        return y if math.isfinite(y) else None
    except (ValueError,TypeError): return None

def ratio(x):
    try:
        a,b=str(x).split("-")
        a,b=float(a),float(b)
        return a/b if b>0 else None
    except (ValueError,TypeError): return None

def div(a,b):
    return a/b if a is not None and b is not None and b>0 else None

def stats_map(team):
    return {str(s.get("name","")).lower():s.get("displayValue",s.get("value"))
            for s in team.get("statistics",[]) if isinstance(s,dict)}

def get(s,*names):
    for key in names:
        x=number(s.get(key.lower()))
        if x is not None: return x
    return None

def pair(s,*names):
    for key in names:
        try:
            a,b=str(s.get(key.lower())).split("-")
            return float(a),float(b)
        except (ValueError,TypeError): pass
    return None,None

def espn_metrics(sport,teams,scores):
    if len(teams)!=2:return {}
    result={}
    for i,(name,s) in enumerate(teams):
        opp,other=teams[1-i]
        m={}
        if sport=="nfl":
            m["passEfficiency"]=get(s,"yardsPerPass","yardsPerPassAttempt","netYardsPerPassAttempt")
            yards_per_play=get(s,"yardsPerPlay","netYardsPerPlay")
            if yards_per_play is None:
                yards_per_play=div(get(s,"totalYards","netTotalYards"),
                                   get(s,"totalOffensivePlays","offensivePlays","plays"))
            m["yardsPerPlay"]=yards_per_play
            sacks,_=pair(s,"sacksYardsLost")
            if sacks is None:sacks=get(s,"sacks")
            _,attempts=pair(s,"completionAttempts","completionsAttempts")
            if sacks is not None and attempts is not None:
                m["sackRate"]=div(sacks,attempts+sacks)
            m["turnovers"]=get(s,"turnovers","totalTurnovers")
        elif sport=="nba":
            fg,fga=pair(s,"fieldGoalsMade-fieldGoalsAttempted","fieldGoals")
            th,_=pair(s,"threePointFieldGoalsMade-threePointFieldGoalsAttempted","threePointFieldGoals")
            _,fta=pair(s,"freeThrowsMade-freeThrowsAttempted","freeThrows")
            orb=get(s,"offensiveRebounds");tov=get(s,"totalTurnovers","turnovers")
            ofg,ofga=pair(other,"fieldGoalsMade-fieldGoalsAttempted","fieldGoals")
            _,ofta=pair(other,"freeThrowsMade-freeThrowsAttempted","freeThrows")
            oorb=get(other,"offensiveRebounds");otov=get(other,"totalTurnovers","turnovers")
            if all(v is not None for v in (fga,fta,orb,tov,ofga,ofta,oorb,otov)):
                poss=(fga+.44*fta-orb+tov+ofga+.44*ofta-oorb+otov)/2
                if poss>0:
                    m.update(pace=poss,offRating=100*scores[name]/poss,defRating=100*scores[opp]/poss)
            if fg is not None and th is not None:m["effectiveFG"]=div(fg+.5*th,fga)
            m["turnovers"]=tov
        elif sport=="nhl":
            shots=get(s,"shotsTotal","shots","shotsOnGoal")
            against=get(other,"shotsTotal","shots","shotsOnGoal")
            if shots is not None and against is not None:m["shotShare"]=div(shots,shots+against)
            if against is not None and against>=scores[opp]:m["savePct"]=div(against-scores[opp],against)
            for key in ("powerPlayGoals-powerPlayOpportunities","powerPlayGoals","powerPlay"):
                pp=ratio(s.get(key.lower()));pk=ratio(other.get(key.lower()))
                if pp is not None:m["powerPlayPct"]=pp
                if pk is not None:m["penaltyKillPct"]=1-pk
                if pp is not None or pk is not None:break
        result[name]={k:v for k,v in m.items() if v is not None}
    return result

def mlb_metrics(data):
    teams=data.get("teams",{})
    out={}
    for side in ("home","away"):
        t=teams.get(side,{})
        team=t.get("team",{}).get("name")
        if not team:continue
        b=t.get("teamStats",{}).get("batting",{})
        p=t.get("teamStats",{}).get("pitching",{})
        m={}
        obp,slg=number(b.get("obp")),number(b.get("slg"))
        if obp is not None and slg is not None:m["ops"]=obp+slg
        k,bb=number(p.get("strikeOuts")),number(p.get("baseOnBalls"))
        if k is not None and bb is not None:m["strikeoutWalk"]=k-bb
        # FIP component (no league FIP constant): not SIERA or xFIP.
        hr,hbp=number(p.get("homeRuns")),number(p.get("hitBatsmen"))
        ip=str(p.get("inningsPitched","")).split(".")
        try: innings=int(ip[0])+(int(ip[1])/3 if len(ip)==2 and ip[1] in ("0","1","2") else 0)
        except ValueError: innings=0
        if innings>0 and all(v is not None for v in (hr,hbp,k,bb)):
            m["fip"]=(13*hr+3*(bb+hbp)-2*k)/innings
        pitchers=t.get("pitchers",[])
        if pitchers:
            values=[number(t.get("players",{}).get("ID"+str(pid),{}).get("stats",{}).get("pitching",{}).get("numberOfPitches")) for pid in pitchers[1:]]
            if values and all(v is not None for v in values):m["reliefPitches"]=sum(values)
        out[team]=m
    return out

def read_metrics_cache(cache, row, sport, feed):
    if not cache or not str(row.get("id", "")).isdigit():
        return None
    file = cache / f'{sport}-{row["id"]}-{feed}.json'
    try:
        metrics = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if (isinstance(metrics, dict) and set(metrics) <= {row["home"], row["away"]} and any(metrics.values()) and
        all(isinstance(values,dict) and all(type(v) in (int,float) and math.isfinite(v) for v in values.values())
            for values in metrics.values())):
        return metrics
    return None

def write_metrics_cache(cache, row, sport, feed, metrics):
    if not cache or not str(row.get("id", "")).isdigit() or not any(metrics.values()):
        return
    file = cache / f'{sport}-{row["id"]}-{feed}.json'
    pending = None
    try:
        cache.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=cache, delete=False) as f:
            pending = Path(f.name)
            json.dump(metrics, f)
        pending.replace(file)
    except OSError:
        pass
    finally:
        if pending:
            try:
                pending.unlink(missing_ok=True)
            except OSError:
                pass

def apply_metrics(row, metrics):
    advanced = {team: values.copy() for team, values in row.get("advanced", {}).items()}
    for team, values in metrics.items():
        if values:
            advanced.setdefault(team, {}).update(values)
    return dict(row, advanced=advanced) if advanced else row

def nfl_epa(rows, cache=None):
    """Join nflverse play-by-play by team abbreviation and game date.
    Use only eligible completed historical games; missing source is a fallback.
    """
    wanted={}
    aliases={"WSH":"WAS","JAX":"JAX","LAR":"LA","LV":"LV","OAK":"LV","SD":"LAC"}
    already_known = {}
    for r in rows:
        cached = read_metrics_cache(cache, r, "nfl", "epa")
        if cached:
            already_known[r["id"]] = cached
            continue
        if r.get("home_abbr") and r.get("away_abbr"):
            h=aliases.get(r["home_abbr"],r["home_abbr"])
            a=aliases.get(r["away_abbr"],r["away_abbr"])
            for d in (r["date"].date(),r["date"].date()-timedelta(days=1)):
                wanted[(d.isoformat(),h,a)]=r
    sums=defaultdict(lambda:[0.,0,0.,0])
    years={r["date"].year-(r["date"].month<3) for r in wanted.values()}
    for year in years:
        try:
            url=f"https://github.com/nflverse/nflverse-data/releases/download/pbp/play_by_play_{year}.csv.gz"
            with urlopen(Request(url,headers={"User-Agent":"FrozenRootResearch/3.0"}),timeout=30) as resp:
                raw=resp.read(45000001)
            if len(raw)>45000000:continue
            with gzip.GzipFile(fileobj=io.BytesIO(raw)) as gz:
                for p in csv.DictReader(io.TextIOWrapper(gz,encoding="utf-8")):
                    r=wanted.get((p.get("game_date"),p.get("home_team"),p.get("away_team")))
                    e=number(p.get("epa"))
                    if not r or e is None or p.get("play_type") not in ("run","pass") or p.get("no_play")=="1":continue
                    team=p.get("posteam")
                    h=aliases.get(r["home_abbr"],r["home_abbr"]);a=aliases.get(r["away_abbr"],r["away_abbr"])
                    if team not in (h,a):continue
                    t=r["home"] if team==h else r["away"]
                    s=sums[(r["id"],t)]
                    s[0]+=e;s[1]+=1
                    if p.get("play_type")=="pass":s[2]+=e;s[3]+=1
        except Exception:
            continue
    result = []
    for r in rows:
        if r.get("id") in already_known:
            result.append(apply_metrics(r, already_known[r["id"]]))
            continue
        if "id" not in r:
            result.append(r)
            continue
        h,a=r["home"],r["away"]
        metrics = {}
        for team,opp in ((h,a),(a,h)):
            s=sums[(r["id"],team)];d=sums[(r["id"],opp)]
            if not s[1] or not d[1]:continue
            m=metrics.setdefault(team,{})
            m.update(offEPA=s[0]/s[1],defEPA=d[0]/d[1])
            if s[3]:m["passEPA"]=s[2]/s[3]
        if metrics:
            write_metrics_cache(cache, r, "nfl", "epa", metrics)
        result.append(apply_metrics(r, metrics))
    return result

def enrich(rows,sport,cache_dir=None,*,all_games=False):
    cache_dir = cache_dir or os.getenv("FROZENROOT_BOXSCORE_CACHE")
    cache = Path(cache_dir) if cache_dir else None
    rows=sorted(rows,key=lambda r:r["date"])
    selected=rows if all_games else rows[-LIMITS[sport]:]
    def one(r):
        if not r.get("id"):return r
        cache_feed = "box-v2" if sport == "nfl" else "box"
        cached = read_metrics_cache(cache, r, sport, cache_feed)
        if cached:
            return apply_metrics(r, cached)
        if sport=="mlb":
            data=fetch("https://statsapi.mlb.com/api/v1/game/"+str(r["id"])+"/boxscore")
            m=mlb_metrics(data)
        else:
            data=fetch("https://site.api.espn.com/apis/site/v2/sports/"+ESPN[sport]+"/summary?"+urlencode({"event":r["id"]}))
            teams=[(t.get("team",{}).get("displayName"),stats_map(t)) for t in data.get("boxscore",{}).get("teams",[])]
            if set(n for n,s in teams)!={r["home"],r["away"]}:return r
            m=espn_metrics(sport,teams,{r["home"]:r["home_score"],r["away"]:r["away_score"]})
        write_metrics_cache(cache, r, sport, cache_feed, m)
        return apply_metrics(r, m)
    with ThreadPoolExecutor(max_workers=8) as pool:
        enriched=list(pool.map(one,selected))
    if sport=="nfl" and enriched:
        enriched = nfl_epa(enriched, cache)
    return rows[:-len(selected)]+enriched if selected else rows

def advanced_features(rows,home,away,at,sport):
    x,eh,ea,n=v2.features(rows,home,away,at,sport)
    # Opponent-adjusted form: compare actual margin to opponent's pregame Elo.
    ratings=defaultdict(lambda:1500.)
    residual=defaultdict(lambda:[0.,0.])
    workload=defaultdict(float)
    buckets=defaultdict(lambda:defaultdict(list))
    _,edge,scale,decay,normal=v2.CONFIG[sport]
    for r in rows:
        h,a=r["home"],r["away"]
        margin=r["home_score"]-r["away_score"]
        expected=(ratings[h]-ratings[a])/400*scale+edge
        w=math.exp(-max(0,(at-r["date"]).total_seconds()/86400)/decay)
        for t,val in ((h,margin-expected),(a,expected-margin)):
            residual[t][0]+=w*val;residual[t][1]+=w
            age=(at-r["date"]).total_seconds()/86400
            if 0<=age<=normal*3:workload[t]+=math.exp(-age/max(1,normal))
            for k,v in r.get("advanced",{}).get(t,{}).items():
                if k in METRICS[sport]:buckets[k][t].append((v,w))
        p=v2.sigmoid((ratings[h]-ratings[a]+45)*math.log(10)/400)
        change=20*((1 if margin>0 else .5 if margin==0 else 0)-p)
        ratings[h]+=change;ratings[a]-=change
    def adj(t):return residual[t][0]/(residual[t][1]+4)/scale
    x.extend([adj(home)-adj(away),workload[away]-workload[home]])
    coverage=[]
    for k,direction in METRICS[sport].items():
        if direction==0:continue
        by=buckets[k]; h=by[home]; a=by[away]
        all_values=[v for vals in by.values() for v,w in vals]
        if len(h)<3 or len(a)<3 or len(all_values)<10:
            x.append(0.);continue
        mean=sum(all_values)/len(all_values)
        sd=math.sqrt(sum((v-mean)**2 for v in all_values)/len(all_values))
        def avg(vals):return sum(v*w for v,w in vals)/max(.0001,sum(w for v,w in vals))
        x.append(max(-3.,min(3.,direction*(avg(h)-avg(a))/sd)) if sd>1e-8 else 0.)
        coverage.append(k)
    return x,eh,ea,n,coverage

def train(rows,sport):
    rows=sorted(rows,key=lambda r:r["date"])
    cutoff=rows[int(len(rows)*.7)]["date"] if rows else None
    examples=[]
    for i,r in enumerate(rows):
        if r["home_score"]==r["away_score"]:continue
        prior=v2.known_history(rows[:i],r["date"])
        x,_,_,n,c=advanced_features(prior,r["home"],r["away"],r["date"],sport)
        if n>=3:examples.append((x,int(r["home_score"]>r["away_score"]),r["date"],n))
    boxscore_games=sum(any(r.get("advanced", {}).values()) for r in rows)
    return fit_examples(examples, cutoff, boxscore_games)

def fit_examples(examples, cutoff, boxscore_games=0):
    default,base_report=v2.fit_examples([(x[:3],y,n) for x,y,_,n in examples])
    tr=[(x,y,n) for x,y,t,n in examples if t<cutoff] if cutoff else []
    val=[(x,y,n) for x,y,t,n in examples if t>=cutoff] if cutoff else []
    base,_=v2.fit_examples([(x[:3],y,n) for x,y,n in tr])
    report={"sampleGames":len(examples),"trainingGames":len(tr),"validationGames":len(val),
            "promoted":False,"v2":base_report,"boxscoreGames":boxscore_games}
    if len(tr)<60 or len(val)<25:
        report["fallbackReason"]="insufficient-history"
        return default,None,report
    w=list(base)+[0.]*(len(tr[0][0])-len(base))
    for _ in range(120):
        grad=[0.]*len(w)
        for x,y,_ in tr:
            err=v2.predict(x,w)-y
            for j in range(len(w)):grad[j]+=err*x[j]
        w=[a-.12*(b/len(tr)+.025*a) for a,b in zip(w,grad)]
    def metric(weights):
        p=[(v2.probability(x,weights,n),y) for x,y,n in val]
        return {"accuracy":sum((z>=.5)==bool(y) for z,y in p)/len(p),
                "logLoss":sum(v2.loss(z,y) for z,y in p)/len(p),
                "brier":sum((z-y)**2 for z,y in p)/len(p)}
    b,c=metric(base),metric(w)
    promoted=c["accuracy"]>=b["accuracy"] and c["logLoss"]<b["logLoss"]
    report.update(baseline=b,candidate=c,promoted=promoted,
                  fallbackReason=None if promoted else "chronological-validation")
    return default,tuple(w) if promoted else None,report

def estimate(rows,home,away,at,sport,trained):
    base,candidate,report=trained
    x,eh,ea,n,coverage=advanced_features(sorted(rows,key=lambda r:r["date"]),home,away,at,sport)
    p=v2.probability(x,candidate or base,n)
    return p,eh,ea,n,dict(report,availableFeatures=coverage,activeModel="advanced-v3" if candidate else "ensemble-v2")

def pregame_context(sport,game_id,home,away):
    """Source-reported context only, not fitted model features.
    No historical as-of injury/lineup archive is available to validate adjustments.
    """
    if sport=="mlb":
        data=fetch("https://statsapi.mlb.com/api/v1.1/game/"+str(game_id)+"/feed/live")
        gd=data.get("gameData",{})
        state=gd.get("status",{}).get("abstractGameState")
        if state not in ("Preview",):return {"source":"MLB Stats API","status":"unavailable"}
        pitchers={side:gd.get("probablePitchers",{}).get(side,{}).get("fullName")
                  for side in ("home","away")}
        weather=gd.get("weather",{})
        return {"source":"MLB Stats API","probablePitchers":{k:v for k,v in pitchers.items() if v},
                "weather":{k:weather[k] for k in ("temp","condition","wind") if weather.get(k) is not None}}
    data=fetch("https://site.api.espn.com/apis/site/v2/sports/"+ESPN[sport]+"/summary?"+urlencode({"event":game_id}))
    header=data.get("header",{})
    comps=header.get("competitions",[])
    if not comps or comps[0].get("status",{}).get("type",{}).get("state")!="pre":
        return {"source":"ESPN game summary","status":"unavailable"}
    injuries=[]
    covered = set()
    for group in data.get("injuries",[]):
        team=group.get("team",{}).get("displayName")
        if team not in (home,away):continue
        if not isinstance(group.get("injuries"), list):
            continue
        covered.add(team)
        for entry in group.get("injuries",[]):
            name=entry.get("athlete",{}).get("displayName")
            status=entry.get("status")
            if name and isinstance(status,str):injuries.append({"team":team,"player":name,"status":status})
    counts = {side: {status: sum(injury["team"] == team and injury["status"].lower() == status for injury in injuries)
                     for status in ("out", "doubtful", "questionable")} for side, team in (("home", home), ("away", away))}
    return {"source":"ESPN game summary","reportedInjuries":injuries,
            **({"availabilityReports": counts} if covered == {home, away} else {}),
            "note":"Source-reported injuries only; empty does not mean healthy. Not a verified starting lineup."}
