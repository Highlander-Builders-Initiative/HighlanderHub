"""Source-backed regressions from the October 3 pipeline audit."""
import copy
import io
import json
import sys
import tempfile
import unittest
from datetime import date, datetime, timezone
from pathlib import Path
from unittest.mock import call, MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import content_assessment as semantic
import assessed_events as publication
import extract_posts as extraction
import reconcile_events as reconcile
from event_dates import evidence_dates
from classify import detect_free_food

CASES = json.loads((Path(__file__).parent / 'fixtures/oct3-sources.json').read_text())
REVIEWS = json.loads((Path(__file__).parent / 'fixtures/oct3-reviews.json').read_text())


class FoodEvidenceTests(unittest.TestCase):
    def test_admission_charge_applies_to_included_drinks_on_the_next_line(self):
        self.assertFalse(detect_free_food('Price will be $10 at the door which is subject to increase!\nDrinks are included and members get in free'))
        self.assertFalse(detect_free_food('Admission: $5\nPizza included'))
        self.assertTrue(detect_free_food('Bake sale $3\nPIZZA INCLUDED'))
        self.assertTrue(detect_free_food('Free admission\nPizza included'))
        self.assertTrue(detect_free_food('GBM tonight 7pm\nPizza included!\nRaffle tickets $1 each'))
        self.assertTrue(detect_free_food('First GBM 7pm\nDinner included\nMembership fee: $20 for the year'))
        self.assertFalse(detect_free_food('Banquet\nRegistration fee: $20\nDinner included'))

    def test_labeled_meal_offers_preserve_negation_and_price_checks(self):
        for food in ('Panera Breakfast', 'Boba Drinks', 'El Pollo Loco', 'Michis de la Baja',
                     'Panera Lunch', 'Drinks & Desserts', 'Brunch'):
            with self.subTest(food=food):
                self.assertTrue(detect_free_food('FREE: ' + food))
                self.assertFalse(detect_free_food('No free: ' + food))
        for text in ('FREE: Planners', 'FREE: Admission', 'Free: boba with a purchase', 'Free: brunch costs $5'):
            self.assertFalse(detect_free_food(text))


class DateEvidenceTests(unittest.TestCase):
    def test_application_cutoff_without_clock_is_a_date(self):
        case = CASES['asme']
        result = semantic.validate(semantic._attach_source_quotes(
            copy.deepcopy(case['result']), case['source']), case['source'])
        self.assertEqual('2026-10-09T00:00:00-07:00', result['occurrences'][0]['starts_at'])
        self.assertEqual('2026-10-10T00:00:00-07:00', result['occurrences'][0]['ends_at'])
        for text in ('Apps due 1/2 price', 'Room 10/9', 'Applications due 1/2 of a page',
                     'Applications due 1/2\nof a page', 'Use 1/2\nof milk at 3pm'):
            self.assertEqual(set(), evidence_dates(text), text)

    def test_interleaved_title_does_not_erase_weekday_date(self):
        source = CASES['rbrains']['source']
        self.assertTrue(semantic._day_supported(date(2026, 11, 17), source['texts']['slide_2_ocr'], source))
        self.assertEqual(set(), evidence_dates('Use 1/2 cup milk at 7pm'))

    def test_korean_month_and_day_preserve_year_grounding(self):
        case = CASES['hanwave']
        semantic.validate(semantic._attach_source_quotes(copy.deepcopy(case['result']), case['source']), case['source'])
        for text in ('2026년 10월 9일', '일시: 2026년 10월 9일(금)'):
            self.assertTrue(semantic._day_supported(date(2026, 10, 9), text, {}))
            self.assertFalse(semantic._day_supported(date(2027, 10, 9), text, {}))
        self.assertEqual(set(), evidence_dates('10월 99일'))
        self.assertFalse(semantic._day_supported(date(2026, 10, 8), '10월 9일', case['source']))


class LocationEvidenceTests(unittest.TestCase):
    def test_location_lookup_is_not_the_venue(self):
        case = CASES['location_pointer']
        with self.assertRaisesRegex(ValueError, 'where to find the venue'):
            semantic.validate(semantic._attach_source_quotes(copy.deepcopy(case['result']), case['source']), case['source'])
        for name, text in (('Canvas', 'Location: Check Canvas'), ('email', 'Location info shared via email')):
            with self.assertRaises(ValueError):
                semantic._check_location(name, text)
        semantic._check_location('Canvas', 'Join the online workshop on Canvas')
        result = copy.deepcopy(case['result'])
        result['occurrences'][0].update(location='', location_evidence=[])
        semantic.validate(semantic._attach_source_quotes(result, case['source']), case['source'])


class DuplicateTests(unittest.TestCase):
    def test_numbered_tryout_reminder_and_revised_speaker_merge(self):
        for name in ('volleyball', 'pse', 'pse_earlier'):
            a, b = CASES[name]
            with self.subTest(name=name):
                self.assertTrue(reconcile.same_event(a, b))
                self.assertTrue(reconcile.same_event(b, a))
                self.assertEqual(1, len(reconcile.plan([a, b], now=datetime(2026, 10, 3, tzinfo=timezone.utc))[1]))
                for changed in (b | {'host_handle': 'other'}, b | {'starts_at': '2026-10-07T04:00:00Z'},
                                b | {'title': 'Tryouts Day 2' if name == 'volleyball' else 'Guest Speaker #2'}):
                    self.assertFalse(reconcile.same_event(a, changed))
                reviews = reconcile.Reviews(distinct=frozenset({frozenset({a['id'], b['id']})}))
                self.assertEqual(([], set(), {}), reconcile.plan([a, b], reviews=reviews))

    def test_unannounced_venue_disagreement_still_requires_review(self):
        a, b = CASES['pse']
        self.assertFalse(reconcile.same_event(a, b | {'description': 'Come to our guest speaker and networking event.'}))


class FlyerStorageTests(unittest.TestCase):
    def test_oversize_image_fits_bucket_and_remains_decodable(self):
        from PIL import Image
        source = io.BytesIO()
        Image.new('RGB', (3000, 2000), 'navy').save(source, 'JPEG')
        # Extra JPEG metadata/trailing data must not reach the 5 MiB bucket.
        original = source.getvalue() + b'\0' * extraction.MAX_FLYER_BYTES
        bucket = MagicMock()
        bucket.get_public_url.return_value = 'https://storage.example/flyer.jpg'
        with patch('db.client') as client:
            client.return_value.storage.from_.return_value = bucket
            self.assertEqual('https://storage.example/flyer.jpg', extraction._upload_flyer(
                {'handle': 'club', 'media_id': '123'}, 'slide', original))
        uploaded = bucket.upload.call_args.args[1]
        self.assertLessEqual(len(uploaded), extraction.MAX_FLYER_BYTES)
        with Image.open(io.BytesIO(uploaded)) as decoded:
            self.assertEqual('JPEG', decoded.format)
            self.assertEqual((1280, 853), decoded.size)

    def test_every_flyer_is_bounded_progressive_jpeg_without_exif(self):
        from PIL import Image
        # A portrait PNG under the bucket limit, stored sideways with an EXIF
        # rotation, as phones save them.
        exif = Image.Exif()
        exif[0x0112] = 6  # Orientation: rotate 90 degrees clockwise to display.
        exif[0x010F] = 'Phone'
        noisy = Image.effect_noise((500, 375), 64).convert('RGB').resize((2000, 1500))
        for fmt in ('PNG', 'JPEG'):
            with self.subTest(fmt=fmt):
                source = io.BytesIO()
                noisy.save(source, fmt, exif=exif, **({'quality': 98} if fmt == 'JPEG' else {}))
                original = source.getvalue()
                self.assertLess(len(original), extraction.MAX_FLYER_BYTES)
                stored = extraction._normalize_flyer_image(original)
                self.assertLess(len(stored), len(original))
                with Image.open(io.BytesIO(stored)) as decoded:
                    self.assertEqual('JPEG', decoded.format)
                    self.assertTrue(decoded.info.get('progressive'))
                    self.assertEqual((1200, 1600), decoded.size)
                    self.assertEqual(0, len(decoded.getexif()))

    def test_small_jpeg_is_kept_when_reencoding_would_grow_it(self):
        from PIL import Image
        source = io.BytesIO()
        Image.effect_noise((400, 500), 32).convert('RGB').save(source, 'JPEG', quality=50)
        original = source.getvalue()
        self.assertEqual(original, extraction._normalize_flyer_image(original))

    def test_oversize_profile_is_dropped_instead_of_shrinking_forever(self):
        from PIL import Image
        source = io.BytesIO()
        Image.new('RGB', (64, 64), 'navy').save(source, 'PNG', icc_profile=b'\1' * 8192)
        with patch.object(extraction, 'MAX_FLYER_BYTES', 4096):
            stored = extraction._normalize_flyer_image(source.getvalue())
            self.assertLessEqual(len(stored), 4096)
        with Image.open(io.BytesIO(stored)) as decoded:
            self.assertEqual((64, 64), decoded.size)
            self.assertIsNone(decoded.info.get('icc_profile'))

    def test_flyer_that_cannot_fit_fails_instead_of_looping(self):
        from PIL import Image
        source = io.BytesIO()
        Image.new('RGB', (64, 64), 'navy').save(source, 'PNG')
        with patch.object(extraction, 'MAX_FLYER_BYTES', 16):
            with self.assertRaises(ValueError):
                extraction._normalize_flyer_image(source.getvalue())

    def test_transparency_is_composited_on_white(self):
        from PIL import Image
        source = io.BytesIO()
        Image.new('RGBA', (32, 32), (255, 0, 0, 0)).save(source, 'PNG')
        with Image.open(io.BytesIO(extraction._normalize_flyer_image(source.getvalue()))) as decoded:
            self.assertEqual('RGB', decoded.mode)
            self.assertTrue(all(channel > 250 for channel in decoded.getpixel((16, 16))))

    def test_profile_is_kept_only_for_rgb_sources(self):
        from PIL import Image
        profile = b'\1' * 512
        for mode, kept in (('RGB', True), ('RGBA', True), ('CMYK', False), ('L', False)):
            with self.subTest(mode=mode):
                source = io.BytesIO()
                image = Image.new(mode, (32, 32))
                image.save(source, 'TIFF' if mode == 'CMYK' else 'PNG', icc_profile=profile)
                stored = extraction._normalize_flyer_image(source.getvalue())
                with Image.open(io.BytesIO(stored)) as decoded:
                    self.assertEqual('RGB', decoded.mode)
                    self.assertEqual(profile if kept else None, decoded.info.get('icc_profile'))

    def test_unreadable_bytes_fit_or_fail(self):
        self.assertEqual(b'unchanged', extraction._normalize_flyer_image(b'unchanged'))
        with self.assertRaises(OSError):
            extraction._normalize_flyer_image(b'\0' * (extraction.MAX_FLYER_BYTES + 1))

    def test_small_images_are_preserved_and_upload_failures_remain_retryable(self):
        record = {'handle': 'club', 'media_id': '123'}
        with patch('db.client') as client:
            bucket = client.return_value.storage.from_.return_value
            extraction._upload_flyer(record, 'slide', b'unchanged')
            self.assertEqual(b'unchanged', bucket.upload.call_args.args[1])
            bucket.upload.side_effect = RuntimeError('temporary storage outage')
            self.assertIsNone(extraction._upload_flyer(record, 'slide', b'unchanged'))


class EventFlyerTests(unittest.TestCase):
    PATH = 'instagram/club/posts/123/slide2.jpg'
    URL = f'https://example.supabase.co/storage/v1/object/public/event-flyers/{PATH}'

    def setUp(self):
        patcher = patch('db.SUPABASE_URL', 'https://example.supabase.co/')
        patcher.start()
        self.addCleanup(patcher.stop)

    def _inputs(self):
        record = {'handle': 'club', 'media_id': '123',
                  'media': [{'media_key': 'slide1', 'image_url': 'https://cdn.example/1.jpg'},
                            {'media_key': 'slide2', 'image_url': 'https://cdn.example/2.jpg'}]}
        # Extraction no longer stores slides, so the cache names no stored file.
        cached = {'images': [{'media_key': 'slide1', 'index': 0}, {'media_key': 'slide2', 'index': 1}]}
        row = {'id': 'ig_club_p123', 'image_url': extraction.flyer_url(record, 'slide2')}
        return [{'rows': [row]}], [(record, cached)], row

    def _rpc(self, client, names):
        client.return_value.rpc.return_value.execute.return_value.data = [{'name': n} for n in names]

    def test_rows_name_the_chosen_slide_before_it_is_stored(self):
        self.assertEqual(self.URL, self._inputs()[2]['image_url'])
        # A link cached under another project is rebuilt for this one.
        record, cached = self._inputs()[1][0]
        cached['images'][1]['image_url'] = ('https://old.supabase.co/storage/v1/object/public/'
                                           f'event-flyers/{self.PATH}')
        cached['images'][1]['ocr_text'] = 'Workshop Nov 20'
        source = publication.post_source(record, cached)
        from test_post_events import post_decision
        payload = {'status': 'complete', 'source': source,
                   'result': post_decision(source, field='slide_2_ocr')}
        rows, _ = publication.post_rows(record, cached, payload, {}, '2026-09-11T12:00:00Z')
        self.assertEqual(self.URL, rows[0]['image_url'])
        with patch('db.SUPABASE_URL', None):
            self.assertIsNone(extraction.flyer_url({'handle': 'club', 'media_id': '123'}, 'slide2'))

    def test_only_the_shown_slide_is_uploaded_at_publication(self):
        updates, processed, row = self._inputs()
        with patch('db.client') as client, \
             patch.object(extraction, '_download_image', return_value=b'jpeg') as download, \
             patch.object(extraction, '_upload_flyer', return_value=self.URL) as upload:
            self._rpc(client, [self.PATH])
            counts = publication.store_event_flyers(updates, processed)
        client.return_value.rpc.assert_called_once_with('missing_event_flyers', {'names': [self.PATH]})
        download.assert_called_once_with('https://cdn.example/2.jpg')
        self.assertEqual(('slide2', b'jpeg'), upload.call_args.args[1:])
        self.assertEqual({'flyers_stored': 0, 'flyers_uploaded': 1, 'flyers_dropped': 0}, counts)
        self.assertEqual(self.URL, row['image_url'])

    def test_a_flyer_that_cannot_be_stored_publishes_without_an_image(self):
        for failure in ({'side_effect': extraction.ImageExpired('gone')}, {'return_value': b'jpeg'}):
            with self.subTest(failure=failure):
                updates, processed, row = self._inputs()
                with patch('db.client') as client, \
                     patch.object(extraction, '_download_image', **failure), \
                     patch.object(extraction, '_upload_flyer', return_value=None):
                    self._rpc(client, [self.PATH])
                    counts = publication.store_event_flyers(updates, processed)
                self.assertEqual({'flyers_stored': 0, 'flyers_uploaded': 0, 'flyers_dropped': 1}, counts)
                self.assertIsNone(row['image_url'])

    def test_stored_flyers_are_not_downloaded_and_a_failed_check_stops_publication(self):
        updates, processed, row = self._inputs()
        with patch('db.client') as client, patch.object(extraction, '_download_image') as download:
            self._rpc(client, [])
            self.assertEqual({'flyers_stored': 1, 'flyers_uploaded': 0, 'flyers_dropped': 0},
                             publication.store_event_flyers(updates, processed))
            client.return_value.rpc.side_effect = RuntimeError('function does not exist')
            with self.assertRaises(RuntimeError):
                publication.store_event_flyers(updates, processed)
        download.assert_not_called()
        self.assertEqual(self.URL, row['image_url'])


class RegistryReadTests(unittest.TestCase):
    def _client(self, rows):
        client = MagicMock()
        query = client.table.return_value.select.return_value.eq.return_value
        for method in ('in_', 'overlaps'):
            getattr(query, method).return_value.execute.side_effect = lambda: MagicMock(data=rows.pop(0))
        return client, query

    def test_a_filtered_read_fetches_only_the_named_sources(self):
        one = {'source_key': 'instagram:post:1', 'event_ids': ['a']}
        two = {'source_key': 'instagram:post:2', 'known_event_ids': ['b']}
        client, query = self._client([[one], [one], [two]])
        with patch('db.client', return_value=client):
            registry = publication.load_registry(
                keys=['instagram:post:1'], event_ids=['a', 'b'], known_event_ids={'b', 'a'})
        self.assertEqual({'instagram:post:1': one, 'instagram:post:2': two}, registry)
        query.in_.assert_called_once_with('source_key', ['instagram:post:1'])
        self.assertEqual([call(('event_ids', ['a', 'b'])), call(('known_event_ids', ['a', 'b']))],
                         [call(c.args) for c in query.overlaps.call_args_list])
        query.order.assert_not_called()

    def test_long_filters_are_split_and_empty_ones_read_nothing(self):
        ids = [f'ig_club_p{n}' for n in range(publication.REGISTRY_FILTER_CHUNK * 2 + 1)]
        client, query = self._client([[], [], []])
        with patch('db.client', return_value=client):
            self.assertEqual({}, publication.load_registry(event_ids=ids))
            self.assertEqual({}, publication.load_registry(keys=[], event_ids=[], known_event_ids=[]))
        self.assertEqual([publication.REGISTRY_FILTER_CHUNK] * 2 + [1],
                         [len(c.args[1]) for c in query.overlaps.call_args_list])
        query.in_.assert_not_called()


class ReviewedSourceTests(unittest.TestCase):
    def test_reviewed_flyers_validate_and_replay_without_model_calls(self):
        expected = {'asme': 1, 'snowclub': 1, 'hanwave': 1, 'tennis': 3, 'asucr': 5,
                    'bestbuddies': 5, 'rbrains': 5, 'sdrc': 10, 'msp': 1, 'hub': 4,
                    'leadership': 7, 'apec': 8}
        mapped = {}
        with tempfile.TemporaryDirectory() as cache, patch.object(publication, 'CACHE_DIR', Path(cache)), \
             patch.object(semantic, 'assess', side_effect=AssertionError('Unexpected model call')):
            for name, case in REVIEWS.items():
                source = case['source']
                effective = source | {'texts': source['texts'] | (case['ocr_corrections'] or {})}
                payload = publication.record_review(source, semantic._attach_source_quotes(
                    copy.deepcopy(case['result']), effective), reviewer='Regression: saved flyer audit',
                    ocr_corrections=case['ocr_corrections'])
                self.assertEqual(semantic.fingerprint(source), payload['source_hash'])
                self.assertEqual(source, payload['source'])
                publication._cache_path(source['source_key']).unlink()
                reused = publication.cached_assessment(source, payload)
                self.assertFalse(reused.produced_live)
                mapped[name] = publication.post_rows(case['record'], case['cached'], reused.payload, {}, '2026-10-03T07:00:00Z')[0]
                self.assertEqual(expected[name], len(mapped[name]), name)
        self.assertFalse(mapped['snowclub'][0]['has_free_food'])
        self.assertEqual('', mapped['msp'][0]['location'])
        self.assertTrue(all(r['has_free_food'] for r in mapped['leadership']))
        self.assertFalse(any(r['has_free_food'] for r in mapped['rbrains']))
        self.assertEqual({'student_event', 'student_deadline'}, {r['content_kind'] for r in mapped['tennis']})
        by_date = {}
        for row in mapped['sdrc']:
            local = datetime.fromisoformat(row['starts_at']).astimezone(semantic.PACIFIC)
            by_date.setdefault(local.date(), set()).add(local.hour)
        self.assertEqual(5, len(by_date))
        self.assertTrue(all(hours == {10, 15} for hours in by_date.values()))
        self.assertEqual('2026-12-02T02:30:00+00:00', next(r['starts_at'] for r in mapped['rbrains'] if r['title'] == 'Coffee & Cram'))
        for title, day in (('Step Up, Stand Out', 20), ('From Campus to the Capital', 22)):
            row = next(r for r in mapped['leadership'] if r['title'].startswith(title))
            self.assertEqual(day, datetime.fromisoformat(row['starts_at']).astimezone(semantic.PACIFIC).day)


if __name__ == '__main__':
    unittest.main()
