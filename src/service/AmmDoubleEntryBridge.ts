import crypto from 'node:crypto';

const NANO_SCALE = 1_000_000_000n;
const BPS_DENOM = 10_000n;

function toNanoExact(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Amount must be a finite positive number');
  }
  const fixed = amount.toFixed(9);
  const [wholeStr, fracStr = ''] = fixed.split('.');
  const padded = (fracStr + '000000000').slice(0, 9);
  return BigInt(wholeStr) * NANO_SCALE + BigInt(padded);
}

function formatNanoFixed(nano: bigint, decimals = 8): string {
  const whole = nano / NANO_SCALE;
  const frac = (nano % NANO_SCALE).toString().padStart(9, '0').slice(0, decimals);
  return `${whole.toString()}.${frac}`;
}

export interface LiquidityLedgerPosting {
  accountCode: string; // 1101 (Hot Vault), 2101 (Spot Liability), 2103 (Earn/Staking Liability), 4101 (LP Fees)
  userId?: string;
  asset: string;
  direction: 'DEBIT' | 'CREDIT';
  amount: string;
  amountNano: string;
}

export interface AmmSwapJournal {
  journalId: string;
  poolId: string;
  inputAsset: string;
  outputAsset: string;
  postings: LiquidityLedgerPosting[];
  kBefore: number;
  kAfter: number;
  kBeforeNanoSq: string;
  kAfterNanoSq: string;
  timestamp: string;
}

export class AmmDoubleEntryBridge {
  private feeBps = 30n; // 0.30% constant-product fee

  public executeSwapWithDoubleEntry(params: {
    userId: string;
    poolId: string;
    reserveA: number; // e.g. ONXC
    reserveB: number; // e.g. USDT
    assetIn: 'A' | 'B';
    amountIn: number;
  }): { amountOut: number; newReserveA: number; newReserveB: number; journal: AmmSwapJournal } {
    if (params.amountIn <= 0) throw new Error('Input amount must be > 0');
    if (params.reserveA <= 0 || params.reserveB <= 0) throw new Error('Reserves must be positive');

    const resANano = toNanoExact(params.reserveA);
    const resBNano = toNanoExact(params.reserveB);
    const amountInNano = toNanoExact(params.amountIn);

    const kBeforeNanoSq = resANano * resBNano;
    const reserveInNano = params.assetIn === 'A' ? resANano : resBNano;
    const reserveOutNano = params.assetIn === 'A' ? resBNano : resANano;

    // Exact integer constant-product arithmetic with 0.30% fee
    const amountInWithFee = amountInNano * (BPS_DENOM - this.feeBps);
    const numerator = amountInWithFee * reserveOutNano;
    const denominator = reserveInNano * BPS_DENOM + amountInWithFee;
    const amountOutNano = numerator / denominator;
    if (amountOutNano <= 0n || amountOutNano >= reserveOutNano) {
      throw new Error('Swap output out of valid reserve bounds');
    }

    const newResANano = params.assetIn === 'A' ? resANano + amountInNano : resANano - amountOutNano;
    const newResBNano = params.assetIn === 'A' ? resBNano - amountOutNano : resBNano + amountInNano;
    const kAfterNanoSq = newResANano * newResBNano;
    if (kAfterNanoSq < kBeforeNanoSq) {
      throw new Error(
        `Constant product invariant violated: kAfter (${kAfterNanoSq}) < kBefore (${kBeforeNanoSq})`,
      );
    }

    const inAssetSymbol = params.assetIn === 'A' ? 'ONXC' : 'USDT';
    const outAssetSymbol = params.assetIn === 'A' ? 'USDT' : 'ONXC';

    const postings: LiquidityLedgerPosting[] = [
      {
        accountCode: '2101',
        userId: params.userId,
        asset: inAssetSymbol,
        direction: 'DEBIT',
        amount: formatNanoFixed(amountInNano, 8),
        amountNano: amountInNano.toString(),
      },
      {
        accountCode: '2103',
        asset: inAssetSymbol,
        direction: 'CREDIT',
        amount: formatNanoFixed(amountInNano, 8),
        amountNano: amountInNano.toString(),
      },
      {
        accountCode: '2103',
        asset: outAssetSymbol,
        direction: 'DEBIT',
        amount: formatNanoFixed(amountOutNano, 8),
        amountNano: amountOutNano.toString(),
      },
      {
        accountCode: '2101',
        userId: params.userId,
        asset: outAssetSymbol,
        direction: 'CREDIT',
        amount: formatNanoFixed(amountOutNano, 8),
        amountNano: amountOutNano.toString(),
      },
    ];

    // Exact BigInt zero-sum invariant verification per asset
    this.verifyInvariantExact(inAssetSymbol, postings);
    this.verifyInvariantExact(outAssetSymbol, postings);

    const amountOut = Number(amountOutNano) / Number(NANO_SCALE);
    const newReserveA = Number(newResANano) / Number(NANO_SCALE);
    const newReserveB = Number(newResBNano) / Number(NANO_SCALE);

    const journal: AmmSwapJournal = {
      journalId: `jrnl_swap_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      poolId: params.poolId,
      inputAsset: inAssetSymbol,
      outputAsset: outAssetSymbol,
      postings,
      kBefore: params.reserveA * params.reserveB,
      kAfter: newReserveA * newReserveB,
      kBeforeNanoSq: kBeforeNanoSq.toString(),
      kAfterNanoSq: kAfterNanoSq.toString(),
      timestamp: new Date().toISOString(),
    };

    return { amountOut, newReserveA, newReserveB, journal };
  }

  private verifyInvariantExact(asset: string, postings: LiquidityLedgerPosting[]): void {
    const assetPostings = postings.filter((p) => p.asset === asset);
    const debits = assetPostings
      .filter((p) => p.direction === 'DEBIT')
      .reduce((sum, p) => sum + BigInt(p.amountNano), 0n);
    const credits = assetPostings
      .filter((p) => p.direction === 'CREDIT')
      .reduce((sum, p) => sum + BigInt(p.amountNano), 0n);

    if (debits !== credits) {
      throw new Error(
        `AMM Double-entry imbalance for ${asset}: Debits=${debits.toString()}, Credits=${credits.toString()}`,
      );
    }
  }
}
