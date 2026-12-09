"""Flyer fingerprints: one image survives re-encoding, two designs do not match."""
import io
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import db  # noqa: E402
import flyer_hash  # noqa: E402

STORAGE = 'https://example.supabase.co/storage/v1/object/public/event-flyers/'


def flyer(shapes, size=(1080, 1350), quality=95, fmt='JPEG'):
    image = Image.new('RGB', size, 'white')
    draw = ImageDraw.Draw(image)
    for box, colour in shapes:
        draw.rectangle([int(v * s) for v, s in zip(box, size * 2)], fill=colour)
    out = io.BytesIO()
    image.save(out, fmt, quality=quality)
    return out.getvalue()


POSTER = [((0.0, 0.0, 0.5, 0.4), 'navy'), ((0.6, 0.5, 1.0, 1.0), 'gold'), ((0.1, 0.7, 0.4, 0.9), 'crimson')]
OTHER = [((0.5, 0.0, 1.0, 0.3), 'green'), ((0.0, 0.4, 0.3, 1.0), 'purple')]


class HashTests(unittest.TestCase):
    def test_one_flyer_reencoded_and_resized_still_matches(self):
        original = flyer_hash.dhash(flyer(POSTER))
        self.assertRegex(original, '^[0-9a-f]{16}$')
        for copy in (flyer(POSTER, quality=40), flyer(POSTER, size=(540, 675), fmt='PNG')):
            self.assertTrue(flyer_hash.same_flyer(original, flyer_hash.dhash(copy)))

    def test_another_design_and_a_missing_hash_do_not_match(self):
        self.assertFalse(flyer_hash.same_flyer(flyer_hash.dhash(flyer(POSTER)), flyer_hash.dhash(flyer(OTHER))))
        self.assertFalse(flyer_hash.same_flyer(None, flyer_hash.dhash(flyer(POSTER))))
        self.assertEqual(flyer_hash.MATCH_BITS, flyer_hash.distance('0' * 16, f'{(1 << 12) - 1:016x}'))


class StoredHashTests(unittest.TestCase):
    def run_hashes(self, rows, stored, download):
        database = Mock()
        table = database.table.return_value
        table.select.return_value.in_.return_value.execute.return_value.data = stored
        with patch.object(db, 'client', return_value=database):
            return flyer_hash.flyer_hashes(rows, download=download), table

    def test_hashes_each_new_stored_flyer_once_and_keeps_it(self):
        known, new, video = STORAGE + 'a.jpg', STORAGE + 'b.jpg', STORAGE + 'c.jpg'
        rows = [{'image_url': known}, {'image_url': new}, {'image_url': new},
                {'image_url': video, 'image_is_video': True}, {'image_url': 'https://cdn.example/d.jpg'}]
        download = Mock(return_value=flyer(POSTER))
        found, table = self.run_hashes(rows, [{'path': 'a.jpg', 'dhash': 'f' * 16}], download)
        download.assert_called_once_with(new)
        self.assertEqual({known: 'f' * 16, new: flyer_hash.dhash(flyer(POSTER))}, found)
        table.upsert.assert_called_once_with([{'path': 'b.jpg', 'dhash': found[new]}], on_conflict='path')

    def test_an_unreadable_flyer_or_a_missing_table_costs_only_evidence(self):
        found, table = self.run_hashes([{'image_url': STORAGE + 'b.jpg'}], [], Mock(side_effect=OSError('404')))
        self.assertEqual({}, found)
        table.upsert.assert_not_called()
        with patch.object(db, 'client', side_effect=RuntimeError('relation does not exist')), \
             self.assertLogs('pipeline.flyer_hash', 'ERROR'):
            self.assertEqual({}, flyer_hash.flyer_hashes([{'image_url': STORAGE + 'b.jpg'}]))


class ExportTests(unittest.TestCase):
    def test_each_admin_decision_becomes_a_pair_as_the_admin_saw_it(self):
        import export_duplicate_labels as export
        left = {'id': 'ig_a_p1', 'title': 'Info Night', 'image_url': STORAGE + 'a.jpg', 'sort_at': 'x'}
        right = {'id': 'ig_b_p2', 'title': 'Info Night #1'}
        rows, pairs = export.labelled_pairs([
            {'event_id': 'ig_a_p1', 'other_event_id': 'ig_b_p2', 'status': 'different',
             'decided_at': '2026-12-01T00:00:00+00:00', 'event_snapshot': left, 'other_snapshot': right},
            {'event_id': 'ig_a_p1', 'other_event_id': 'ig_c_p3', 'status': 'duplicate',
             'decided_at': '2026-12-02T00:00:00+00:00', 'event_snapshot': left, 'other_snapshot': None}])
        self.assertEqual([{'a': 'ig_a_p1@2026-12-01T00:00:00+00:00', 'b': 'ig_b_p2@2026-12-01T00:00:00+00:00',
                           'label': 'different', 'source': 'admin'}], pairs)
        self.assertEqual({'id', 'title', 'image_url'}, set(rows[pairs[0]['a']]))
        # The shipped fixture has the shape the export writes.
        shipped = json.loads(export.ADMIN_FILE.read_text())
        self.assertLessEqual({'accounts', 'words', 'hosts', 'text', 'flyers'}, set(shipped['corpus']))
        self.assertLessEqual({key for row in shipped['rows'].values() for key in row}, set(export.KEPT))


if __name__ == '__main__':
    unittest.main()
