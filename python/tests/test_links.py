from __future__ import annotations

import json
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest

import taoswap
from taoswap import limit_order_link, trade_link, transfer_link, wallet_creation_link

# The Opentensor Foundation's validator hotkey, and the well-known development account Alice, both SS58 prefix 42.
HOTKEY = "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3"
RECIPIENT = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY"
MCP: taoswap.Utm = {"source": "taoswap-mcp", "medium": "mcp"}


SHARED = Path(__file__).parents[2] / "test"
RULES = json.loads((SHARED / "rules.json").read_text(encoding="utf-8"))
LINKS = json.loads((SHARED / "action_link_vectors.json").read_text(encoding="utf-8"))["links"]


def or_none(build: Any, **params: Any) -> str | None:
    """The link, or None when it is refused."""
    try:
        return str(build(**params))
    except ValueError:
        return None


def test_the_rules_every_package_shares() -> None:
    builders = {"trade": trade_link, "limit": limit_order_link, "transfer": transfer_link}
    for case in LINKS:
        params = {"expiry_days" if name == "expiryDays" else name: value for name, value in case["with"].items()}
        assert or_none(builders[case["open"]], **params) == case["url"], params
    for case in RULES["amounts"]:
        url = or_none(trade_link, sell="tao", buy=64, amount=case["text"])
        assert (url and parse_qs(urlsplit(url).query)["amount"][0]) == case["link"], case
    said = {"checksum": "fails its checksum", "network": "another network", "letter": "is not base58", "length": "32-byte account"}
    for case in RULES["addresses"]:
        if case["problem"] is None:
            assert or_none(transfer_link, to=case["address"], amount=1), case
        else:
            with pytest.raises(ValueError, match=said[case["problem"]]):
                transfer_link(to=case["address"], amount=1)


def test_trade_links_prefill_a_stake_an_unstake_and_a_swap() -> None:
    assert trade_link(sell="tao", buy=64, amount=10) == "https://taoswap.org/?sell=tao&buy=64&amount=10"
    assert trade_link(sell=64, buy="tao", amount="250.5") == "https://taoswap.org/?sell=64&buy=tao&amount=250.5"
    assert trade_link(sell=64, buy=18, amount=Decimal("0.25")) == "https://taoswap.org/?sell=64&buy=18&amount=0.25"
    assert trade_link(sell="tao", buy=0, amount=1) == "https://taoswap.org/?sell=tao&buy=root&amount=1"
    assert trade_link(sell=0, buy=64, amount=1) == "https://taoswap.org/?sell=root&buy=64&amount=1"
    assert trade_link(sell="tao", buy=64, amount=10, hotkey=HOTKEY, utm=MCP) == (
        f"https://taoswap.org/?sell=tao&buy=64&amount=10&hotkey={HOTKEY}&utm_source=taoswap-mcp&utm_medium=mcp"
    )


@pytest.mark.parametrize(
    ("sell", "buy", "message"),
    [
        ("tao", "tao", "two different assets"),
        (64, 64, "two different assets"),
        (0, 0, "sell and buy are both root"),
        ("tao", 65536, "netuid from 0 to 65535: got 65536"),
        ("tao", -1, "netuid from 0 to 65535"),
        ("tao", True, "netuid from 0 to 65535: got True"),
        ("tao", "64", "buy must be"),
        ("TAO", 64, "sell must be"),
    ],
)
def test_trade_links_refuse_assets(sell: Any, buy: Any, message: str) -> None:
    with pytest.raises(ValueError, match=message):
        trade_link(sell=sell, buy=buy, amount=1)


def test_an_address_needs_prefix_42_and_its_checksum() -> None:
    assert HOTKEY in trade_link(sell=64, buy="tao", amount=1, hotkey=HOTKEY)
    corrupted = HOTKEY[:-1] + "4"
    with pytest.raises(ValueError, match="fails its checksum: a character is wrong"):
        trade_link(sell=64, buy="tao", amount=1, hotkey=corrupted)
    polkadot = "15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5"
    with pytest.raises(ValueError, match=r"another network \(SS58 prefix 0\), not Bittensor \(42\)"):
        transfer_link(to=polkadot, amount=1)
    with pytest.raises(ValueError, match="is not base58"):
        transfer_link(to=HOTKEY.replace("Q", "0"), amount=1)
    with pytest.raises(ValueError, match="is not the SS58 address of a 32-byte account"):
        transfer_link(to=HOTKEY[:-2], amount=1)
    with pytest.raises(ValueError, match="is not base58"):
        transfer_link(to="", amount=1)
    with pytest.raises(ValueError, match="must be a Bittensor address: got None"):
        transfer_link(to=None, amount=1)  # type: ignore[arg-type]


def amount_of(value: Any) -> str:
    return parse_qs(urlsplit(trade_link(sell="tao", buy=64, amount=value)).query)["amount"][0]


@pytest.mark.parametrize(
    ("value", "written"),
    [
        (1e-6, "0.000001"),
        (1e21, "1000000000000000000000"),
        ("007.500", "7.5"),
        ("1.2345600000", "1.23456"),
        (Decimal("1E+2"), "100"),
        (Decimal("0.123456"), "0.123456"),
        (123456789.123, "123456789.123"),
    ],
)
def test_amounts_are_plain_decimals(value: Any, written: str) -> None:
    assert amount_of(value) == written


@pytest.mark.parametrize(
    "value",
    [
        *(0, "0", "0.000", -1, "-1", Decimal("-1"), float("nan"), float("inf"), Decimal("NaN"), 0.1 + 0.2, 1.0000001, 1e-7),
        *("0.0000001", Decimal("0.0000001")),
        *("1e-7", " 1", "1,5", ".5", "5.", "", "0x10", "\u0663", True, None, [1]),
    ],
)
def test_amounts_out_of_format_are_refused(value: Any) -> None:
    with pytest.raises(ValueError, match="amount must be a positive decimal with at most 6 decimals"):
        amount_of(value)


def test_limit_order_links_mirror_the_limit_page() -> None:
    assert limit_order_link(side="buy", netuid=64, amount=10, expiry_days=7.0).endswith("&expiry=7")  # type: ignore[arg-type]
    assert limit_order_link(side="buy", netuid=64, amount=10, price="0.05", expiry_days=7) == (
        "https://taoswap.org/swap/limit?buy=64&amount=10&price=0.05&expiry=7"
    )
    assert limit_order_link(side="sell", netuid=64, amount="all", price=0.09, utm=MCP) == (
        "https://taoswap.org/swap/limit?sell=64&amount=all&price=0.09&utm_source=taoswap-mcp&utm_medium=mcp"
    )
    assert limit_order_link(side="buy", netuid=18, usd="25.5") == "https://taoswap.org/swap/limit?buy=18&usd=25.5"
    assert limit_order_link(side="sell", netuid=18) == "https://taoswap.org/swap/limit?sell=18"
    assert taoswap.LIMIT_ORDER_EXPIRY_DAYS == (1, 7, 30)


def test_limit_order_links_keep_the_decimals_the_page_reads() -> None:
    assert "amount=0.123456" in limit_order_link(side="buy", netuid=64, amount="0.123456")
    with pytest.raises(ValueError, match="at most 6 decimals"):
        limit_order_link(side="buy", netuid=64, amount="0.1234567")
    assert limit_order_link(side="buy", netuid=64, price="0.000000001").endswith("price=0.000000001")
    assert limit_order_link(side="buy", netuid=64, price=5e-9).endswith("price=0.000000005")
    with pytest.raises(ValueError, match=r"price must be .* at most 9 decimals"):
        limit_order_link(side="buy", netuid=64, price="0.0000000001")
    with pytest.raises(ValueError, match=r"usd must be .* at most 2 decimals"):
        limit_order_link(side="buy", netuid=64, usd=10.005)


@pytest.mark.parametrize(
    ("arguments", "message"),
    [
        ({"side": "buy", "netuid": 0, "amount": 1}, "from 1 to 65535, as limit orders refuse root"),
        ({"side": "buy", "netuid": True}, "from 1 to 65535"),
        ({"side": "buy", "netuid": 64, "amount": "all"}, 'needs side "sell"'),
        ({"side": "sell", "netuid": 64, "amount": 1, "usd": 1}, "amount or usd, not both"),
        ({"side": "sell", "netuid": 64, "expiry_days": 3}, "expiry_days must be 1, 7 or 30: got 3"),
        ({"side": "sell", "netuid": 64, "expiry_days": True}, "expiry_days must be 1, 7 or 30"),
        ({"side": "short", "netuid": 64}, 'side must be "buy" or "sell"'),
    ],
)
def test_limit_order_links_refuse(arguments: dict[str, Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        limit_order_link(**arguments)


def test_transfer_and_wallet_links() -> None:
    assert transfer_link(to=RECIPIENT, amount="1.5") == f"https://taoswap.org/send?to={RECIPIENT}&amount=1.5"
    with pytest.raises(ValueError, match="amount must be a positive decimal"):
        transfer_link(to=RECIPIENT, amount=0)
    with pytest.raises(ValueError, match="amount must be a positive decimal with at most 6 decimals"):
        transfer_link(to=RECIPIENT, amount="1.0000001")
    assert wallet_creation_link() == "https://taoswap.org/wallet/create"
    assert wallet_creation_link(utm=MCP) == "https://taoswap.org/wallet/create?utm_source=taoswap-mcp&utm_medium=mcp"


def test_another_app_origin_and_encoded_campaign_fields() -> None:
    assert taoswap.DEFAULT_APP_URL == "https://taoswap.org"
    assert wallet_creation_link(app_url="http://localhost:4200") == "http://localhost:4200/wallet/create"
    assert wallet_creation_link(app_url="HTTPS://TAOSWAP.ORG:443") == "https://taoswap.org/wallet/create"
    assert wallet_creation_link(utm={"campaign": "a&b=c", "source": "my bot", "medium": ""}) == (
        "https://taoswap.org/wallet/create?utm_source=my+bot&utm_campaign=a%26b%3Dc"
    )


@pytest.mark.parametrize(
    "app_url",
    [
        "taoswap.org",
        "javascript:alert(1)",
        "ftp://taoswap.org",
        "https://taoswap.org/swap",
        "https://a:b@taoswap.org",
        "https://taoswap.org/?x=1",
        "https://taoswap.org/#x",
        "https://taoswap.org:99999",
    ],
)
def test_an_app_url_must_be_a_bare_http_or_https_origin(app_url: str) -> None:
    with pytest.raises(ValueError, match="app_url must be an http or https origin"):
        wallet_creation_link(app_url=app_url)


def test_unknown_or_non_text_campaign_fields_are_refused() -> None:
    with pytest.raises(ValueError, match="utm takes source, medium, campaign, term, content: got sorce"):
        wallet_creation_link(utm={"sorce": "x"})  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="utm source must be a string"):
        wallet_creation_link(utm={"source": 1})  # type: ignore[arg-type]
