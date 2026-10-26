"""Task and field status values. Unknown must never silently become zero or False."""

from __future__ import annotations

from enum import Enum


class TaskStatus(str, Enum):
    OK = "ok"
    PARTIAL = "partial"
    NO_RESULTS = "no_results"
    NEEDS_LOGIN = "needs_login"
    NEEDS_VERIFICATION = "needs_verification"
    PERMISSION_DENIED = "permission_denied"
    UNSUPPORTED = "unsupported"
    TIMEOUT = "timeout"
    SCHEMA_CHANGED = "schema_changed"


class FieldStatus(str, Enum):
    OK = "ok"
    PARTIAL = "partial"
    UNKNOWN = "unknown"
    CONFLICT = "conflict"


class MatchStatus(str, Enum):
    CONFIRMED = "confirmed"
    COMPARABLE = "comparable"
    PENDING = "pending"
    REJECTED = "rejected"


class BrandStatus(str, Enum):
    RECOGNIZED = "recognized"
    CONFIRMED_UNBRANDED = "confirmed_unbranded"
    UNKNOWN = "unknown"


class SalesKind(str, Enum):
    PAID_BUYERS = "paid_buyers"
    VIEWED = "viewed"
    SOLD_UNITS = "sold_units"
    UNKNOWN = "unknown"
