"""Regression tests for compact public snapshots."""

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from build_site_snapshot import build, record


class SiteSnapshotTest(unittest.TestCase):
    def test_slate_includes_game_ids_and_record_still_covers_full_season(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            games = [
                {'gamePk': 801, 'away': 'A', 'home': 'B'},
                {'gamePk': 802, 'away': 'A', 'home': 'B'},
            ]
            files = {
                'schedule.json': {'date': '2026-06-14', 'games': games},
                'site.json': {'picks': [
                    {'gamePk': 802, 'date': '2026-06-14', 'team': 'A', 'opponent': 'B', 'status': 'pending'},
                ]},
                'auto-mlb-picks.json': {'picks': [
                    {'gameId': '801', 'date': '2026-06-14', 'status': 'pending'},
                    {'gameId': '900', 'date': '2026-05-10', 'status': 'win'},
                ]},
                'publication-status-mlb.json': {'predictions': {'status': 'failure'}},
            }
            for name, body in files.items():
                (root / name).write_text(json.dumps(body), encoding='utf-8')

            snapshot = build(root, 'mlb', datetime(2026, 6, 14, 21, tzinfo=timezone.utc))

            self.assertEqual([p['gamePk'] for p in snapshot['files']['site.json']['picks']], [802])
            self.assertEqual([p['gameId'] for p in snapshot['files']['auto-mlb-picks.json']['picks']], ['801'])
            self.assertEqual(snapshot['records']['automatic']['wins'], 1)
            self.assertEqual(snapshot['records']['automatic']['accuracy'], 1.0)
            self.assertEqual(snapshot['files']['publication-status-mlb.json'], files['publication-status-mlb.json'])

    def test_season_id_and_original_official_baseline(self):
        ledger = {
            'baseline': {'asOf': '2026-10-15', 'wins': 3, 'losses': 5},
            'picks': [
                {'date': '2026-10-14', 'status': 'win'},
                {'date': '2026-10-20', 'status': 'win', 'postStartLock': True},
                {'date': '2026-10-21', 'status': 'loss', 'recordEligible': False},
                {'date': '2026-10-28', 'seasonId': 2026, 'status': 'win'},
                {'date': '2026-11-15', 'seasonId': 2026, 'status': 'win'},
            ],
        }
        totals = record('mlb', ledger, 2026, official=True)
        self.assertEqual((totals['wins'], totals['losses'], totals['accuracy']), (5, 5, 0.5))
        self.assertIsNone(record('mlb', ledger, 2027, official=True)['accuracy'])


if __name__ == '__main__':
    unittest.main()
