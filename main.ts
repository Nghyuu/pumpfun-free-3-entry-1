// Seasoned dip-bounce bot for the pump.fun paper sprint: buy a mature curve
// after it pulls back 20% from its trailing high and ticks back up 3.5% with
// buyers still in the majority of recent flow, then exit fast on a +25%
// take-profit, a -12% stop, a trailing stop once +15% ahead, or a hold cap.
// The harness speaks agent-fun/replay/v2 on stdin/stdout: it sends a hello,
// then one batch of market events per slot, and this bot answers each batch
// with its orders for that slot. See strategy.ts for the strategy itself and
// DEFAULT_PARAMS there for the tuned numbers (0.10 SOL a trade, seasoned at
// 15 SOL real reserves / 30 buyers, dev backtest +0.39 SOL over 105 round
// trips on 105 coins).
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot({
  onBatch: createStrategy(DEFAULT_PARAMS).onBatch,
});
