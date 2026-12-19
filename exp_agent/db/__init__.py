"""Database layer for the experience store."""

from .schema import (
    EXPERIENCE_FIELDS,
    EXPERIENCE_TABLE,
    INDEX_NAMES,
    VEC_TABLE,
    MissingDependency,
    connect,
    create_schema,
)
from .migrate import SCHEMA_VERSION, apply_schema, migrate

__all__ = [
    "EXPERIENCE_FIELDS",
    "EXPERIENCE_TABLE",
    "INDEX_NAMES",
    "VEC_TABLE",
    "MissingDependency",
    "SCHEMA_VERSION",
    "apply_schema",
    "connect",
    "create_schema",
    "migrate",
]
