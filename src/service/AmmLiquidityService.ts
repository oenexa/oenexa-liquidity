import crypto from 'node:crypto';
import type { Pool, SwapQuote, SwapResult } from '../domain/types.js';

const NANO_SCALE = 1_000_000_000n;
const FEE_BPS = 30n; // 0.30%
const BPS_DENOM = 10_000n;
const MINIMUM_LIQUIDITY_NANO = 1_000n;

interface InternalPoolState {
  id: string;
  tokenA: string;
  tokenB: string;
  reserveANano: bigint;
  reserveBNano: bigint;
  totalLpSharesNano: bigint;
  feeBps: bigint;
}

function toNanoExact(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Amount must be a finite positive number.');
  }
  const fixed = amount.toFixed(9);
  const [wholeStr, fracStr = ''] = fixed.split('.');
  const padded = (fracStr + '000000000').slice(0, 9);
  return BigInt(wholeStr) * NANO_SCALE + BigInt(padded);
}

function nanoToDecimalNumber(nano: bigint, decimals = 6): number {
  const factor = 10n ** BigInt(9 - decimals);
  const truncated = nano / factor;
  return Number(truncated) / 10 ** decimals;
}

function bigintSqrt(y: bigint): bigint {
  if (y > 3n) {
    let z = y;
    let x = y / 2n + 1n;
    while (x < z) {
      z = x;
      x = (y / x + x) / 2n;
    }
    return z;
  }
  return y > 0n ? 1n : 0n;
}

export class AmmLiquidityService {
  private pools = new Map<string, InternalPoolState>();

  constructor(seedDefaultPool: boolean = true) {
    if (seedDefaultPool) {
      // Seed default ONXC / USDT reference pool: 1,000,000 ONXC & 2,582,000 USDT
      this.createPool('ONXC', 'USDT', 1_000_000, 2_582_000);
    }
  }

  public createPool(tokenA: string, tokenB: string, reserveA: number, reserveB: number): Pool {
    const symA = tokenA.toUpperCase();
    const symB = tokenB.toUpperCase();
    if (symA === symB) throw new Error('Pool tokens must be distinct.');
    const reserveANano = toNanoExact(reserveA);
    const reserveBNano = toNanoExact(reserveB);
    const totalLpSharesNano = bigintSqrt(reserveANano * reserveBNano);
    if (totalLpSharesNano <= MINIMUM_LIQUIDITY_NANO) {
      throw new Error('Initial liquidity below minimum threshold.');
    }

    const id = `${symA}-${symB}`;
    const state: InternalPoolState = {
      id,
      tokenA: symA,
      tokenB: symB,
      reserveANano,
      reserveBNano,
      totalLpSharesNano,
      feeBps: FEE_BPS,
    };
    this.pools.set(id, state);
    return this.toPublicPool(state);
  }

  public getPool(poolId: string): Pool | undefined {
    const state = this.pools.get(poolId.toUpperCase());
    return state ? this.toPublicPool(state) : undefined;
  }

  public addLiquidityNano(
    poolId: string,
    amountANano: bigint,
    amountBNano: bigint,
    minSharesNano: bigint = 1n,
  ): bigint {
    const pool = this.pools.get(poolId.toUpperCase());
    if (!pool) throw new Error(`Pool '${poolId}' does not exist.`);
    if (amountANano <= 0n || amountBNano <= 0n) {
      throw new Error('Liquidity amounts must be positive.');
    }
    const sA = (amountANano * pool.totalLpSharesNano) / pool.reserveANano;
    const sB = (amountBNano * pool.totalLpSharesNano) / pool.reserveBNano;
    const minted = sA < sB ? sA : sB;
    if (minted < minSharesNano || minted <= 0n) {
      throw new Error('Slippage exceeded on addLiquidity.');
    }
    pool.reserveANano += amountANano;
    pool.reserveBNano += amountBNano;
    pool.totalLpSharesNano += minted;
    return minted;
  }

  public removeLiquidityNano(
    poolId: string,
    sharesNano: bigint,
    minANano: bigint = 1n,
    minBNano: bigint = 1n,
  ): { amountANano: bigint; amountBNano: bigint } {
    const pool = this.pools.get(poolId.toUpperCase());
    if (!pool) throw new Error(`Pool '${poolId}' does not exist.`);
    if (sharesNano <= 0n || sharesNano >= pool.totalLpSharesNano - MINIMUM_LIQUIDITY_NANO) {
      throw new Error('Invalid LP burn share amount.');
    }
    const amountANano = (sharesNano * pool.reserveANano) / pool.totalLpSharesNano;
    const amountBNano = (sharesNano * pool.reserveBNano) / pool.totalLpSharesNano;
    if (amountANano < minANano || amountBNano < minBNano) {
      throw new Error('Slippage exceeded on removeLiquidity.');
    }
    pool.reserveANano -= amountANano;
    pool.reserveBNano -= amountBNano;
    pool.totalLpSharesNano -= sharesNano;
    return { amountANano, amountBNano };
  }

  /**
   * Computes exact BigInt constant-product AMM swap quote:
   * dy = (y * dx * (10000 - feeBps)) / (x * 10000 + dx * (10000 - feeBps))
   */
  public getQuoteNano(
    poolId: string,
    inputToken: string,
    inputNano: bigint,
  ): {
    pool: InternalPoolState;
    isTokenA: boolean;
    outputToken: string;
    feeNano: bigint;
    outputNano: bigint;
    priceImpactBps: bigint;
  } {
    const pool = this.pools.get(poolId.toUpperCase());
    if (!pool) throw new Error(`Pool '${poolId}' does not exist.`);
    if (inputNano <= 0n) throw new Error('Input amount must be positive.');

    const token = inputToken.toUpperCase();
    const isTokenA = token === pool.tokenA;
    if (!isTokenA && token !== pool.tokenB) {
      throw new Error(`Token '${token}' is not part of pool '${poolId}'.`);
    }

    const [reserveIn, reserveOut] = isTokenA
      ? [pool.reserveANano, pool.reserveBNano]
      : [pool.reserveBNano, pool.reserveANano];
    const outputToken = isTokenA ? pool.tokenB : pool.tokenA;

    const feeNano = (inputNano * pool.feeBps) / BPS_DENOM;
    const inputWithFeeScaled = inputNano * (BPS_DENOM - pool.feeBps);
    const numerator = inputWithFeeScaled * reserveOut;
    const denominator = reserveIn * BPS_DENOM + inputWithFeeScaled;
    const outputNano = numerator / denominator;
    if (outputNano <= 0n || outputNano >= reserveOut) {
      throw new Error('Insufficient pool liquidity for swap.');
    }

    // Price impact in basis points: 10000 * (1 - (outputNano * reserveIn) / (inputNano * reserveOut))
    const spotOut = (inputNano * reserveOut) / reserveIn;
    let priceImpactBps = 0n;
    if (spotOut > outputNano && spotOut > 0n) {
      priceImpactBps = ((spotOut - outputNano) * BPS_DENOM) / spotOut;
    }

    return { pool, isTokenA, outputToken, feeNano, outputNano, priceImpactBps };
  }

  public getQuote(poolId: string, inputToken: string, inputAmount: number): SwapQuote {
    if (inputAmount <= 0) throw new Error('Input amount must be positive.');
    const inputNano = toNanoExact(inputAmount);
    const q = this.getQuoteNano(poolId, inputToken, inputNano);

    return {
      poolId: q.pool.id,
      inputToken: inputToken.toUpperCase(),
      outputToken: q.outputToken,
      inputAmount,
      expectedOutputAmount: nanoToDecimalNumber(q.outputNano, 6),
      feeAmount: nanoToDecimalNumber(q.feeNano, 6),
      priceImpactPercent: Number(q.priceImpactBps) / 100,
    };
  }

  public swap(
    poolId: string,
    inputToken: string,
    inputAmount: number,
    minOutputAmount: number,
    deadlineMs?: number,
  ): SwapResult {
    if (deadlineMs !== undefined && Date.now() > deadlineMs) {
      throw new Error('Swap deadline expired.');
    }
    const inputNano = toNanoExact(inputAmount);
    const minOutNano = toNanoExact(minOutputAmount);
    const q = this.getQuoteNano(poolId, inputToken, inputNano);
    const expectedOutNum = nanoToDecimalNumber(q.outputNano, 6);

    const deliveredNano = (q.outputNano / 1_000n) * 1_000n;
    if (deliveredNano <= 0n || deliveredNano < minOutNano || expectedOutNum < minOutputAmount) {
      throw new Error(
        `Slippage exceeded: expected ${expectedOutNum}, minimum required was ${minOutputAmount}.`,
      );
    }

    const kBefore = q.pool.reserveANano * q.pool.reserveBNano;
    if (q.isTokenA) {
      q.pool.reserveANano += inputNano;
      q.pool.reserveBNano -= deliveredNano;
    } else {
      q.pool.reserveBNano += inputNano;
      q.pool.reserveANano -= deliveredNano;
    }
    const kAfter = q.pool.reserveANano * q.pool.reserveBNano;
    if (kAfter < kBefore) {
      throw new Error('Constant product invariant violated.');
    }

    return {
      txId: `swp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      poolId: q.pool.id,
      inputToken: inputToken.toUpperCase(),
      outputToken: q.outputToken,
      inputAmount,
      outputAmount: expectedOutNum,
      effectivePrice: parseFloat((expectedOutNum / inputAmount).toFixed(6)),
      timestamp: new Date().toISOString(),
    };
  }

  private toPublicPool(state: InternalPoolState): Pool {
    return {
      id: state.id,
      tokenA: state.tokenA,
      tokenB: state.tokenB,
      reserveA: nanoToDecimalNumber(state.reserveANano, 6),
      reserveB: nanoToDecimalNumber(state.reserveBNano, 6),
      totalLpShares: nanoToDecimalNumber(state.totalLpSharesNano, 6),
      feePercent: Number(state.feeBps) / Number(BPS_DENOM),
    };
  }
}
