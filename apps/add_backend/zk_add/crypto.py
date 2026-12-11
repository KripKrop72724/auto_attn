from __future__ import annotations

import hashlib
import hmac
import json

from cryptography.fernet import Fernet

from zk_add.settings import settings


def normalize_cnic(value: str | None) -> str | None:
    if not value:
        return None
    digits = "".join(character for character in value if character.isdigit())
    return digits if len(digits) == 13 else None


def encrypt_cnic(value: str | None) -> str | None:
    normalized = normalize_cnic(value)
    if normalized is None:
        return None
    if not settings.pii_fernet_key:
        raise RuntimeError("ADD_PII_FERNET_KEY is required to store CNIC data.")
    return Fernet(settings.pii_fernet_key.encode()).encrypt(normalized.encode()).decode()


def decrypt_cnic(value: str | None) -> str | None:
    if not value:
        return None
    if not settings.pii_fernet_key:
        return None
    return Fernet(settings.pii_fernet_key.encode()).decrypt(value.encode()).decode()


def cnic_lookup(value: str | None) -> str | None:
    normalized = normalize_cnic(value)
    if normalized is None:
        return None
    if not settings.pii_lookup_key:
        raise RuntimeError("ADD_PII_LOOKUP_KEY is required to index CNIC data.")
    return hmac.new(
        settings.pii_lookup_key.encode(), normalized.encode(), hashlib.sha256
    ).hexdigest()


def mask_cnic(value: str | None) -> str | None:
    normalized = normalize_cnic(value)
    if normalized is None:
        return None
    # For audit rows and server log lines only: no screen shows them, and they
    # would otherwise be the only plaintext copies of a CNIC at rest.  Anything
    # an operator reads on a screen uses format_cnic below.  Nine digits stay
    # hidden and the final four are kept in the familiar 5-7-1 CNIC layout, so
    # two identities can still be told apart in an audit row.
    return f"*****-****{normalized[-4:-1]}-{normalized[-1]}"


def format_cnic(value: str | None) -> str | None:
    """The full CNIC as an operator reads it: 36602-2369253-9.

    The owner's rule is that the dashboard hides no CNIC from a signed-in
    operator.  None still means "no CNIC": never an empty string, because the
    screens test the value for truth.
    """
    normalized = normalize_cnic(value)
    if normalized is None:
        return None
    return f"{normalized[:5]}-{normalized[5:12]}-{normalized[12]}"


def encrypt_text(value: str | None) -> str | None:
    if value is None:
        return None
    if not settings.pii_fernet_key:
        raise RuntimeError("ADD_PII_FERNET_KEY is required to store protected data.")
    return Fernet(settings.pii_fernet_key.encode()).encrypt(value.encode("utf-8")).decode()


def decrypt_text(value: str | None) -> str | None:
    if not value or not settings.pii_fernet_key:
        return None
    return Fernet(settings.pii_fernet_key.encode()).decrypt(value.encode()).decode("utf-8")


def encrypt_json(value: dict | None) -> str:
    material = json.dumps(value or {}, separators=(",", ":"), sort_keys=True)
    return encrypt_text(material) or ""


def decrypt_json(value: str | None) -> dict:
    material = decrypt_text(value)
    if not material:
        return {}
    decoded = json.loads(material)
    return decoded if isinstance(decoded, dict) else {}
