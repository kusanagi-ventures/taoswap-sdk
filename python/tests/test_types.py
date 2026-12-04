from __future__ import annotations

import json
import typing
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import httpx
import pytest

import taoswap
import taoswap.types
from taoswap import _types

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = json.loads((ROOT / "openapi" / "taoswap-api.json").read_text())
MANIFEST = json.loads((ROOT / "openapi" / "manifest.json").read_text())["operations"]


@pytest.mark.parametrize("client", [taoswap.Taoswap, taoswap.AsyncTaoswap])
def test_each_named_method_returns_the_type_of_its_operations_answer(client: type) -> None:
    for path, users in MANIFEST.items():
        ref = SCHEMA["paths"][path]["get"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"]
        expected = getattr(taoswap.types, ref.removeprefix("#/components/schemas/"))
        for name in users["python"]:
            assert typing.get_type_hints(getattr(client, name))["return"] is expected, (client.__name__, name)


def test_each_typeddict_requires_the_keys_its_schema_requires() -> None:
    components = SCHEMA["components"]["schemas"]
    checked = 0
    for name in _types.__all__:
        value = getattr(_types, name)
        if typing.is_typeddict(value):
            required = set(components[name].get("required", []))
            assert value.__required_keys__ == required, name
            assert value.__optional_keys__ == set(components[name]["properties"]) - required, name
            checked += 1
    assert checked > 50


def test_taoswap_types_exports_the_types_only() -> None:
    assert {name for name in vars(taoswap.types) if not name.startswith("_")} == set(_types.__all__)


def test_answers_are_typed_and_an_undeclared_key_reads_through_a_mapping() -> None:
    answer = {"date": "2026-12-01", "added_later": 1}
    with taoswap.Taoswap(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=answer))) as client:
        stats = client.network_stats()
    date: str | None = stats["date"]
    raw: Mapping[str, Any] = stats
    assert (date, raw["added_later"], stats.get("added_later")) == ("2026-12-01", 1, 1)
