import base64
import hmac

from cryptography.fernet import Fernet, InvalidToken


class CryptoError(ValueError):
    pass


class CryptoService:
    """Fernet-backed API key encryption.

    Fernet provides authenticated symmetric encryption over AES-CBC + HMAC. It
    is the cryptography project's safe recipe and satisfies the Fernet
    requirement for encrypted-at-rest provider secrets.
    """

    def __init__(self, key: str):
        try:
            encoded_key = key.encode() if isinstance(key, str) else key
            self._fernet = Fernet(encoded_key)
            raw_key = base64.urlsafe_b64decode(encoded_key)
            self._codex_fingerprint_key = hmac.digest(raw_key, b"usage-dashboard/codex-refresh-owner/v1", "sha256")
            self._t3_account_key = hmac.digest(raw_key, b"usage-dashboard/t3-account/v1", "sha256")
        except Exception as exc:
            raise CryptoError("Invalid ENCRYPTION_KEY; generate one with Fernet.generate_key()") from exc

    def codex_refresh_fingerprint(self, refresh_token: str) -> bytes:
        return hmac.digest(self._codex_fingerprint_key, refresh_token.encode(), "sha256")

    def t3_account_hash(self, kind: str, value: str) -> str:
        """Keyed hash of an account identifier, so it can be compared but not read back."""
        return hmac.digest(self._t3_account_key, f"{kind}\0{value}".encode(), "sha256").hex()

    def encrypt(self, plaintext: str) -> str:
        if not plaintext:
            raise CryptoError("API key cannot be empty")
        return self._fernet.encrypt(plaintext.encode()).decode()

    def decrypt(self, token: str) -> str:
        try:
            return self._fernet.decrypt(token.encode()).decode()
        except InvalidToken as exc:
            raise CryptoError("Could not decrypt API key; ENCRYPTION_KEY may have changed") from exc
