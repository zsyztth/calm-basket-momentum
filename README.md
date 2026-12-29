# Calm Basket Momentum

Entry for predicted-stocks-week-01 (make.fun x predicted.gg).

Strategy: MPPM(gamma=10) heavily penalizes variance, so the bot runs a aggressive
(~90% of equity, capped 95%, for the final two sessions; gamma=10 variance
penalty at this basket volatility is small versus ranking variance needed), diversified basket of low-volatility US equity ETFs
(SPY/QQQ/DIA/IWM/XLF/XLE), inverse-volatility weighted with per-symbol caps and a
10-day trend gate (external Yahoo Finance daily closes; predicted.gg serves no quotes).
First-session entry is split 60/40 into two tranches (12 fills total, meeting the
>=10 fill gate); later sessions rebalance once toward target, each leg sliced into 10 child orders. Hard equity stop at
$94,000 flattens all positions. Every race order carries client_order_id
mf1.<commit8>.<n> (100% tagged).

Run: cd node && CT_API_KEY=... RACE_COMMIT8=<8hex> STATE_FILE=<path> node bot.mjs
Dry run: DRY_RUN=1 ONCE=1 RACE_COMMIT8=abcdef12 node node/bot.mjs
Sandbox entrypoint main.ts copies PREDICTED.json to /output.
