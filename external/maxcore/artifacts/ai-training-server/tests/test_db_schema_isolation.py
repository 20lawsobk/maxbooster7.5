import unittest
from unittest.mock import Mock, patch

import server


class MaxcoreDsnTests(unittest.TestCase):
    def test_plain_dsn_gets_a_search_path(self):
        value = server._maxcore_dsn("postgresql://user:pass@db.example.com/app")
        self.assertIn("options=", value)
        self.assertIn("search_path", value)
        self.assertIn("maxcore", value)

    def test_existing_search_path_is_preserved_without_duplication(self):
        dsn = "postgresql://user:pass@db.example.com/app?options=-csearch_path%3Dmaxcore"
        value = server._maxcore_dsn(dsn)
        self.assertEqual(value.count("search_path"), 1)
        self.assertIn("maxcore", value)

    def test_a_foreign_search_path_is_replaced(self):
        dsn = "postgresql://user:pass@db.example.com/app?options=-csearch_path%3Dpublic"
        value = server._maxcore_dsn(dsn)
        self.assertIn("maxcore", value)
        self.assertNotIn("public", value)

    def test_pooler_host_is_made_direct_when_an_option_is_added(self):
        value = server._maxcore_dsn(
            "postgresql://user:pass@ep-test-pooler.neon.tech/app?sslmode=require"
        )
        self.assertNotIn("-pooler.", value)
        self.assertIn("sslmode=require", value)
        self.assertIn("search_path", value)

    def test_empty_or_non_postgres_dsn_is_returned_unchanged(self):
        self.assertEqual(server._maxcore_dsn(""), "")
        self.assertEqual(server._maxcore_dsn("sqlite:///tmp/test.db"), "sqlite:///tmp/test.db")


class InitDbTests(unittest.TestCase):
    def _run(self, id_type):
        conn = Mock()
        cur = Mock()
        conn.cursor.return_value = cur
        cur.fetchone.side_effect = [(id_type,), (1,)]
        with patch.object(server, "_acquire", return_value=conn), \
                patch.object(server, "_release") as release, \
                patch.dict("os.environ", {"AI_TRAINING_KEY_PROD": ""}):
            server.init_db()
        statements = [str(call.args[0]) for call in cur.execute.call_args_list]
        return conn, cur, statements, release

    def test_init_db_sets_the_schema_before_creating_tables(self):
        conn, _cur, statements, release = self._run("uuid")
        self.assertIn("CREATE SCHEMA IF NOT EXISTS maxcore", statements)
        self.assertIn("SET search_path TO maxcore", statements)
        self.assertTrue(any("api_key_id UUID" in row for row in statements))
        conn.commit.assert_called_once()
        release.assert_called_once_with(conn)

    def test_init_db_matches_a_legacy_varchar_key_table(self):
        _conn, _cur, statements, _release = self._run("character varying")
        request_logs = next(
            row for row in statements
            if "CREATE TABLE IF NOT EXISTS request_logs" in row
        )
        self.assertIn("api_key_id VARCHAR", request_logs)

    def test_init_db_rolls_back_on_failure(self):
        conn = Mock()
        cur = Mock()
        conn.cursor.return_value = cur
        cur.execute.side_effect = RuntimeError("schema rejected")
        with patch.object(server, "_acquire", return_value=conn), \
                patch.object(server, "_release") as release:
            with self.assertRaises(RuntimeError):
                server.init_db()
        conn.rollback.assert_called_once()
        release.assert_called_once_with(conn)


if __name__ == "__main__":
    unittest.main()
