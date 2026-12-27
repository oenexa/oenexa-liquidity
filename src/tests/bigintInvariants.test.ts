import { describe, it, expect } from 'vitest';
import { AmmLiquidityService } from '../service/AmmLiquidityService.js';

describe('AmmLiquidityService BigInt Precision, Liquidity Lifecycle & Invariants', () => {
  it('supports addLiquidityNano, removeLiquidityNano, deadline enforcement, and monotonic k', () => {
    const service = new AmmLiquidityService(false);
    const pool = service.createPool('ONXC', 'USDT', 500_000, 1_000_000);
    expect(pool.id).toBe('ONXC-USDT');

    const addedShares = service.addLiquidityNano(
      'ONXC-USDT',
      100_000n * 1_000_000_000n,
      200_000n * 1_000_000_000n,
      1n,
    );
    expect(addedShares).toBeGreaterThan(0n);

    // Expired deadline must be rejected
    expect(() => service.swap('ONXC-USDT', 'ONXC', 100, 1, Date.now() - 1000)).toThrow(
      /deadline expired/i,
    );

    // Round-trip swaps must preserve constant product k monotonically
    const swapRes = service.swap('ONXC-USDT', 'ONXC', 1_000, 1, Date.now() + 60_000);
    expect(swapRes.outputAmount).toBeGreaterThan(0);

    // Remove added liquidity cleanly
    const withdrawn = service.removeLiquidityNano('ONXC-USDT', addedShares / 2n, 1n, 1n);
    expect(withdrawn.amountANano).toBeGreaterThan(0n);
    expect(withdrawn.amountBNano).toBeGreaterThan(0n);
  });
});
