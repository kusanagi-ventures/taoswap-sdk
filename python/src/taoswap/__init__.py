"""Client for Taoswap's free Bittensor data API at https://api.taoswap.org, with no API key, and taoswap.org links users sign."""

from taoswap._async_client import AsyncTaoswap
from taoswap._client import DEFAULT_BASE_URL, Taoswap, TaoswapError, __version__
from taoswap.links import (
    DEFAULT_APP_URL,
    LIMIT_ORDER_EXPIRY_DAYS,
    Utm,
    limit_order_link,
    trade_link,
    transfer_link,
    wallet_creation_link,
)

__all__ = [
    "DEFAULT_APP_URL",
    "DEFAULT_BASE_URL",
    "LIMIT_ORDER_EXPIRY_DAYS",
    "AsyncTaoswap",
    "Taoswap",
    "TaoswapError",
    "Utm",
    "__version__",
    "limit_order_link",
    "trade_link",
    "transfer_link",
    "wallet_creation_link",
]
