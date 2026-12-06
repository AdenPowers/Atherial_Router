"""PostgreSQL ledger for Atheria. This process only accepts requests on loopback."""

from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import ssl
from threading import Lock
from time import time
from uuid import uuid4
from urllib.parse import parse_qs, unquote, urlsplit

SCHEMA = (
    """CREATE SCHEMA IF NOT EXISTS atheria_wallet""",
    """CREATE TABLE IF NOT EXISTS atheria_wallet.accounts (
        platform_id TEXT PRIMARY KEY, customer_id TEXT UNIQUE NOT NULL,
        historical_debit NUMERIC(30,0) NOT NULL CHECK (historical_debit >= 0),
        funded NUMERIC(30,0) NOT NULL DEFAULT 0 CHECK (funded >= 0),
        checked_at BIGINT NOT NULL DEFAULT 0,
        active BOOLEAN NOT NULL DEFAULT FALSE
    )""",
    """CREATE TABLE IF NOT EXISTS atheria_wallet.identities (
        issuer TEXT NOT NULL, subject TEXT NOT NULL,
        platform_id TEXT NOT NULL REFERENCES atheria_wallet.accounts(platform_id),
        PRIMARY KEY(issuer, subject)
    )""",
    """CREATE TABLE IF NOT EXISTS atheria_wallet.receipts (
        platform_id TEXT NOT NULL REFERENCES atheria_wallet.accounts(platform_id),
        request_id UUID NOT NULL, request_digest TEXT NOT NULL, model TEXT NOT NULL, account_label TEXT NOT NULL,
        reserve NUMERIC(30,0) NOT NULL CHECK (reserve >= 0),
        margin_bps INTEGER NOT NULL CHECK (margin_bps BETWEEN 0 AND 99999),
        charged NUMERIC(30,0), wholesale NUMERIC(30,0), meter JSONB, output TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), settled_at TIMESTAMPTZ,
        PRIMARY KEY(platform_id, request_id)
    )""",
)
SCHEMA_LOCK = Lock()
SCHEMA_READY = False


class WalletError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


def fail(status, code):
    raise WalletError(status, code)


@contextmanager
def db():
    from pg8000 import dbapi

    dsn = urlsplit(os.environ.get("ATHERIA_WALLET_DATABASE_URL") or os.environ.get("DATABASE_URL", ""))
    if dsn.scheme not in ("postgres", "postgresql") or not (dsn.hostname and dsn.username and dsn.path):
        fail(503, "wallet_database_unconfigured")
    query = parse_qs(dsn.query)
    ca = os.environ.get("ATHERIA_POSTGRES_CA_FILE") or query.get("sslrootcert", [None])[0]
    embedded_ca = Path("/tmp/atherial-postgres-ca.pem")
    if ca is None and embedded_ca.is_file():
        ca = str(embedded_ca)
    if ca:
        # This deployment's private trust anchor predates the strict-profile
        # AKI requirement. Use explicit trust with certificate and hostname validation.
        ssl_context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ssl_context.load_verify_locations(cafile=ca)
        ssl_context.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
    else:
        ssl_context = ssl.create_default_context()
    connection = dbapi.connect(user=unquote(dsn.username), password=unquote(dsn.password or ""),
        database=unquote(dsn.path.removeprefix("/")), host=dsn.hostname, port=dsn.port or 5432,
        timeout=5, ssl_context=ssl_context, application_name="atheria-wallet")
    try:
        cursor = connection.cursor()
        cursor.execute("SET LOCAL statement_timeout TO '4500ms'")
        cursor.execute("SET LOCAL lock_timeout TO '3500ms'")
        yield cursor
        connection.commit()
    except BaseException:
        connection.rollback()
        raise
    finally:
        connection.close()


def initialize():
    global SCHEMA_READY
    if SCHEMA_READY:
        return
    with SCHEMA_LOCK:
        if SCHEMA_READY:
            return
        with db() as cursor:
            cursor.execute("SELECT pg_advisory_xact_lock(241029093)")
            for sql in SCHEMA:
                cursor.execute(sql)
        SCHEMA_READY = True


def amount(value):
    if type(value) is not str or not re.fullmatch(r"(0|[1-9][0-9]{0,29})", value):
        fail(422, "invalid_wallet_amount")
    return int(value)


def owner(cursor, platform_id, *, lock=False):
    cursor.execute(
        "SELECT platform_id, customer_id, historical_debit, funded, checked_at, active"
        " FROM atheria_wallet.accounts WHERE platform_id=%s" + (" FOR UPDATE" if lock else ""), (platform_id,))
    row = cursor.fetchone()
    if not row:
        fail(404, "wallet_account_not_found")
    return dict(zip(("platform_id", "customer_id", "historical_debit", "funded", "checked_at", "active"), row))


def lookup(cursor, issuer, subject):
    cursor.execute("""SELECT a.platform_id, a.customer_id, a.active
        FROM atheria_wallet.identities i JOIN atheria_wallet.accounts a USING(platform_id)
        WHERE i.issuer=%s AND i.subject=%s""", (issuer, subject))
    row = cursor.fetchone()
    return dict(zip(("platform_id", "customer_id", "active"), row)) if row else None


def bind(cursor, issuer, subject, account):
    cursor.execute("""INSERT INTO atheria_wallet.identities(issuer,subject,platform_id)
        VALUES(%s,%s,%s) ON CONFLICT DO NOTHING""", (issuer, subject, account["platform_id"]))
    row = lookup(cursor, issuer, subject)
    if row["platform_id"] != account["platform_id"]:
        fail(409, "identity_already_linked")
    return row


def import_account(cursor, payload, active=False):
    platform_id, customer = payload["platform_id"], payload["customer_id"]
    if not re.fullmatch(r"[a-f0-9]{64}", platform_id) or not re.fullmatch(r"cus_[a-zA-Z0-9]+", customer):
        fail(422, "invalid_wallet_account")
    historical = amount(payload["historical_debit_usd_pico"])
    cursor.execute("""INSERT INTO atheria_wallet.accounts(platform_id,customer_id,historical_debit,active)
       VALUES(%s,%s,%s,%s) ON CONFLICT DO NOTHING""", (platform_id, customer, historical, active))
    account = owner(cursor, platform_id, lock=True)
    if account["customer_id"] != customer or account["historical_debit"] != historical:
        fail(409, "historical_wallet_mismatch")
    return bind(cursor, payload["issuer"], payload["subject"], account)


def revise_funding(cursor, account, payload):
    checked = payload["funding_checked_at"]
    if type(checked) is not int or abs(int(time() * 1000) - checked) > 30000:
        fail(409, "funding_snapshot_stale")
    if checked < account["checked_at"]:
        fail(409, "funding_snapshot_stale")
    account["funded"] = amount(payload["funded_usd_pico"])
    cursor.execute("UPDATE atheria_wallet.accounts SET funded=%s,checked_at=%s WHERE platform_id=%s",
        (account["funded"], checked, account["platform_id"]))


def totals(cursor, account):
    cursor.execute("""SELECT COALESCE(SUM(charged),0),
        COALESCE(SUM(reserve) FILTER (WHERE settled_at IS NULL),0),
        COUNT(*) FILTER (WHERE settled_at IS NULL)
        FROM atheria_wallet.receipts WHERE platform_id=%s""", (account["platform_id"],))
    spend, holds, pending = cursor.fetchone()
    charged = account["historical_debit"] + spend
    return {"funded_usd_pico": str(account["funded"]), "usage_charged_usd_pico": str(charged),
        "held_usd_pico": str(holds), "available_usd_pico": str(max(0, account["funded"] - charged - holds)),
        "billing_pending": bool(pending), "checked_at": datetime.now(timezone.utc).isoformat(),
        "balance_source": "stripe_confirmed_deposits_less_atheria_ledger"}


def receipt(cursor, platform_id, payload):
    cursor.execute("""SELECT request_digest, model, charged, meter, output, reserve, margin_bps
        FROM atheria_wallet.receipts WHERE platform_id=%s AND request_id=%s::uuid""",
        (platform_id, payload["request_id"]))
    row = cursor.fetchone()
    if row and (row[0] != payload["digest"] or row[1] != payload["model"]):
        fail(409, "request_id_conflict")
    return row


def receipt_response(row):
    return {"state": "settled", "charged_usd_pico": str(row[2]), "meter": row[3], "output": row[4]}


def claim(cursor, account, payload):
    row = receipt(cursor, account["platform_id"], payload)
    if row:
        if row[2] is not None:
            return receipt_response(row)
        fail(409, "routed_request_pending")
    if not account["active"]:
        fail(409, "wallet_migration_pending")
    revise_funding(cursor, account, payload)
    margin = payload["margin_bps"]
    if type(margin) is not int or not 0 <= margin <= 99999:
        fail(422, "invalid_margin")
    maximum = (amount(payload["cap_usd_pico"]) * (10000 + margin) + 5000) // 10000
    if maximum > amount(totals(cursor, account)["available_usd_pico"]):
        fail(402, "insufficient_wallet_credit")
    cursor.execute("""INSERT INTO atheria_wallet.receipts
      (platform_id,request_id,request_digest,model,account_label,reserve,margin_bps)
      VALUES(%s,%s::uuid,%s,%s,%s,%s,%s)""", (account["platform_id"], payload["request_id"], payload["digest"],
        payload["model"], payload["vendor_user"], maximum, margin))
    return {"state": "send_once", "vendor_user": payload["vendor_user"]}


def settle(cursor, account, payload):
    row = receipt(cursor, account["platform_id"], payload)
    if not row:
        fail(409, "wallet_reservation_missing")
    if row[2] is not None:
        return receipt_response(row)
    wholesale = amount(payload["wholesale_usd_pico"])
    charged = (wholesale * (10000 + row[6]) + 5000) // 10000
    if charged > row[5]:
        fail(409, "provider_charge_exceeds_reservation")
    meter = payload["meter"]
    output = payload["output"]
    if not isinstance(output, str) or not output.strip() or len(output.encode()) > 45000:
        fail(422, "invalid_settlement")
    if meter.get("source") not in ("provider_receipt", "published_token_rates") or not meter.get("provider_response_id"):
        fail(422, "invalid_provider_meter")
    cursor.execute("""UPDATE atheria_wallet.receipts
        SET charged=%s, wholesale=%s, meter=%s::jsonb, output=%s, settled_at=NOW()
        WHERE platform_id=%s AND request_id=%s::uuid""",
        (charged, wholesale, json.dumps(meter), output, account["platform_id"], payload["request_id"]))
    return {"state": "settled", "charged_usd_pico": str(charged), "meter": meter, "output": output}


def synthetic_check():
    class RollbackCheck(Exception):
        pass

    subject = uuid4().hex
    platform = subject + uuid4().hex
    payload = {"platform_id": platform, "customer_id": "cus_" + subject, "issuer": "urn:atheria:fixture",
        "subject": subject, "historical_debit_usd_pico": "10"}
    try:
        with db() as cursor:
            import_account(cursor, payload, active=True)
            account = owner(cursor, platform, lock=True)
            assert lookup(cursor, payload["issuer"], subject)["platform_id"] == platform
            funding = {"funded_usd_pico": "1000", "funding_checked_at": int(time() * 1000)}
            request = {**funding, "request_id": str(uuid4()), "digest": "0" * 64,
                "model": "fixture:chat", "vendor_user": "synthetic", "margin_bps": 2000}
            try:
                claim(cursor, account, {**request, "cap_usd_pico": "1000"})
            except WalletError as error:
                assert error.code == "insufficient_wallet_credit"
            else:
                raise AssertionError("Underfunded request was accepted")
            request["cap_usd_pico"] = "500"
            assert claim(cursor, account, request)["state"] == "send_once"
            assert totals(cursor, account)["held_usd_pico"] == "600"
            meter = {"source": "provider_receipt", "provider_response_id": "fixture", "input_tokens": 3, "output_tokens": 1}
            settled = settle(cursor, account, {**request, "wholesale_usd_pico": "100", "meter": meter, "output": "Ready."})
            assert settled["charged_usd_pico"] == "120"
            assert claim(cursor, account, request) == settled
            assert totals(cursor, account)["available_usd_pico"] == "870"
            raise RollbackCheck()
    except RollbackCheck:
        return {"ready": True, "synthetic_wallet": "passed_and_rolled_back"}


def wallet_action(payload):
    action = payload["action"]
    initialize()
    if action == "smoke":
        return synthetic_check()
    if action == "health":
        with db() as cursor:
            cursor.execute("SELECT 1 FROM atheria_wallet.accounts LIMIT 0")
        return {"ready": True}
    with db() as cursor:
        if action == "lookup":
            return {"account": lookup(cursor, payload["issuer"], payload["subject"])}
        if action in ("import", "open"):
            return import_account(cursor, payload, active=action == "open")
        account = owner(cursor, payload["platform_id"], lock=True)
        if action == "link":
            return bind(cursor, payload["issuer"], payload["subject"], account)
        if action == "activate":
            cursor.execute("UPDATE atheria_wallet.accounts SET active=TRUE WHERE platform_id=%s",
                (account["platform_id"],))
            return {"active": True}
        if action == "balance":
            revise_funding(cursor, account, payload)
            return totals(cursor, account)
        if action == "claim":
            return claim(cursor, account, payload)
        if action == "settle":
            return settle(cursor, account, payload)
        fail(404, "unknown_wallet_operation")
