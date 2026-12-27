import unittest

import versimo
from test_client import make_record


class RecordTests(unittest.TestCase):
    def test_transitions_do_not_change_the_input(self):
        rec = make_record()
        versimo.promote(rec)
        self.assertNotIn("history", rec)

    def test_now_accepts_datetime_and_milliseconds(self):
        from datetime import datetime, timezone

        a = versimo.promote(make_record(), now=datetime(2026, 4, 1, 10, 0, tzinfo=timezone.utc))
        b = versimo.promote(make_record(), now=1775037600000)
        self.assertEqual(a["updatedAt"], "2026-04-01T10:00:00.000Z")
        self.assertEqual(a, b)

    def test_bad_now_is_invalid_input(self):
        with self.assertRaises(versimo.VersimoError) as ctx:
            versimo.promote(make_record(), now="yesterday")
        self.assertEqual(ctx.exception.code, "INVALID_INPUT")

    def test_lone_surrogates_hash_as_replacement_char(self):
        self.assertEqual(versimo.bucket_for("billing", "\ud800"), versimo.bucket_for("billing", "\ufffd"))
        self.assertEqual(versimo.bucket_for("billing", "\udc00"), versimo.bucket_for("billing", "\ufffd"))
        self.assertEqual(versimo.bucket_for("\ud800", "user-1"), versimo.bucket_for("\ufffd", "user-1"))
        self.assertEqual(versimo.bucket_for("billing", "\ud800😀"), versimo.bucket_for("billing", "\ufffd😀"))
        self.assertEqual(versimo.bucket_for("billing", "\ud83d\ude00"), versimo.bucket_for("billing", "😀"))
        self.assertEqual(versimo.bucket_for("billing", "\ude00\ud83d"), versimo.bucket_for("billing", "\ufffd\ufffd"))
        rec = make_record(rollout=50)
        self.assertEqual(versimo.resolve(rec, "\ud800"), versimo.resolve(rec, "\ufffd"))


if __name__ == "__main__":
    unittest.main()
