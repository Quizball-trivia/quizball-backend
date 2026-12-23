"""A legend's calendar years must not make him a teammate of whoever arrived after he left."""
import ast
from collections import defaultdict
from pathlib import Path
from types import SimpleNamespace
import unittest

path = Path(__file__).resolve().parents[2] / 'scripts/football-grid-content-generator/football-grid-build-launch-manifest.py'
tree = ast.parse(path.read_text())
pure = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in ('spell_seasons', 'teammate_evidence')]
namespace: dict = {'Player': object, 'defaultdict': defaultdict, 'EVIDENCE_SEPARATOR': ' | '}
exec(compile(ast.Module(body=pure, type_ignores=[]), str(path), 'exec'), namespace)
seasons = lambda start, end: set(namespace['spell_seasons'](start, end))


class SpellSeasonTests(unittest.TestCase):
    def test_leaving_and_arriving_in_one_year_is_no_shared_season(self):
        self.assertFalse(seasons(2010, 2015) & seasons(2015, 2018))

    def test_real_overlap_is_kept(self):
        self.assertEqual(seasons(2010, 2015) & seasons(2013, 2018), {2013, 2014})

    def test_a_spell_inside_one_year_proves_nothing(self):
        self.assertEqual(seasons(2015, 2015), set())

    def test_evidence_names_where_each_ones_seasons_come_from(self):
        old, new = SimpleNamespace(uuid='old', dataset_id=10), SimpleNamespace(uuid='new', dataset_id=11)
        source = lambda slots: namespace['teammate_evidence']([(7, 2003, None, None), (7, 2004, None, None)], slots, new, old)
        self.assertEqual(source({}), 'appearances.csv:players=11;club_ids=7;seasons=2003,2004 | appearances.csv:players=10;club_ids=7;seasons=2003,2004')
        self.assertEqual(source({('old', 7, 2003): 'Q1'}), 'wikidata:Q1#P54;club_ids=7;seasons=2003'
                         ' | appearances.csv:players=11;club_ids=7;seasons=2003,2004 | appearances.csv:players=10;club_ids=7;seasons=2004')


if __name__ == '__main__':
    unittest.main()
