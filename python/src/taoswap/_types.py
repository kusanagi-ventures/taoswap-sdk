"""TypedDicts of the 200 JSON answers of the operations in openapi/manifest.json, and of the component schemas they reach.

Generated from openapi/taoswap-api.json by openapi/python-types.mjs: do not edit. Run `npm run generate` at the repository root.
"""

from __future__ import annotations

from typing import Any, Literal, TypeAlias, TypedDict

__all__ = [
    "AccountLedger",
    "AccountTransactions",
    "ApyDaysObserved",
    "ApyDimension",
    "ApyFlow",
    "ApyReturn",
    "ApyUnavailable",
    "ApyUsdReturn",
    "ApyValueChangeRao",
    "ApyValueChangeUsd",
    "BalanceDailyPoint",
    "BalanceSubnetHolding",
    "ColdkeySwap",
    "Conviction",
    "ConvictionHolder",
    "ConvictionLocker",
    "ConvictionLockersOther",
    "DeregContext",
    "EmissionWeights",
    "FlowContext",
    "GammaContext",
    "GammaInboundShare",
    "GammaService",
    "GammaShare",
    "GammaShareDay",
    "Hyperparameters",
    "LedgerPagination",
    "LedgerRow",
    "LockedValue",
    "Metagraph",
    "MetagraphNeuron",
    "MetagraphOwnerIdentity",
    "MetagraphSubnet",
    "MetagraphToken",
    "MonitoringParent",
    "NetworkStats",
    "Ohlcv",
    "PaginatedTrade",
    "Pagination",
    "ParentEntry",
    "PnlChange24h",
    "PnlCostBasis",
    "PnlEntry",
    "PnlTao",
    "PnlTransferStake",
    "PnlTransferTao",
    "PnlUsd",
    "PortfolioApy",
    "PortfolioBalance",
    "PortfolioDeltaBucket",
    "PortfolioPnl",
    "PortfolioPnlApy",
    "PortfolioPosition",
    "PortfolioPositionApy",
    "PortfolioPreviousOccupant",
    "PortfolioRank",
    "PortfolioRolling24h",
    "PortfolioSubnetBaseline",
    "PortfolioSubnetBaselineWindows",
    "PortfolioSubnetPnlApy",
    "PortfolioValueChange",
    "PreviousOccupantPnl",
    "PriceHistory",
    "PricePoint",
    "SearchAccountHit",
    "SearchAccountHitTypeEnum",
    "SearchBlockHit",
    "SearchBlockHitTypeEnum",
    "SearchExtrinsicHit",
    "SearchExtrinsicHitTypeEnum",
    "SearchHit",
    "SearchResults",
    "SearchSubnetHit",
    "SearchSubnetHitTypeEnum",
    "SearchValidatorHit",
    "SearchValidatorHitTypeEnum",
    "SideEnum",
    "StakeTransfer",
    "StakeTransferOperationEnum",
    "SubnetDelegator",
    "SubnetDereg",
    "SubnetDetailV2",
    "SubnetHistoryRowV2",
    "SubnetHistoryV2",
    "SubnetIdentity",
    "SubnetListRowV2",
    "SubnetListV2",
    "SubnetNeuron",
    "SubnetPriceHistory",
    "SubnetValidatorRow",
    "SubnetValidators",
    "SubnetValueChange",
    "TradeFilters",
    "TradeFiltersSideEnum",
    "TradeOperationEnum",
    "TradePagination",
    "TradeRow",
    "Transfer",
    "ValidatorDelegator",
    "ValidatorDetailV2",
    "ValidatorHistory",
    "ValidatorHistoryRow",
    "ValidatorIdentity",
    "ValidatorList",
    "ValidatorMonitoring",
    "ValidatorPreviousColdkey",
    "ValidatorRow",
    "ValidatorStake",
]


class AccountLedger(TypedDict):
    results: list[LedgerRow]
    pagination: LedgerPagination


class AccountTransactions(TypedDict):
    stake_transfers: list[StakeTransfer]
    transfers: list[Transfer]


ApyDaysObserved = TypedDict(
    "ApyDaysObserved",
    {
        "7d": int,
        "30d": int,
        "all": int,
    },
)


ApyDimension = TypedDict(
    "ApyDimension",
    {
        "7d": float | None,
        "30d": float | None,
        "all": float | None,
    },
)


ApyFlow = TypedDict(
    "ApyFlow",
    {
        "7d": int | None,
        "30d": int | None,
        "all": int | None,
    },
)


ApyReturn = TypedDict(
    "ApyReturn",
    {
        "7d": float | None,
        "30d": float | None,
        "all": float | None,
    },
)


ApyUnavailable = TypedDict(
    "ApyUnavailable",
    {
        "7d": str | None,
        "30d": str | None,
        "all": str | None,
    },
)


ApyUsdReturn = TypedDict(
    "ApyUsdReturn",
    {
        "7d": float | None,
        "30d": float | None,
        "all": float | None,
    },
)


ApyValueChangeRao = TypedDict(
    "ApyValueChangeRao",
    {
        "7d": int | None,
        "30d": int | None,
        "all": int | None,
    },
)


ApyValueChangeUsd = TypedDict(
    "ApyValueChangeUsd",
    {
        "7d": str | None,
        "30d": str | None,
        "all": str | None,
    },
)


class _BalanceDailyPointRequired(TypedDict):
    free: int
    reserved: int
    staked_tao: int
    staked_alpha_in_tao: int
    root_rewards: int
    free_in_usd: str
    reserved_in_usd: str
    staked_tao_in_usd: str
    staked_alpha_in_usd: str
    root_rewards_in_usd: str
    total_tao: int
    total_usd: float
    staked_alpha_spot_in_tao: int | None
    staked_alpha_spot_in_usd: str | None
    total_spot_tao: int | None
    total_spot_usd: float | None
    lending_in_tao: int
    lending_spot_in_tao: int | None
    lending_in_usd: str
    lending_spot_in_usd: str | None
    liquidity_tao: int
    liquidity_alpha_in_tao: int
    liquidity_alpha_spot_in_tao: int | None
    liquidity_tao_in_usd: str
    liquidity_alpha_in_usd: str
    liquidity_alpha_spot_in_usd: str | None


class BalanceDailyPoint(_BalanceDailyPointRequired, total=False):
    date: str
    snapshot_at: str
    staked_alpha: int
    subnets: list[BalanceSubnetHolding]


class BalanceSubnetHolding(TypedDict):
    netuid: int
    alpha_amount: str
    alpha_in_tao: str
    alpha_in_usd: str
    alpha_spot_in_tao: str | None
    alpha_spot_in_usd: str | None


class ColdkeySwap(TypedDict):
    previous: str
    swapped_at: str | None
    swapped_at_block: int | None


class _ConvictionRequired(TypedDict):
    king: str | None
    king_is_owner: bool | None
    holder_count: int
    is_contested: bool
    king_conviction: float
    total_conviction: float
    total_conviction_alpha: float
    owner_conviction_pct: float | None
    owner_conviction_pct_supply: float | None
    total_supply: float
    total_locked: float
    total_locked_perpetual: float
    total_locked_decaying: float
    king_locked: float
    king_locked_perpetual: float
    king_locked_decaying: float
    total_locked_pct_supply: float | None
    perpetual_pct_supply: float | None
    decaying_pct_supply: float | None
    king_locked_pct_supply: float | None
    as_of_block: int | None
    eligible_alpha: float | None
    threshold_alpha: float | None
    threshold_used_pct: float | None
    gate_eta_days: float | None
    gate_reachable: bool | None
    gate_growth_alpha_per_day: float | None
    gate_ceiling_pct: float | None
    age_blocks: int | None
    age_days: float | None
    takeover_age_ok: bool | None
    takeover_threshold_ok: bool | None
    takeover_eligible: bool | None
    takeover_enforced: bool | None
    unlock_half_life_days: float | None
    maturity_half_life_days: float | None
    owner_emission_share: float
    owner_auto_lock_enabled: bool
    owner_emission_per_day: float
    owner_locked_value: LockedValue
    total_locked_value: LockedValue


class Conviction(_ConvictionRequired, total=False):
    holders: list[ConvictionHolder]


class _ConvictionHolderRequired(TypedDict):
    hotkey: str
    conviction: float
    conviction_pct: float | None
    locked: float
    locked_perpetual: float
    locked_decaying: float
    is_king: bool
    locked_value: LockedValue
    locked_unattributed: float


class ConvictionHolder(_ConvictionHolderRequired, total=False):
    lockers: list[ConvictionLocker]
    locker_count: int
    lockers_truncated: bool
    lockers_other: ConvictionLockersOther


class ConvictionLocker(TypedDict):
    coldkey: str
    locked: float
    locked_perpetual: float
    locked_decaying: float
    conviction: float
    conviction_pct: float | None
    locked_value: LockedValue


class ConvictionLockersOther(TypedDict):
    locked: float
    locked_perpetual: float
    locked_decaying: float
    conviction: float
    conviction_pct: float | None
    locked_value: LockedValue
    count: int


class DeregContext(TypedDict):
    current_block: int | None
    immunity_period_blocks: int | None
    subnet_limit: int | None
    active_count: int
    at_capacity: bool | None
    next_prune_netuid: int | None


class EmissionWeights(TypedDict):
    owner: float
    validator: float
    miner: float


class FlowContext(TypedDict):
    flow_gate_enabled: bool | None
    flow_start_block: int | None
    flow_gate_rank: int | None
    flow_gate_temperature: float | None
    flow_maturity_lambda: float | None
    flow_maturity_blocks: int | None
    flow_decay_blocks: int | None
    flow_liquidity_k_tao: float | None


class GammaContext(TypedDict):
    gamma_enabled: bool | None
    tao_usd_oracle: str | None
    tao_usd_price: int | None
    tao_usd_price_feed: int | None
    tao_usd_price_fed_at: int | None
    spends_need_service: bool | None


class GammaInboundShare(TypedDict):
    netuid: int
    share: float
    tao_per_day: float


class GammaService(TypedDict):
    hotkey: str
    url: str
    spender: str | None
    spent: int
    hotkeys_count: int


class GammaShare(TypedDict):
    netuid: int
    share: float
    tao_per_day: float


class GammaShareDay(TypedDict):
    netuid: int
    share: float


class Hyperparameters(TypedDict):
    rho: int | None
    kappa: int | None
    immunity_period: int | None
    min_allowed_weights: int | None
    max_weight_limit: float | None
    tempo: int | None
    min_difficulty: str | None
    max_difficulty: str | None
    weights_version: str | None
    weights_rate_limit: str | None
    adjustment_interval: int | None
    activity_cutoff: int | None
    registration_allowed: bool | None
    target_regs_per_interval: int | None
    min_burn: str | None
    max_burn: str | None
    bonds_moving_avg: int | None
    max_regs_per_block: int | None
    serving_rate_limit: int | None
    max_validators: int | None
    adjustment_alpha: str | None
    difficulty: str | None
    commit_reveal_period: int | None
    commit_reveal_weights_enabled: bool | None
    alpha_high: int | None
    alpha_low: int | None
    liquid_alpha_enabled: bool | None
    alpha_sigmoid_steepness: float | None
    yuma_version: int | None
    subnet_is_active: bool | None
    transfers_enabled: bool | None
    bonds_reset_enabled: bool | None
    user_liquidity_enabled: bool | None
    activity_cutoff_factor: int | None
    burn_half_life: int | None
    burn_increase_mult: float | None
    collateral_drain_ratio: float | None
    collateral_lock_share: int | None
    min_childkey_take: int | None
    owner_cut_enabled: bool | None
    owner_cut_auto_lock_enabled: bool | None
    owner_emission: float | None
    validator_emission: float | None
    miner_emission: float | None
    max_n: int


class LedgerPagination(TypedDict):
    page: int
    page_size: int
    total_count: int | None
    total_pages: int | None
    has_next: bool
    has_previous: bool


class LedgerRow(TypedDict):
    block: int
    event_idx: int
    extrinsic_idx: int | None
    timestamp: str | None
    kind: str
    netuid: int | None
    dest_netuid: int | None
    alpha_rao: int | None
    tao_rao: int | None
    unit_price_rao: int | None
    counterparty: str | None
    hotkey: str | None
    success: bool | None
    tao_price_usd: float | None


class LockedValue(TypedDict):
    alpha: float
    tao: float
    tao_slippage: float
    usd: float
    usd_slippage: float
    slippage_pct: float | None


class Metagraph(TypedDict):
    subnet: MetagraphSubnet
    count: int
    neurons: list[MetagraphNeuron]


class MetagraphNeuron(TypedDict):
    uid: int
    mechid: int
    hotkey: str
    coldkey: str
    identity: ValidatorIdentity | None
    type: str
    status: str
    is_validator: bool
    is_owner: bool
    stake: float
    vtrust: float
    consensus: float
    dividends: float
    incentive: float
    emission: float
    emission_withheld: float
    emission_tao: float
    emission_usd: float
    daily_rewards: float
    daily_rewards_alpha: float
    daily_rewards_usd: float
    token: MetagraphToken
    ip: str | None
    port: int | None
    block_at_registration: int
    registration_cost: float
    updated_at_block: int
    last_update: int | None
    last_update_block: int
    delegate_take: float
    childkey_take: float


class MetagraphOwnerIdentity(TypedDict):
    ss58_address: str | None
    name: str | None
    image: str | None


class MetagraphSubnet(TypedDict):
    id: int
    name: str
    symbol: str
    price: float
    emission_value: float
    registration_cost: float
    blocks_since_epoch: int
    tempo: int
    modality: int
    mechanism_count: int
    mechanism_emission_split: Any
    identity: MetagraphOwnerIdentity | None


class MetagraphToken(TypedDict):
    symbol: str
    price: float


class _MonitoringParentRequired(TypedDict):
    hotkey: str
    proportion: float
    childkey_take: float
    status: str
    pending_activation_block: int | None
    root_stake: float
    alpha_stake: float
    stake_weight: float
    delegated_stake_weight: float


class MonitoringParent(_MonitoringParentRequired, total=False):
    apr_7d: float | None
    apy_7d: float | None
    apr_30d: float | None
    apy_30d: float | None
    apr_90d: float | None
    apy_90d: float | None
    apr_180d: float | None
    apy_180d: float | None
    apr_365d: float | None
    apy_365d: float | None


class _NetworkStatsRequired(TypedDict):
    date: str | None


class NetworkStats(_NetworkStatsRequired, total=False):
    root_stake_rao: int
    root_stake_tao: float
    subnets_stake_rao: int
    subnets_stake_tao: float
    outside_pools_rao: int
    outside_pools_tao: float
    total_staked_rao: int
    total_staked_tao: float
    subnets_share_pct: float | None
    available_rao: int
    available_tao: float
    burned_rao: int | None
    burned_tao: float | None
    sum_alpha_price: float | None
    subnets_market_cap_tao: float | None
    subnet_reg_cost_tao: float
    total_accounts: int
    new_accounts_today: int
    tao_weight: float


class Ohlcv(TypedDict):
    time: int
    open: float
    high: float
    low: float
    close: float
    volume: float


class PaginatedTrade(TypedDict):
    results: list[TradeRow]
    pagination: TradePagination
    filters: TradeFilters


class _PaginationRequired(TypedDict):
    page: int
    page_size: int
    total_count: int
    reachable_count: int
    total_pages: int
    has_next: bool
    has_previous: bool


class Pagination(_PaginationRequired, total=False):
    next_cursor: str | None


class _ParentEntryRequired(TypedDict):
    hotkey: str
    proportion: float
    childkey_take: float
    status: str
    pending_activation_block: int | None
    root_stake: float
    alpha_stake: float
    stake_weight: float
    delegated_stake_weight: float
    apr_7d: float | None
    apy_7d: float | None
    apr_30d: float | None
    apy_30d: float | None
    apr_90d: float | None
    apy_90d: float | None


class ParentEntry(_ParentEntryRequired, total=False):
    apr_180d: float | None
    apy_180d: float | None
    apr_365d: float | None
    apy_365d: float | None


class PnlChange24h(TypedDict):
    since: str
    realized: PnlEntry
    unrealized: PnlEntry


class PnlCostBasis(TypedDict):
    alpha: int
    alpha_bought: int
    tao: int
    usd: str
    bought_tao: int | None
    bought_usd: str | None
    lifetime_alpha_bought: int
    lifetime_tao: int
    lifetime_usd: str
    avg_tao: int | None
    avg_usd: str | None
    avg_tao_bought: int | None
    avg_usd_bought: str | None
    avg_tao_lifetime: int | None
    avg_usd_lifetime: str | None


class PnlEntry(TypedDict):
    tao: PnlTao
    usd_throughout: PnlUsd
    usd_then: PnlUsd


class PnlTao(TypedDict):
    wac: int
    fifo: int


class PnlTransferStake(TypedDict):
    tao: int
    alpha: int
    usd: str


class PnlTransferTao(TypedDict):
    tao: int
    usd: str


class PnlUsd(TypedDict):
    wac: str
    fifo: str


class PortfolioApy(TypedDict):
    alpha: ApyDimension
    tao: ApyDimension
    usd: ApyDimension
    days_observed: ApyDaysObserved
    unavailable: ApyUnavailable
    value_change_alpha: ApyValueChangeRao
    value_change_tao: ApyValueChangeRao
    value_change_usd: ApyValueChangeUsd
    flow_tao: ApyFlow
    basis_tao: ApyFlow
    return_tao: ApyReturn
    return_usd: ApyUsdReturn


class _PortfolioBalanceRequired(TypedDict):
    account_known: bool
    granularity: str
    results: list[BalanceDailyPoint]
    held_netuids: list[int]
    rank: PortfolioRank | None
    value_change: PortfolioValueChange | None
    value_change_spot: PortfolioValueChange | None
    subnet_value_change: SubnetValueChange | None
    coldkey_swap: ColdkeySwap | None


class PortfolioBalance(_PortfolioBalanceRequired, total=False):
    accounts: list[str]


class PortfolioDeltaBucket(TypedDict):
    tao_abs: int
    tao_pct: float | None
    usd_abs: str
    usd_pct: float | None


class PortfolioPnl(TypedDict):
    realized: PnlEntry
    unrealized: PnlEntry
    unrealized_at_sale: PnlEntry | None
    change_24h: PnlChange24h | None
    transfer_stake_out: PnlTransferStake
    transfer_stake_in: PnlTransferStake
    transfer_tao_out: PnlTransferTao
    transfer_tao_in: PnlTransferTao
    cost_basis: PnlCostBasis | None


class _PortfolioPnlApyRequired(TypedDict):
    account_known: bool
    as_of: str | None
    pnl_source: str | None
    apy: PortfolioApy | None
    apy_as_of: str | None
    pnl: PortfolioPnl | None
    rolling_24h: PortfolioRolling24h | None


class PortfolioPnlApy(_PortfolioPnlApyRequired, total=False):
    subnets: list[PortfolioSubnetPnlApy] | None
    previous_occupants: list[PortfolioPreviousOccupant] | None


class PortfolioPosition(TypedDict):
    hotkey: str
    own: bool
    apy: PortfolioPositionApy


class PortfolioPositionApy(TypedDict):
    alpha: ApyDimension
    value_change_alpha: ApyValueChangeRao
    days_observed: ApyDaysObserved
    unavailable: ApyUnavailable


class PortfolioPreviousOccupant(TypedDict):
    netuid: int
    registered_block: int
    registered_at: str | None
    dissolved_block: int
    dissolved_at: str | None
    pnl: PreviousOccupantPnl


class PortfolioRank(TypedDict):
    rank: int | None
    rank_alpha: int | None
    total_accounts: int
    as_of: str


class _PortfolioRolling24hRequired(TypedDict):
    unrealized_tao: int


class PortfolioRolling24h(_PortfolioRolling24hRequired, total=False):
    since: str
    as_of: str


class PortfolioSubnetBaseline(TypedDict):
    alpha_amount: str
    alpha_in_tao: str
    alpha_in_usd: str
    alpha_spot_in_tao: str | None
    alpha_spot_in_usd: str | None


PortfolioSubnetBaselineWindows = TypedDict(
    "PortfolioSubnetBaselineWindows",
    {
        "24h": PortfolioSubnetBaseline | None,
        "7d": PortfolioSubnetBaseline | None,
        "30d": PortfolioSubnetBaseline | None,
    },
    total=False,
)


class PortfolioSubnetPnlApy(TypedDict):
    netuid: int
    apy: PortfolioApy | None
    pnl: PortfolioPnl | None
    rolling_24h: PortfolioRolling24h | None
    positions: list[PortfolioPosition] | None


PortfolioValueChange = TypedDict(
    "PortfolioValueChange",
    {
        "as_of": str,
        "24h": PortfolioDeltaBucket | None,
        "7d": PortfolioDeltaBucket | None,
        "30d": PortfolioDeltaBucket | None,
        "90d": PortfolioDeltaBucket | None,
    },
)


class PreviousOccupantPnl(TypedDict):
    realized: PnlEntry


class PriceHistory(TypedDict):
    currency: str
    results: list[PricePoint]


class PricePoint(TypedDict):
    date: str
    price: float | None
    volume: float | None


class SearchAccountHit(TypedDict):
    type: SearchAccountHitTypeEnum
    ss58_address: str
    is_coldkey: bool
    in_ranking: bool


SearchAccountHitTypeEnum: TypeAlias = Literal["account"]


class SearchBlockHit(TypedDict):
    type: SearchBlockHitTypeEnum
    block_number: int
    hash: str
    timestamp: str | None
    extrinsics_count: int
    events_count: int


SearchBlockHitTypeEnum: TypeAlias = Literal["block"]


class SearchExtrinsicHit(TypedDict):
    type: SearchExtrinsicHitTypeEnum
    block_number: int
    extrinsic_index: int
    hash: str
    module: str
    call: str
    inner_module: str | None
    inner_call: str | None
    success: bool
    timestamp: str | None


SearchExtrinsicHitTypeEnum: TypeAlias = Literal["extrinsic"]


class SearchSubnetHit(TypedDict):
    type: SearchSubnetHitTypeEnum
    subnet_id: int
    name: str | None
    symbol: str
    price: float
    ss58_address: str | None
    image: str | None
    image_thumb: str | None


class SearchValidatorHit(TypedDict):
    type: SearchValidatorHitTypeEnum
    ss58_address: str
    validator_hotkey: str
    name: str | None
    image: str | None
    image_thumb: str | None
    total_stake: float


SearchHit: TypeAlias = SearchBlockHit | SearchExtrinsicHit | SearchSubnetHit | SearchValidatorHit | SearchAccountHit


class SearchResults(TypedDict):
    results: list[SearchHit]
    count: int


SearchSubnetHitTypeEnum: TypeAlias = Literal["subnet"]


SearchValidatorHitTypeEnum: TypeAlias = Literal["validator"]


SideEnum: TypeAlias = Literal["buy", "sell"]


class StakeTransfer(TypedDict):
    block: int
    timestamp: str
    operation: StakeTransferOperationEnum
    coldkey: str
    hotkey: str | None
    dest_hotkey: str | None
    subnet_id: int | None
    dest_subnet_id: int | None
    amount_rao: int
    alpha_amount: int | None
    dest_amount_rao: int | None


StakeTransferOperationEnum: TypeAlias = Literal[
    "add", "remove", "burn", "recycle", "move", "swap", "transfer", "auto_add", "auto_dest", "unstake_tx"
]


class _SubnetDelegatorRequired(TypedDict):
    account: str
    validator_coldkey: str
    validator_hotkey: str
    alpha_root_tao: float
    alpha_raw_tao: float
    stake_percent: float


class SubnetDelegator(_SubnetDelegatorRequired, total=False):
    rank: int | None
    net_flow_24h: float | None
    net_flow_7d: float | None
    net_flow_30d: float | None
    net_flow_90d: float | None
    unrealized_pnl_tao: float | None
    realized_pnl_tao: float | None


class SubnetDereg(TypedDict):
    is_immune: bool | None
    immunity_end_block: int | None
    immunity_ends_at: str | None
    prune_rank: int | None
    started: bool | None
    risk_level: str | None


class _SubnetDetailV2Required(TypedDict):
    id: int
    symbol: str
    name: str
    identity: SubnetIdentity | None
    owner: str | None
    first_block: int | None
    registered_at: str | None
    dereg: SubnetDereg | None
    price: float
    moving_price: float
    price_evolution_h_1: float | None
    price_evolution_h_24: float | None
    price_evolution_d_7: float | None
    price_evolution_d_30: float | None
    price_evolution_d_90: float | None
    sparkline_7d: list[float] | None
    sparkline_7d_foreign: int
    market_cap: float
    fdv: float
    fdv_usd: float
    total_supply: float
    emission_value: float | None
    emission_percent: float | None
    emission_miner_burn: float | None
    emission_weights: EmissionWeights | None
    emission_evolution_d_1: float | None
    emission_evolution_d_30: float | None
    emission_ema_percent: float | None
    registration_cost: float
    blocks_since_epoch: int
    tempo: int
    modality: int
    tao_in_emission: float | None
    excess_tao_emission: float | None
    alpha_in_emission: float | None
    alpha_out_emission: float | None
    inflow: float | None
    outflow: float | None
    root_in_pool: float | None
    alpha_in_pool: float | None
    alpha_stake: float
    alpha_outstanding: float | None
    adr: float | None
    root_proportion: float | None
    total_alpha_burned: int
    alpha_burned_counter: int | None
    alpha_burned_inherited: int
    alpha_burned_precounter: int | None
    alpha_burned_all_time: int | None
    alpha_burned_counter_overcount: int
    alpha_recycled_counter: int | None
    alpha_recycled_inherited: int
    alpha_chain_owned: int | None
    alpha_lifted: int
    active_miners: int | None
    holders_count: int
    hhi_normalized: float
    nakamoto_coefficient: int
    top10_share: float
    concentration_measured: bool
    mechanism_count: int
    mechanism_emission_split: Any
    depth_up_2pct: float | None
    depth_up_2pct_usd: float | None
    depth_down_2pct: float | None
    depth_down_2pct_usd: float | None
    depth_up_5pct: float | None
    depth_up_5pct_usd: float | None
    depth_down_5pct: float | None
    depth_down_5pct_usd: float | None
    volume_24h: float | None
    volume_24h_usd: float | None
    excess_tao_emission_percent: float | None
    emission_is_enabled: bool | None
    swap_fee_rate: int | None
    gamma_enabled: bool | None
    gamma_emission_whitelisted: bool | None
    gamma_price: float | None
    gamma_supply: int | None
    gamma_deposits: int | None
    gamma_emission_shares: list[GammaShare] | None
    gamma_emission_pending: int | None
    gamma_emission_unconverted: int | None
    flow_net_tao: float | None
    flow_credited_tao: float | None
    flow_rank: int | None
    flow_price_maturity: float | None
    flow_gate_off_percent: float | None
    flow_gate_on_percent: float | None
    emission_enabled_set_at: str | None
    circulating_supply: float | None
    mechid: int
    gamma_services: list[GammaService] | None
    gamma_emission_inbound: list[GammaInboundShare] | None
    gamma_context: GammaContext
    flow_context: FlowContext
    root_sell: bool | None
    root_sell_ema_sum: float | None


class SubnetDetailV2(_SubnetDetailV2Required, total=False):
    conviction: Conviction | None
    hyperparameters: Hyperparameters | None
    neurons: list[SubnetNeuron]
    delegators: list[SubnetDelegator]
    delegators_pagination: Pagination


class SubnetHistoryRowV2(TypedDict):
    date: str
    tao_in_emission: float
    tao_in_emission_tao: float
    excess_tao_emission: float | None
    excess_tao_emission_tao: float | None
    emission_value: float
    emission_value_tao: float
    emission_ema_percent: float
    emission_miner_burn: float | None
    alpha_in_emission: float | None
    alpha_out_emission: float | None
    active_miners: int | None
    total_miners: int | None
    total_validators: int | None
    holders_count: int | None
    delegations_count: int | None
    ema_tao_inflow: float | None
    ema_tao_outflow: float | None
    tao_in_pool: float | None
    alpha_in_pool: float | None
    alpha_stake: float | None
    adr: float | None
    moving_price: float | None
    market_cap: float | None
    hhi_normalized: float | None
    nakamoto_coefficient: int | None
    top10_share: float | None
    alpha_burned: int | None
    alpha_burned_counter: int | None
    alpha_burned_all_time: int | None
    alpha_burned_day: int | None
    alpha_recycled_counter: int | None
    alpha_recycled_day: int | None
    alpha_chain_owned: int | None
    alpha_burned_in_stake: int | None
    alpha_lifted: int
    gamma_enabled: bool | None
    gamma_emission_whitelisted: bool | None
    gamma_price: float | None
    gamma_supply: int | None
    gamma_deposits: int | None
    gamma_emission_shares: list[GammaShareDay] | None
    gamma_emission_pending: int | None
    gamma_emission_unconverted: int | None
    gamma_minted: int | None
    gamma_spent: int | None
    flow_net_tao: float | None
    flow_credited_tao: float | None
    flow_rank: int | None
    flow_price_maturity: float | None
    flow_gate_off_percent: float | None
    flow_gate_on_percent: float | None


class SubnetHistoryV2(TypedDict):
    netuid: int
    count: int
    results: list[SubnetHistoryRowV2]


class SubnetIdentity(TypedDict):
    name: str | None
    url: str | None
    github: str | None
    image: str | None
    image_thumb: str | None
    discord: str | None
    description: str | None
    x_id: str | None


class _SubnetListRowV2Required(TypedDict):
    id: int
    symbol: str
    name: str
    identity: SubnetIdentity | None
    owner: str | None
    first_block: int | None
    registered_at: str | None
    dereg: SubnetDereg | None
    price: float
    moving_price: float
    price_evolution_h_1: float | None
    price_evolution_h_24: float | None
    price_evolution_d_7: float | None
    price_evolution_d_30: float | None
    price_evolution_d_90: float | None
    sparkline_7d_foreign: int
    market_cap: float
    fdv: float
    fdv_usd: float
    total_supply: float
    emission_value: float | None
    emission_percent: float | None
    emission_miner_burn: float | None
    emission_weights: EmissionWeights | None
    emission_evolution_d_1: float | None
    emission_evolution_d_30: float | None
    emission_ema_percent: float | None
    registration_cost: float
    blocks_since_epoch: int
    tempo: int
    modality: int
    tao_in_emission: float | None
    excess_tao_emission: float | None
    alpha_in_emission: float | None
    alpha_out_emission: float | None
    inflow: float | None
    outflow: float | None
    root_in_pool: float | None
    alpha_in_pool: float | None
    alpha_stake: float
    alpha_outstanding: float | None
    adr: float | None
    root_proportion: float | None
    total_alpha_burned: int
    alpha_burned_counter: int | None
    alpha_burned_inherited: int
    alpha_burned_precounter: int | None
    alpha_burned_all_time: int | None
    alpha_burned_counter_overcount: int
    alpha_recycled_counter: int | None
    alpha_recycled_inherited: int
    alpha_chain_owned: int | None
    alpha_lifted: int
    active_miners: int | None
    holders_count: int
    hhi_normalized: float
    nakamoto_coefficient: int
    top10_share: float
    concentration_measured: bool
    mechanism_count: int
    mechanism_emission_split: Any
    volume_24h: float | None
    volume_24h_usd: float | None
    excess_tao_emission_percent: float | None
    emission_is_enabled: bool | None
    swap_fee_rate: int | None
    gamma_enabled: bool | None
    gamma_emission_whitelisted: bool | None
    gamma_price: float | None
    gamma_supply: int | None
    gamma_deposits: int | None
    gamma_emission_shares: list[GammaShare] | None
    gamma_emission_pending: int | None
    gamma_emission_unconverted: int | None
    flow_net_tao: float | None
    flow_credited_tao: float | None
    flow_rank: int | None
    flow_price_maturity: float | None
    flow_gate_off_percent: float | None
    flow_gate_on_percent: float | None


class SubnetListRowV2(_SubnetListRowV2Required, total=False):
    conviction: Conviction | None
    sparkline_7d: list[float] | None
    depth_up_2pct: float | None
    depth_up_2pct_usd: float | None
    depth_down_2pct: float | None
    depth_down_2pct_usd: float | None
    depth_up_5pct: float | None
    depth_up_5pct_usd: float | None
    depth_down_5pct: float | None
    depth_down_5pct_usd: float | None


class SubnetListV2(TypedDict):
    results: list[SubnetListRowV2]
    dereg_context: DeregContext
    gamma_context: GammaContext
    flow_context: FlowContext


class _SubnetNeuronRequired(TypedDict):
    uid: int
    mechid: int
    hotkey: str
    coldkey: str
    type: str
    status: str
    is_validator: bool
    is_owner: bool
    stake: float
    stake_weight_alpha: float | None
    stake_weight_tao: float | None
    stake_weight_total: float | None
    vtrust: float
    consensus: float
    dividends: float
    incentive: float
    emission: float
    emission_withheld: float
    daily_rewards: float
    daily_rewards_alpha: float
    token_symbol: str
    token_price: float
    ip: str | None
    port: int | None
    block_at_registration: int
    registration_cost: float
    updated_at_block: int
    last_update_block: int
    delegate_take: float
    childkey_take: float


class SubnetNeuron(_SubnetNeuronRequired, total=False):
    apr_7d: float | None
    apy_7d: float | None
    apr_30d: float | None
    apy_30d: float | None
    apr_90d: float | None
    apy_90d: float | None
    apr_180d: float | None
    apy_180d: float | None
    apr_365d: float | None
    apy_365d: float | None
    parents: list[ParentEntry]
    parents_active_count: int
    parents_total_count: int


class SubnetPriceHistory(TypedDict):
    netuid: int
    resolution: str
    count: int
    results: list[Ohlcv]


class _SubnetValidatorRowRequired(TypedDict):
    hotkey: str
    coldkey: str
    uid: int
    identity: ValidatorIdentity | None
    apr_7d: float | None
    apy_7d: float | None
    apr_30d: float | None
    apy_30d: float | None
    apr_90d: float | None
    apy_90d: float | None
    nominator_return_7d_tao: float | None
    validator_return_7d_tao: float | None
    childkey_return_7d_tao: float | None
    stake: float
    stake_weight_alpha: float | None
    stake_weight_tao: float | None
    stake_weight_total: float | None
    take: float
    childkey_take: float
    last_update: int | None
    last_update_block: int
    vtrust: float
    dividends: float


class SubnetValidatorRow(_SubnetValidatorRowRequired, total=False):
    apr_180d: float | None
    apy_180d: float | None
    apr_365d: float | None
    apy_365d: float | None
    parents: list[ParentEntry]
    parents_active_count: int
    parents_total_count: int


class SubnetValidators(TypedDict):
    netuid: int
    yields_as_of: str | None
    results: list[SubnetValidatorRow]
    pagination: Pagination


class SubnetValueChange(TypedDict):
    as_of: str
    baselines: dict[str, PortfolioSubnetBaselineWindows]


class _TradeFiltersRequired(TypedDict):
    netuid: int | None
    date_from: str | None
    date_to: str
    side: TradeFiltersSideEnum | None


class TradeFilters(_TradeFiltersRequired, total=False):
    min_value_rao: int | None
    max_value_rao: int | None
    operation: str | None
    validator: str | None
    moves: bool


TradeFiltersSideEnum: TypeAlias = Literal["buy", "sell", "move"]


TradeOperationEnum: TypeAlias = Literal["add", "remove", "move", "swap", "transfer"]


class TradePagination(TypedDict):
    page: int
    page_size: int
    total_count: int | None
    total_pages: int | None
    has_next: bool
    has_previous: bool
    truncated: bool
    next_before: str | None


class TradeRow(TypedDict):
    block: int
    timestamp: str | None
    extrinsic_id: int | None
    extrinsic_idx: int | None
    success: bool | None
    side: SideEnum
    netuid: int
    counterparty_netuid: int | None
    counterparty_hotkey: str | None
    coldkey: str
    hotkey: str | None
    tao_rao: int
    alpha: int | None
    unit_price_rao: int | None
    operation: TradeOperationEnum


class _TransferRequired(TypedDict):
    block: int
    timestamp: str
    sender: str
    receiver: str
    amount_rao: int


class Transfer(_TransferRequired, total=False):
    is_protocol: bool


class ValidatorDelegator(TypedDict):
    account: str
    subnet_id: int
    subnet_name: str
    alpha_raw: float
    alpha_root_tao: float
    rank: int


class _ValidatorDetailV2Required(TypedDict):
    validator_coldkey: str
    validator_hotkey: str | None
    identity: ValidatorIdentity | None
    take: float
    apy_7d: float | None
    yields_as_of: str | None
    total_stake_root: str
    total_stake_alpha: str
    total_stake: str
    root_weight: str
    dominance: str
    count_delegators: int


class ValidatorDetailV2(_ValidatorDetailV2Required, total=False):
    auto_parent_delegation_enabled: bool | None
    root_registered: bool
    apr_7d: float | None
    apr_30d: float | None
    apy_30d: float | None
    apr_90d: float | None
    apy_90d: float | None
    apr_180d: float | None
    apy_180d: float | None
    apr_365d: float | None
    apy_365d: float | None
    apr_7d_alpha: float | None
    apy_7d_alpha: float | None
    apr_30d_alpha: float | None
    apy_30d_alpha: float | None
    apr_90d_alpha: float | None
    apy_90d_alpha: float | None
    apr_180d_alpha: float | None
    apy_180d_alpha: float | None
    apr_365d_alpha: float | None
    apy_365d_alpha: float | None
    total_stake_alpha_spot: str
    total_stake_spot: str
    dominance_spot: str
    total_stake_weight: float
    delegator_daily_earning: float | None
    validator_daily_earning: float | None
    childkey_daily_earning: float | None
    daily_earning_date: str | None
    previous_coldkeys: list[ValidatorPreviousColdkey]
    monitoring: list[ValidatorMonitoring]
    stakes: list[ValidatorStake]
    history: list[ValidatorHistoryRow]
    delegators: list[ValidatorDelegator]
    delegators_pagination: Pagination


class ValidatorHistory(TypedDict):
    hotkey: str
    count: int
    results: list[ValidatorHistoryRow]


class ValidatorHistoryRow(TypedDict):
    date: str
    stake_tao: float
    root_stake_tao: float
    alpha_stake_tao: float
    alpha_stake_tao_with_slippage: float
    stake_tao_with_slippage: float
    delegator_count: int
    delegation_count: int


class ValidatorIdentity(TypedDict):
    name: str | None
    url: str | None
    github: str | None
    image: str | None
    image_thumb: str | None
    discord: str | None
    description: str | None
    additional: str | None
    x_id: str | None


class ValidatorList(TypedDict):
    results: list[ValidatorRow]


class _ValidatorMonitoringRequired(TypedDict):
    subnet_id: int
    subnet_name: str
    hotkey: str
    uid: int
    ownership: str
    identity: ValidatorIdentity | None
    health: str
    health_detail: str
    take: float | None
    proportion: float | None
    pending_activation_block: int | None
    parents: list[MonitoringParent]
    stake: float
    vtrust: float
    incentive: float
    emission: float
    dividends: float
    last_update: int | None


class ValidatorMonitoring(_ValidatorMonitoringRequired, total=False):
    delegate_take: float
    childkey_take: float
    last_update_block: int
    block_at_registration: int
    stake_weight_alpha: float | None
    stake_weight_tao: float | None
    stake_weight_total: float | None
    apr_7d: float | None
    apy_7d: float | None
    apr_30d: float | None
    apy_30d: float | None
    apr_90d: float | None
    apy_90d: float | None
    apr_180d: float | None
    apy_180d: float | None
    apr_365d: float | None
    apy_365d: float | None
    nominator_return_7d_tao: float | None
    validator_return_7d_tao: float | None
    childkey_return_7d_tao: float | None


class ValidatorPreviousColdkey(TypedDict):
    coldkey: str
    swapped_at_block: int
    swapped_on: str | None


class _ValidatorRowRequired(TypedDict):
    validator_coldkey: str
    validator_hotkey: str | None
    identity: ValidatorIdentity | None
    take: float
    apy_7d: float | None
    yields_as_of: str | None
    total_stake_root: str
    total_stake_alpha: str
    total_stake: str
    root_weight: str
    dominance: str
    count_delegators: int


class ValidatorRow(_ValidatorRowRequired, total=False):
    auto_parent_delegation_enabled: bool | None
    root_registered: bool
    apr_7d: float | None
    apr_30d: float | None
    apy_30d: float | None
    apr_90d: float | None
    apy_90d: float | None
    apr_180d: float | None
    apy_180d: float | None
    apr_365d: float | None
    apy_365d: float | None
    apr_7d_alpha: float | None
    apy_7d_alpha: float | None
    apr_30d_alpha: float | None
    apy_30d_alpha: float | None
    apr_90d_alpha: float | None
    apy_90d_alpha: float | None
    apr_180d_alpha: float | None
    apy_180d_alpha: float | None
    apr_365d_alpha: float | None
    apy_365d_alpha: float | None
    total_stake_alpha_spot: str
    total_stake_spot: str
    dominance_spot: str
    total_stake_weight: float


class _ValidatorStakeRequired(TypedDict):
    subnet_id: int
    subnet_name: str
    stake: float
    percent: float


class ValidatorStake(_ValidatorStakeRequired, total=False):
    percent_spot: float
