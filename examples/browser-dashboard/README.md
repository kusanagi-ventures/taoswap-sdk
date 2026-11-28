# Browser dashboard

One HTML file, no build and no dependency: every subnet with its alpha price, 24-hour and 7-day moves, market cap, emission and volume, sortable and filterable, plus the TAO price and the network's stake. It refreshes every 2 minutes with three requests, as the API caches these routes that long.

```sh
python3 -m http.server 8000   # then open http://localhost:8000
```

The API sends CORS headers to every site on its published GET routes, without credentials, so the page reads it from any origin.

## The code

```js
const API = "https://api.taoswap.org";

async function get(path) {
  let response;
  try {
    response = await fetch(API + path, { headers: { Accept: "application/json" } });
  } catch (cause) {
    // No answer at all: fetch reports a network failure only as a TypeError.
    throw new Error(`The network failed before the API answered (GET ${API + path})`, { cause });
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(`The API refused GET ${API + path}: ${body.code ?? response.status}, ${body.message ?? response.statusText}`);
  }
  return response.json();
}

const [stats, price, list] = [await get("/network-stats/"), await get("/price-history/?limit=1"), await get("/v2/subnets/")];
const subnets = list.results.filter((subnet) => subnet.id !== 0); // id is the netuid; 0 is root
```

`index.html` adds the table, its sorting and filtering, the 2-minute refresh and the error banner.

## What it calls

- `GET https://api.taoswap.org/v2/subnets/`: every subnet in one answer (about 160 KB compressed).
- `GET https://api.taoswap.org/network-stats/`: `total_staked_tao` and `subnets_market_cap_tao`.
- `GET https://api.taoswap.org/price-history/?limit=1`: the day's TAO price in USD.

The requests send only the safelisted `Accept` header, so the browser makes no preflight. Rows call the netuid `id`; prices are TAO per alpha, market caps and volumes are in TAO. Subnet names come from on-chain identities: the page sets them as text, never as HTML.
