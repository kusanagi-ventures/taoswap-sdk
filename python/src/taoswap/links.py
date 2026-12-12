"""taoswap.org links that open an action for the user to review and sign in their own wallet: nothing here signs or sends anything."""

from __future__ import annotations

import hashlib
import math
import re
from collections.abc import Mapping
from decimal import Decimal
from typing import Literal, TypeAlias, TypedDict
from urllib.parse import urlencode, urlsplit

__all__ = [
    "DEFAULT_APP_URL",
    "LIMIT_ORDER_EXPIRY_DAYS",
    "Utm",
    "limit_order_link",
    "trade_link",
    "transfer_link",
    "wallet_creation_link",
]

DEFAULT_APP_URL = "https://taoswap.org"
# The expiries, in days, that the app offers a limit order; it opens on 30 when the link names none.
LIMIT_ORDER_EXPIRY_DAYS = (1, 7, 30)

Asset: TypeAlias = Literal["tao"] | int
Amount: TypeAlias = Decimal | int | float | str

_BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_BITTENSOR_PREFIX = 42
_DECIMAL = re.compile(r"([0-9]+)(?:\.([0-9]+))?")
_UTM_KEYS = ("source", "medium", "campaign", "term", "content")


class Utm(TypedDict, total=False):
    """Written as utm_source, utm_medium and so on, so the app can count where its visitors come from."""

    source: str
    medium: str
    campaign: str
    term: str
    content: str


def trade_link(
    *,
    sell: Asset,
    buy: Asset,
    amount: Amount,
    hotkey: str | None = None,
    app_url: str = DEFAULT_APP_URL,
    utm: Utm | None = None,
) -> str:
    """A stake (sell="tao"), an unstake (buy="tao") or a swap between two subnets, prefilled on the app's swap page.

    `sell` and `buy` are "tao" for free TAO or a netuid, 0 being root, which the link writes "root", the app's own form.
    `amount` is in the sold asset: TAO when selling "tao", else alpha of the sold subnet, 6 decimals at most, the app's
    input precision. `hotkey` is the validator to stake to, or the one whose position is sold: on a swap between subnets,
    the position on `sell`, and the app picks the validator on `buy`. Without it, the app picks its preferred validator
    or the largest position.
    """
    sold, bought = _asset("sell", sell), _asset("buy", buy)
    if sold == bought:
        raise ValueError(f"sell and buy are both {sold}: a trade needs two different assets")
    params = [("sell", sold), ("buy", bought), ("amount", _decimal("amount", amount, 6))]
    if hotkey is not None:
        params.append(("hotkey", _address("hotkey", hotkey)))
    return _link(app_url, "/", params, utm)


def limit_order_link(
    *,
    side: Literal["buy", "sell"],
    netuid: int,
    amount: Amount | None = None,
    usd: Amount | None = None,
    price: Amount | None = None,
    expiry_days: Literal[1, 7, 30] | None = None,
    app_url: str = DEFAULT_APP_URL,
    utm: Utm | None = None,
) -> str:
    """A limit order prefilled on the app's limit page, the same link the page writes for itself.

    `netuid` is 1 or more, as limit orders refuse root. `amount` is TAO for a buy and alpha for a sell, 6 decimals at most,
    or "all" to sell the whole position; `usd` replaces it with US dollars, 2 decimals at most. `price` is in TAO per alpha,
    9 decimals at most. The app opens on a 30-day expiry when `expiry_days` is left out.
    """
    if side not in ("buy", "sell"):
        raise ValueError(f'side must be "buy" or "sell": got {side!r}')
    if isinstance(netuid, bool) or not isinstance(netuid, int) or not 1 <= netuid <= 65535:
        raise ValueError(f"netuid must be a subnet from 1 to 65535, as limit orders refuse root: got {netuid!r}")
    if amount is not None and usd is not None:
        raise ValueError("pass amount or usd, not both")
    params: list[tuple[str, str]] = [(side, str(netuid))]
    if amount == "all":
        if side != "sell":
            raise ValueError('amount "all" sells a whole position, so it needs side "sell"')
        params.append(("amount", "all"))
    elif amount is not None:
        params.append(("amount", _decimal("amount", amount, 6)))
    elif usd is not None:
        params.append(("usd", _decimal("usd", usd, 2)))
    if price is not None:
        params.append(("price", _decimal("price", price, 9)))
    if expiry_days is not None:
        if isinstance(expiry_days, bool) or expiry_days not in LIMIT_ORDER_EXPIRY_DAYS:
            raise ValueError(f"expiry_days must be 1, 7 or 30: got {expiry_days!r}")
        params.append(("expiry", str(int(expiry_days))))
    return _link(app_url, "/swap/limit", params, utm)


def transfer_link(*, to: str, amount: Amount, app_url: str = DEFAULT_APP_URL, utm: Utm | None = None) -> str:
    """A TAO transfer prefilled on the app's send page: `amount` in TAO, 6 decimals at most, the app's input precision."""
    return _link(app_url, "/send", [("to", _address("to", to)), ("amount", _decimal("amount", amount, 6))], utm)


def wallet_creation_link(*, app_url: str = DEFAULT_APP_URL, utm: Utm | None = None) -> str:
    """The app's page that creates a wallet in the user's browser."""
    return _link(app_url, "/wallet/create", [], utm)


def _link(app_url: str, path: str, params: list[tuple[str, str]], utm: Utm | None) -> str:
    fields: Mapping[str, object] = utm or {}
    unknown = sorted(set(fields) - set(_UTM_KEYS))
    if unknown:
        raise ValueError(f"utm takes {', '.join(_UTM_KEYS)}: got {', '.join(unknown)}")
    query = list(params)
    for key in _UTM_KEYS:
        value = fields.get(key)
        if value is None or value == "":
            continue
        if not isinstance(value, str):
            raise ValueError(f"utm {key} must be a string: got {value!r}")
        query.append((f"utm_{key}", value))
    return f"{_origin(app_url)}{path}" + (f"?{urlencode(query)}" if query else "")


def _origin(app_url: str) -> str:
    refused = ValueError(f"app_url must be an http or https origin such as https://taoswap.org: got {app_url!r}")
    try:
        parts = urlsplit(app_url)
        port = parts.port
    except ValueError:
        raise refused from None
    scheme, host = parts.scheme.lower(), parts.hostname
    if scheme not in ("http", "https") or not host or parts.username or parts.password:
        raise refused
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        raise refused
    default = {"http": 80, "https": 443}[scheme]
    return f"{scheme}://" + (f"[{host}]" if ":" in host else host) + (f":{port}" if port is not None and port != default else "")


def _asset(name: str, value: object) -> str:
    if isinstance(value, str) and value == "tao":
        return value
    if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 65535:
        return "root" if value == 0 else str(value)
    raise ValueError(f'{name} must be "tao" or a netuid from 0 to 65535: got {value!r}')


def _address(name: str, value: object) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{name} must be a Bittensor address: got {value!r}")
    problem = _address_problem(value)
    if problem:
        raise ValueError(f"{name} must be a Bittensor address: {value!r} {problem}")
    return value


def _address_problem(address: str) -> str | None:
    """Why `address` is no Bittensor account: SS58 with prefix 42, a 32-byte account and a blake2b checksum."""
    if not address or any(char not in _BASE58 for char in address):
        return "is not base58"
    if len(address) > 64:
        return "is not the SS58 address of a 32-byte account"
    number = 0
    for char in address:
        number = number * 58 + _BASE58.index(char)
    raw = b"\0" * (len(address) - len(address.lstrip("1"))) + number.to_bytes((number.bit_length() + 7) // 8, "big")
    if len(raw) != 35:
        return "is not the SS58 address of a 32-byte account"
    if raw[0] != _BITTENSOR_PREFIX:
        return f"belongs to another network (SS58 prefix {raw[0]}), not Bittensor (42)"
    if hashlib.blake2b(b"SS58PRE" + raw[:33], digest_size=64).digest()[:2] != raw[33:]:
        return "fails its checksum: a character is wrong"
    return None


def _decimal(name: str, value: object, places: int) -> str:
    """The amount as a plain decimal without padding zeros, refused unless positive, finite and within `places` decimals."""
    text = None
    if isinstance(value, str):
        text = value
    elif isinstance(value, float) and math.isfinite(value):
        text = format(Decimal(repr(value)), "f")
    elif isinstance(value, Decimal) and value.is_finite():
        text = format(value, "f")
    elif isinstance(value, int) and not isinstance(value, bool):
        text = str(value)
    match = _DECIMAL.fullmatch(text) if text is not None else None
    whole = re.sub(r"^0+(?=[0-9])", "", match.group(1)) if match else ""
    fraction = (match.group(2) or "").rstrip("0") if match else ""
    if not match or not (whole + fraction).strip("0") or len(fraction) > places:
        raise ValueError(f'{name} must be a positive decimal with at most {places} decimals, such as "1.5": got {value!r}')
    return f"{whole}.{fraction}" if fraction else whole
