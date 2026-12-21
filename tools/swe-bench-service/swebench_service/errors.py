"""Service-level errors that map cleanly onto HTTP responses."""
from __future__ import annotations


class ServiceError(Exception):
    def __init__(self, status_code: int, code: str, message: str, detail: dict | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.detail = detail or {}


def bad_request(message: str, code: str = "INVALID_REQUEST", detail: dict | None = None) -> ServiceError:
    return ServiceError(400, code, message, detail)


def not_found(message: str, code: str = "NOT_FOUND") -> ServiceError:
    return ServiceError(404, code, message)


def conflict(message: str, code: str = "CONFLICT", detail: dict | None = None) -> ServiceError:
    return ServiceError(409, code, message, detail)

