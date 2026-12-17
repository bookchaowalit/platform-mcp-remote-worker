"""Regression checks for preservation of local client config and secret boundaries."""

import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import tomllib
import unittest
from unittest.mock import patch

MODULE = Path(__file__).resolve().parents[1] / "manage.py"
spec = importlib.util.spec_from_file_location("remote_mcp_manage", MODULE)
manage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(manage)


class ConfigurationTests(unittest.TestCase):
    def test_preserves_unrelated_client_config_and_contains_no_token_values(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.toml"
            original = '# user settings\nmodel = "existing-model"\n[mcp_servers.local]\ncommand = "node"\n'
            path.write_text(original)
            with patch("sys.stdout", io.StringIO()):
                manage.configure("https://mcp.example.com/mcp", path)
            configured = path.read_text()
            self.assertTrue(configured.startswith(original.rstrip()))
            data = tomllib.loads(configured)
            self.assertEqual(data["model"], "existing-model")
            self.assertEqual(data["mcp_servers"]["local"]["command"], "node")
            remote = data["mcp_servers"]["solo-empire-remote"]
            self.assertEqual(
                remote["env"]["MCP_REMOTE_URL"], "https://mcp.example.com/mcp"
            )
            self.assertNotIn("SOLO_MCP_REMOTE_TOKEN", configured)
            with patch("sys.stdout", io.StringIO()):
                manage.configure("https://mcp.example.com/mcp", path)
            self.assertEqual(path.read_text(), configured)

    def test_rejects_endpoint_credentials_and_does_not_overwrite_other_remote_config(
        self,
    ):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.toml"
            original = '[mcp_servers.solo-empire-remote]\ncommand = "other"\n'
            path.write_text(original)
            for url in [
                "http://mcp.example.com/mcp",
                "https://user:pass@mcp.example.com/mcp",
                "https://mcp.example.com/mcp?token=private",
                "https://mcp.example.com/wrong",
            ]:
                with self.assertRaises(RuntimeError):
                    manage.configure(url, path)
            with self.assertRaisesRegex(
                RuntimeError, "existing_remote_config_requires_review"
            ):
                manage.configure("https://mcp.example.com/mcp", path)
            self.assertEqual(path.read_text(), original)

    def test_worker_receives_hash_not_raw_mcp_token(self):
        def secret(name, path, required=False):
            return (
                "unit-test-private-credential"
                if name == "SOLO_MCP_REMOTE_TOKEN"
                else None
            )

        with patch.object(manage, "resolve", side_effect=secret):
            payload = manage.worker_secrets()
        self.assertEqual(len(payload["MCP_TOKEN_SHA256"]), 64)
        self.assertNotIn("unit-test-private-credential", json.dumps(payload))
        self.assertEqual(set(payload), {"MCP_TOKEN_SHA256"})

    def test_owner_mcp_token_is_forwarded_only_when_infisical_has_it(self):
        requested = []

        def secret(name, path, required=False):
            requested.append((name, path))
            if name == "SOLO_MCP_REMOTE_TOKEN":
                return "unit-test-private-credential"
            if name == "EMPIRE_AUTOMATION_TOKEN_OWNER_MCP":
                return "unit-test-owner-mcp-jwt"
            return None

        with patch.object(manage, "resolve", side_effect=secret):
            payload = manage.worker_secrets()
        self.assertIn(
            ("EMPIRE_AUTOMATION_TOKEN_OWNER_MCP", "/empire-platform"), requested
        )
        self.assertEqual(payload["EMPIRE_OWNER_MCP_TOKEN"], "unit-test-owner-mcp-jwt")
        # The CRM bindings carry the same token (the CRM accepts it; the gateway can verify it).
        self.assertEqual(payload["AGENCY_CRM_TOKEN"], "unit-test-owner-mcp-jwt")
        self.assertEqual(payload["INCOME_CRM_TOKEN"], "unit-test-owner-mcp-jwt")
        self.assertEqual(
            set(payload),
            {
                "MCP_TOKEN_SHA256",
                "EMPIRE_OWNER_MCP_TOKEN",
                "AGENCY_CRM_TOKEN",
                "INCOME_CRM_TOKEN",
            },
        )
        self.assertNotIn(("CRM_API_TOKEN", "/crm"), requested)
        self.assertNotIn(("CRM_API_TOKEN", "/income"), requested)

    def test_identity_client_key_is_forwarded_from_mcp_hub_folder(self):
        def secret(name, path, required=False):
            if name == "SOLO_MCP_REMOTE_TOKEN":
                return "unit-test-private-credential"
            if (name, path) == ("IDENTITY_CLIENT_PRIVATE_KEY_PEM", "/mcp-hub"):
                return "unit-test-private-key-pem"
            return None

        with patch.object(manage, "resolve", side_effect=secret):
            payload = manage.worker_secrets()
        self.assertEqual(
            payload["IDENTITY_CLIENT_PRIVATE_KEY_PEM"], "unit-test-private-key-pem"
        )
        self.assertEqual(
            set(payload), {"MCP_TOKEN_SHA256", "IDENTITY_CLIENT_PRIVATE_KEY_PEM"}
        )

    def test_knowledge_reader_key_and_subject_are_forwarded(self):
        found = {
            ("SOLO_MCP_REMOTE_TOKEN", "/mcp"): "unit-test-private-credential",
            ("KNOWLEDGE_READER_PRIVATE_KEY_PEM", "/mcp-hub"): "unit-test-reader-pem",
            ("KNOWLEDGE_MCP_OWNER_SUBJECT", "/knowledge-mcp"): "unit-test-subject",
        }
        requested = []

        def secret(name, path, required=False):
            requested.append((name, path))
            return found.get((name, path))

        # Off (the committed default): the key is not even read, so it cannot be uploaded.
        with (
            patch.object(manage, "resolve", side_effect=secret),
            patch.object(manage, "knowledge_enabled", return_value=False),
        ):
            off = manage.worker_secrets()
        self.assertEqual(set(off), {"MCP_TOKEN_SHA256"})
        self.assertNotIn(("KNOWLEDGE_READER_PRIVATE_KEY_PEM", "/mcp-hub"), requested)
        with (
            patch.object(manage, "resolve", side_effect=secret),
            patch.object(manage, "knowledge_enabled", return_value=True),
        ):
            payload = manage.worker_secrets()
        self.assertEqual(
            payload["KNOWLEDGE_READER_PRIVATE_KEY_PEM"], "unit-test-reader-pem"
        )
        self.assertEqual(payload["KNOWLEDGE_OWNER_SUBJECT"], "unit-test-subject")
        # The MCP on the owner machine can sign writes: its key never goes to the Worker.
        self.assertNotIn(("KNOWLEDGE_MCP_PRIVATE_KEY_PEM", "/knowledge-mcp"), requested)

    def test_deploy_skips_owner_mcp_token_when_absent_and_never_prints_values(self):
        def secret(name, path, required=False):
            if name == "SOLO_MCP_REMOTE_TOKEN":
                return "unit-test-private-credential"
            if name in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"):
                return "unit-test-cloudflare-" + name.lower()
            return None

        runs = []

        def fake_command(args, **kwargs):
            runs.append((args, kwargs.get("input")))
            return manage.subprocess.CompletedProcess(args, 0, "", "")

        with tempfile.TemporaryDirectory() as directory:
            wrangler = Path(directory) / "node_modules/wrangler/bin/wrangler.js"
            wrangler.parent.mkdir(parents=True)
            wrangler.write_text("")
            out = io.StringIO()
            with (
                patch.object(manage, "HERE", Path(directory)),
                patch.object(manage, "resolve", side_effect=secret),
                patch.object(
                    manage, "public_origin", return_value="https://mcp.example.com"
                ),
                patch.object(manage, "fixed_command", side_effect=fake_command),
                patch("sys.stdout", out),
            ):
                manage.deploy()
        bulk = json.loads(runs[1][1])
        self.assertNotIn("EMPIRE_OWNER_MCP_TOKEN", bulk)
        self.assertEqual(set(bulk), {"MCP_TOKEN_SHA256"})
        printed = out.getvalue()
        self.assertNotIn("unit-test", printed)
        self.assertEqual(json.loads(printed)["secret_names"], ["MCP_TOKEN_SHA256"])
        # Knowledge tools, the inbox and the GPT bearer are off here: their bindings are deleted, after the upload.
        removed = [
            "KNOWLEDGE_READER_PRIVATE_KEY_PEM",
            "KNOWLEDGE_OWNER_SUBJECT",
            "KNOWLEDGE_INBOX_PRIVATE_KEY_PEM",
            "GPT_TOKEN_SHA256",
        ]
        self.assertEqual(
            [args[-3:] for args, _ in runs[2:]],
            [["secret", "delete", name] for name in removed],
        )
        self.assertEqual(json.loads(printed)["removed_secret_names"], removed)

    def test_knowledge_on_needs_both_credentials_and_keeps_the_bindings(self):
        found = {
            ("SOLO_MCP_REMOTE_TOKEN", "/mcp"): "unit-test-private-credential",
            ("KNOWLEDGE_READER_PRIVATE_KEY_PEM", "/mcp-hub"): "unit-test-reader-pem",
        }
        with (
            patch.object(
                manage, "resolve", side_effect=lambda n, p, r=False: found.get((n, p))
            ),
            patch.object(manage, "knowledge_enabled", return_value=True),
        ):
            with self.assertRaisesRegex(
                RuntimeError, "^knowledge_credentials_missing$"
            ):
                manage.worker_secrets()
        with tempfile.TemporaryDirectory() as directory:
            toml = Path(directory) / "wrangler.toml"
            with patch.object(manage, "HERE", Path(directory)):
                self.assertFalse(manage.knowledge_enabled())
                toml.write_text('[vars]\nKNOWLEDGE_API_ORIGIN = ""\n')
                self.assertFalse(manage.knowledge_enabled())
                toml.write_text(
                    '[vars]\nKNOWLEDGE_API_ORIGIN = "https://k.example.com"\n'
                )
                self.assertTrue(manage.knowledge_enabled())
        # The committed configuration ships with the tools off.
        self.assertFalse(manage.knowledge_enabled())

    def test_inbox_key_is_forwarded_only_with_knowledge_on_and_never_the_reader_key(
        self,
    ):
        found = {
            ("SOLO_MCP_REMOTE_TOKEN", "/mcp"): "unit-test-private-credential",
            ("KNOWLEDGE_READER_PRIVATE_KEY_PEM", "/mcp-hub"): "unit-test-reader-pem",
            ("KNOWLEDGE_MCP_OWNER_SUBJECT", "/knowledge-mcp"): "unit-test-subject",
            ("KNOWLEDGE_INBOX_PRIVATE_KEY_PEM", "/mcp-hub"): "unit-test-inbox-pem",
        }
        requested = []

        def secret(name, path, required=False):
            requested.append((name, path))
            return found.get((name, path))

        with (
            patch.object(manage, "resolve", side_effect=secret),
            patch.object(manage, "knowledge_enabled", return_value=False),
        ):
            off = manage.worker_secrets()
        self.assertNotIn("KNOWLEDGE_INBOX_PRIVATE_KEY_PEM", off)
        self.assertNotIn(("KNOWLEDGE_INBOX_PRIVATE_KEY_PEM", "/mcp-hub"), requested)
        with (
            patch.object(manage, "resolve", side_effect=secret),
            patch.object(manage, "knowledge_enabled", return_value=True),
        ):
            payload = manage.worker_secrets()
        self.assertEqual(
            payload["KNOWLEDGE_INBOX_PRIVATE_KEY_PEM"], "unit-test-inbox-pem"
        )
        # The inbox key is its own secret: the reader key is still the reader's only.
        self.assertEqual(
            payload["KNOWLEDGE_READER_PRIVATE_KEY_PEM"], "unit-test-reader-pem"
        )

    def test_inbox_key_missing_keeps_the_inbox_off_without_an_error(self):
        found = {
            ("SOLO_MCP_REMOTE_TOKEN", "/mcp"): "unit-test-private-credential",
            ("KNOWLEDGE_READER_PRIVATE_KEY_PEM", "/mcp-hub"): "unit-test-reader-pem",
            ("KNOWLEDGE_MCP_OWNER_SUBJECT", "/knowledge-mcp"): "unit-test-subject",
        }
        with (
            patch.object(
                manage, "resolve", side_effect=lambda n, p, r=False: found.get((n, p))
            ),
            patch.object(manage, "knowledge_enabled", return_value=True),
        ):
            payload = manage.worker_secrets()
        self.assertNotIn("KNOWLEDGE_INBOX_PRIVATE_KEY_PEM", payload)

    def test_gpt_action_token_is_forwarded_as_its_sha256_only(self):
        token = "unit-test-gpt-action-bearer"
        found = {
            ("SOLO_MCP_REMOTE_TOKEN", "/mcp"): "unit-test-private-credential",
            ("GPT_ACTION_TOKEN", "/mcp-hub"): token,
        }
        with (
            patch.object(
                manage, "resolve", side_effect=lambda n, p, r=False: found.get((n, p))
            ),
            patch.object(manage, "knowledge_enabled", return_value=False),
        ):
            payload = manage.worker_secrets()
        self.assertEqual(
            payload["GPT_TOKEN_SHA256"], hashlib.sha256(token.encode()).hexdigest()
        )
        self.assertNotIn(token, json.dumps(payload))
        self.assertNotIn("GPT_ACTION_TOKEN", payload)
        with (
            patch.object(
                manage,
                "resolve",
                side_effect=lambda n, p, r=False: {
                    ("SOLO_MCP_REMOTE_TOKEN", "/mcp"): "unit-test-private-credential"
                }.get((n, p)),
            ),
            patch.object(manage, "knowledge_enabled", return_value=False),
        ):
            self.assertNotIn("GPT_TOKEN_SHA256", manage.worker_secrets())

    def test_deploy_takes_off_optional_bindings_that_are_not_set(self):
        calls = []

        def fake_command(args, **kwargs):
            calls.append(args)
            return manage.subprocess.CompletedProcess(args, 0, "", "")

        found = {("SOLO_MCP_REMOTE_TOKEN", "/mcp"): "unit-test-private-credential"}
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / "node_modules/wrangler/bin").mkdir(parents=True)
            (Path(directory) / "node_modules/wrangler/bin/wrangler.js").write_text("")
            with (
                patch.object(manage, "HERE", Path(directory)),
                patch.object(
                    manage,
                    "resolve",
                    side_effect=lambda n, p, r=False: found.get((n, p)),
                ),
                patch.object(
                    manage, "public_origin", return_value="https://mcp.example.com"
                ),
                patch.object(manage, "knowledge_enabled", return_value=False),
                patch.object(manage, "fixed_command", side_effect=fake_command),
            ):
                manage.deploy()
        deleted = [args[-1] for args in calls if args[-2:-1] == ["delete"]]
        self.assertEqual(
            deleted,
            [
                "KNOWLEDGE_READER_PRIVATE_KEY_PEM",
                "KNOWLEDGE_OWNER_SUBJECT",
                "KNOWLEDGE_INBOX_PRIVATE_KEY_PEM",
                "GPT_TOKEN_SHA256",
            ],
        )
        self.assertTrue(any(args[-2:] == ["secret", "bulk"] for args in calls))

    def test_wrangler_toml_keeps_public_origin_for_plain_deploys(self):
        data = tomllib.loads((MODULE.parent / "wrangler.toml").read_text())
        origin = data["vars"]["PUBLIC_ORIGIN"]
        self.assertRegex(
            origin, r"^https://solo-empire-mcp-remote\.[a-z0-9-]+\.workers\.dev$"
        )
        package = json.loads((MODULE.parent / "package.json").read_text())
        self.assertNotEqual(package["scripts"]["deploy"].strip(), "wrangler deploy")

    def test_deploy_refuses_when_wrangler_toml_origin_differs(self):
        runs = []
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / "wrangler.toml").write_text(
                '[vars]\nPUBLIC_ORIGIN = "https://old.example.com"\n'
            )
            with (
                patch.object(manage, "HERE", Path(directory)),
                patch.object(
                    manage, "public_origin", return_value="https://mcp.example.com"
                ),
                patch.object(manage, "worker_secrets", return_value={}),
                patch.object(
                    manage, "fixed_command", side_effect=lambda *a, **k: runs.append(a)
                ),
            ):
                with self.assertRaisesRegex(
                    RuntimeError, "^wrangler_toml_public_origin_mismatch$"
                ):
                    manage.deploy()
        self.assertEqual(runs, [])

    def test_provider_command_output_is_never_exposed_on_failure(self):
        failure = manage.subprocess.CompletedProcess(
            ["test"], 1, "private-value", "private-error"
        )
        with patch.object(manage.subprocess, "run", return_value=failure):
            with self.assertRaisesRegex(RuntimeError, "^provider_command_failed$"):
                manage.fixed_command(["test"])


if __name__ == "__main__":
    unittest.main()
