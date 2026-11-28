"""Client for Taoswap's free Bittensor data API at https://api.taoswap.org. No API key."""

from taoswap._client import DEFAULT_BASE_URL, Taoswap, TaoswapError, __version__

__all__ = ["DEFAULT_BASE_URL", "Taoswap", "TaoswapError", "__version__"]
