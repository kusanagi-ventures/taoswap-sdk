from __future__ import annotations

import os
import re

import pytest

import taoswap

# Four requests against the live API, only with TAOSWAP_LIVE=1: never run this in a loop.
pytestmark = pytest.mark.skipif(os.environ.get("TAOSWAP_LIVE") != "1", reason="set TAOSWAP_LIVE=1 to call https://api.taoswap.org")


def test_live_api() -> None:
    with taoswap.Taoswap(user_agent="taoswap-live-test") as client:
        stats = client.network_stats()
        assert re.match(r"^\d{4}-\d{2}-\d{2}$", stats["date"] or "")
        assert stats["total_staked_tao"] > 0

        subnet = client.subnet(64, omit="neurons,conviction,hyperparameters")
        assert subnet["id"] == 64
        assert subnet["price"] > 0

        trades = list(client.paginate("/trades/", netuid=64, page_size=5, max_pages=2))
        assert len(trades) == 10
        assert all(trade["netuid"] == 64 for trade in trades)
        assert trades[5]["block"] <= trades[4]["block"]
