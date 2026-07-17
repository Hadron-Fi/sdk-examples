/**
 * Example: Integrated-mode risk curve.
 *
 * The price curves stay flat here, so all depth comes from the risk curve.
 * With RiskMode.Integrated the program integrates the curve over the vault
 * balance a trade moves through, so bigger clips slip further from mid.
 *
 * Sets up a small pool on devnet (flat price curves, integrated risk curve,
 * 10 bps base spread; the global fee config adds 4 bps), then quotes a sweep
 * of clip sizes with simulateTransaction and charts offset-from-mid vs size.
 * Nothing from the sweep lands on chain.
 *
 * Run:
 *   NETWORK=devnet WALLET=./wallet.json RPC_URL=https://api.devnet.solana.com npm run integrated
 *
 * Output: output/integrated-risk-curve.html (+ .json record)
 */
import {
  Connection,
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  Hadron,
  toQ32,
  Interpolation,
  Side,
  RiskMode,
  spreadBpsToQ32,
} from "@hadron-fi/sdk-v2";
import { TestHarness, logTx, logInfo, logHeader, logExplorer } from "../setup";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ============================================================================
// Pool configuration
// ============================================================================

const DECIMALS_X = 9; // base (wSOL-style)
const DECIMALS_Y = 6; // quote (USDC-style)
const MID = 758.82; // quote per base

const BASE_SPREAD_BPS = 10;
const FEE_BPS = 4; // devnet global fee config is 400 ppm; only used for labels

// Keep the pool thin so a few hundred dollars is a real fraction of the vault,
// otherwise the sweep never leaves the spread+fee floor.
const TOTAL_VALUE_USD = 8_000;

// Risk curve as (vault multiple, factor) pairs relative to the balanced
// deposit. Flat through m=1.02 so small clips quote at spread+fee, then each
// segment steeper than the last. The $400 end of the sweep only walks the
// vault to ~1.10x; the last point is headroom past that.
const RISK_POINTS = [
  { m: 1.02, factor: 1.0 },
  { m: 1.06, factor: 0.999 },
  { m: 1.1, factor: 0.9955 },
  { m: 1.25, factor: 0.98 },
];

// Clip sizes to quote, in USD notional.
const MAX_CLIP_USD = 400;
const MIN_CLIP_USD = 2;
const CLIP_POINTS = 15;

// ============================================================================
// Helpers
// ============================================================================

const powX = 10 ** DECIMALS_X;
const powY = 10 ** DECIMALS_Y;

const baseToAtoms = (base: number): bigint => BigInt(Math.round(base * powX));
const quoteToAtoms = (quote: number): bigint => BigInt(Math.round(quote * powY));

/**
 * RISK_POINTS scaled into one side's vault atoms (base for the bid, quote for
 * the ask). The leading zero point keeps everything below balanced at 1.0.
 */
function riskPoints(
  balancedAtoms: bigint
): { vaultBalance: bigint; priceFactor: number }[] {
  const balanced = Number(balancedAtoms);
  return [
    { vaultBalance: 0n, priceFactor: 1.0 },
    ...RISK_POINTS.map(({ m, factor }) => ({
      vaultBalance: BigInt(Math.round(balanced * m)),
      priceFactor: factor,
    })),
  ];
}

/** Geometric sweep so the small end gets more points. */
function clipSweep(): number[] {
  const out: number[] = [];
  for (let i = 0; i < CLIP_POINTS; i++) {
    const t = i / (CLIP_POINTS - 1);
    out.push(MIN_CLIP_USD * (MAX_CLIP_USD / MIN_CLIP_USD) ** t);
  }
  return out;
}

/** Token account amount field (u64 LE at offset 64). */
function tokenAmount(data: Buffer): bigint {
  return data.readBigUInt64LE(64);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The public devnet RPC 429s a lot. */
async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await sleep(500 * 2 ** i);
    }
  }
  throw lastErr;
}

/**
 * Quote a swap by simulating it and reading the output ATA's balance delta.
 * Returns amountOut in atoms.
 */
async function quoteSwap(
  conn: Connection,
  pool: Hadron,
  user: PublicKey,
  params: { isX: boolean; amountIn: bigint },
  outAta: PublicKey,
  preOut: bigint,
  blockhash: string
): Promise<bigint> {
  const ix = pool.swap(user, {
    isX: params.isX,
    amountIn: params.amountIn,
    minOut: 0n,
  });

  // replaceRecentBlockhash below means one blockhash can serve the whole sweep
  const msg = new TransactionMessage({
    payerKey: user,
    recentBlockhash: blockhash,
    instructions: [ix],
  }).compileToV0Message();
  const vtx = new VersionedTransaction(msg);

  const sim = await conn.simulateTransaction(vtx, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
    accounts: { addresses: [outAta.toBase58()], encoding: "base64" },
  });

  if (sim.value.err) {
    throw new Error(
      `simulate failed: ${JSON.stringify(sim.value.err)}\n` +
        (sim.value.logs ?? []).join("\n")
    );
  }
  const acct = sim.value.accounts?.[0];
  if (!acct) throw new Error("simulate returned no output account");
  const post = tokenAmount(Buffer.from(acct.data[0], "base64"));
  return post - preOut;
}

interface QuotePoint {
  clipUsd: number;
  askBps: number | null; // taker buys base
  bidBps: number | null; // taker sells base
}

// ============================================================================
// Main
// ============================================================================

(async () => {
  const h = await TestHarness.create();
  if (h.isLocal) {
    throw new Error(
      "This example quotes over RPC and requires devnet.\n" +
        "  Run: NETWORK=devnet WALLET=./wallet.json RPC_URL=https://api.devnet.solana.com npm run integrated"
    );
  }
  const conn = h.getConnection();

  // ---------------------------------------------------------------
  // 1. Mints + pool. The payer plays authority, LP and taker here.
  // ---------------------------------------------------------------
  const mintX = Keypair.generate();
  const mintY = Keypair.generate();
  await h.createMint(mintX, DECIMALS_X);
  await h.createMint(mintY, DECIMALS_Y);

  // on-chain midprice is quote-atoms per base-atom
  const atomMid = MID * 10 ** (DECIMALS_Y - DECIMALS_X);
  const { instructions, poolAddress } = Hadron.initialize(h.payer.publicKey, {
    mintX: mintX.publicKey,
    mintY: mintY.publicKey,
    authority: h.payer.publicKey,
    initialMidpriceQ32: toQ32(atomMid),
    maxPrefabSlots: 3,
    tokenProgramX: TOKEN_PROGRAM_ID,
    tokenProgramY: TOKEN_PROGRAM_ID,
  });

  logHeader("Integrated-mode risk curve — devnet");
  logInfo("Pair:", `X (${DECIMALS_X} dp, base) / Y (${DECIMALS_Y} dp, quote)`);
  logInfo("Mid:", `${MID} Y per X`);
  logInfo("Step 1 — Initialize pool", "");
  let sig = await h.sendIxs(instructions);
  logTx("Initialize", sig);
  logInfo("Pool address:", poolAddress.toBase58());
  logExplorer("View on Solscan:", poolAddress.toBase58());

  const pool = await h.loadPool(poolAddress);

  // Vault ATAs + fee-recipient ATAs (swaps fail without the fee ATAs).
  await h.createAta(pool.addresses.config, mintX.publicKey);
  await h.createAta(pool.addresses.config, mintY.publicKey);
  const feeRecipient = pool.feeConfig!.feeRecipient;
  const feeAtaIxs = Hadron.buildFeeRecipientAtaIxs(
    h.payer.publicKey,
    feeRecipient,
    mintX.publicKey,
    mintY.publicKey
  );
  if (feeAtaIxs.length) {
    sig = await h.sendIxs(feeAtaIxs);
    logTx("Fee-recipient ATAs", sig);
  }

  // ---------------------------------------------------------------
  // 2. Flat price curves; depth comes entirely from the risk curve
  // ---------------------------------------------------------------
  logHeader("Step 2 — Flat price curves (factor 1.0, both sides)");
  // curve endpoints far past anything the sweep will trade
  const flatBidLast = baseToAtoms(1_000_000);
  const flatAskLast = quoteToAtoms(1_000_000_000);
  sig = await h.sendIx(
    pool.setCurve(h.payer.publicKey, {
      side: Side.Bid,
      defaultInterpolation: Interpolation.Linear,
      slot: 0,
      points: [
        { amountIn: 0n, priceFactor: 1.0 },
        { amountIn: flatBidLast, priceFactor: 1.0 },
      ],
    })
  );
  logTx("Price curve (bid — flat)", sig);
  sig = await h.sendIx(
    pool.setCurve(h.payer.publicKey, {
      side: Side.Ask,
      defaultInterpolation: Interpolation.Linear,
      slot: 0,
      points: [
        { amountIn: 0n, priceFactor: 1.0 },
        { amountIn: flatAskLast, priceFactor: 1.0 },
      ],
    })
  );
  logTx("Price curve (ask — flat)", sig);

  // ---------------------------------------------------------------
  // 3. Integrated risk curves
  //    The curve keys on the receiving-side vault: vault_x for the bid,
  //    vault_y for the ask (see hadron-quote's quote.rs). Same shape on
  //    both sides, each in its own vault's units.
  // ---------------------------------------------------------------
  const balancedBaseHuman = TOTAL_VALUE_USD / 2 / MID;
  const balancedQuoteHuman = TOTAL_VALUE_USD / 2;
  const balancedBaseAtoms = baseToAtoms(balancedBaseHuman);
  const balancedQuoteAtoms = quoteToAtoms(balancedQuoteHuman);

  const bidPoints = riskPoints(balancedBaseAtoms);
  const askPoints = riskPoints(balancedQuoteAtoms);

  logHeader("Step 3 — Integrated risk curves (piecewise linear, per-side vault axis)");
  logInfo(
    "Shape:",
    `flat to m=${RISK_POINTS[0].m}, then ` +
      RISK_POINTS.slice(1).map((p) => `${p.factor}@${p.m}×`).join(" → ")
  );
  logInfo("Bid axis (vault_x):", `${balancedBaseHuman.toFixed(3)} X balanced, ${bidPoints.length} points`);
  logInfo("Ask axis (vault_y):", `${balancedQuoteHuman.toLocaleString()} Y balanced, ${askPoints.length} points`);
  for (const [side, points] of [
    [Side.Bid, bidPoints],
    [Side.Ask, askPoints],
  ] as const) {
    sig = await h.sendIx(
      pool.setRiskCurveAbsolute(h.payer.publicKey, {
        side,
        defaultInterpolation: Interpolation.Linear,
        riskMode: RiskMode.Integrated,
        slot: 0,
        points,
      })
    );
    logTx(`Risk curve (${side === Side.Bid ? "bid" : "ask"} — integrated)`, sig);
  }

  // ---------------------------------------------------------------
  // 4. Base spread
  // ---------------------------------------------------------------
  logHeader(`Step 4 — Base spread (${BASE_SPREAD_BPS} bps each side)`);
  sig = await h.sendIx(
    pool.updateBaseSpread(h.payer.publicKey, {
      spreadFactorQ32: spreadBpsToQ32(BASE_SPREAD_BPS),
    })
  );
  logTx(`Base spread → ${BASE_SPREAD_BPS} bps`, sig);

  // ---------------------------------------------------------------
  // 5. Fund the taker + deposit balanced liquidity. Mint 2x the deposit
  //    so the taker keeps enough to back the simulated swaps.
  // ---------------------------------------------------------------
  logHeader("Step 5 — Fund + deposit liquidity");
  const userAtaX = await h.createAta(h.payer.publicKey, mintX.publicKey);
  const userAtaY = await h.createAta(h.payer.publicKey, mintY.publicKey);
  await h.mintTo(mintX.publicKey, userAtaX, balancedBaseAtoms * 2n);
  await h.mintTo(mintY.publicKey, userAtaY, balancedQuoteAtoms * 2n);

  sig = await h.sendIx(
    pool.deposit(h.payer.publicKey, {
      amountX: balancedBaseAtoms,
      amountY: balancedQuoteAtoms,
      expiration: Math.floor(Date.now() / 1000) + 3600,
    })
  );
  logTx(
    `Deposit ${balancedBaseHuman.toFixed(3)} X + ${balancedQuoteHuman.toLocaleString()} Y ($${TOTAL_VALUE_USD.toLocaleString()})`,
    sig
  );

  // ---------------------------------------------------------------
  // 6. Quote sweep
  // ---------------------------------------------------------------
  logHeader("Step 6 — Quote sweep (simulated swaps)");
  const preX = tokenAmount(
    Buffer.from((await conn.getAccountInfo(userAtaX))!.data)
  );
  const preY = tokenAmount(
    Buffer.from((await conn.getAccountInfo(userAtaY))!.data)
  );
  const { blockhash } = await conn.getLatestBlockhash();

  const points: QuotePoint[] = [];
  for (const clipUsd of clipSweep()) {
    // ask: Y in, X out
    let askBps: number | null = null;
    try {
      const inY = quoteToAtoms(clipUsd);
      const outX = await withRetry(() => quoteSwap(
        conn, pool, h.payer.publicKey, { isX: false, amountIn: inY }, userAtaX, preX, blockhash
      ));
      const baseOut = Number(outX) / powX;
      if (baseOut > 0) {
        const effPrice = clipUsd / baseOut;
        askBps = (effPrice / MID - 1) * 10000;
      }
    } catch (e) {
      if (process.env.DEBUG_QUOTE) console.error("ask", clipUsd, (e as Error).message);
    }

    // bid: X in, Y out
    let bidBps: number | null = null;
    try {
      const inX = baseToAtoms(clipUsd / MID);
      const outY = await withRetry(() => quoteSwap(
        conn, pool, h.payer.publicKey, { isX: true, amountIn: inX }, userAtaY, preY, blockhash
      ));
      const quoteOut = Number(outY) / powY;
      const baseIn = clipUsd / MID;
      if (quoteOut > 0 && baseIn > 0) {
        const effPrice = quoteOut / baseIn;
        bidBps = (effPrice / MID - 1) * 10000;
      }
    } catch (e) {
      if (process.env.DEBUG_QUOTE) console.error("bid", clipUsd, (e as Error).message);
    }

    points.push({ clipUsd, askBps, bidBps });
    logInfo(
      `  $${clipUsd.toFixed(0).padStart(3)}`,
      `ask ${askBps == null ? "  —  " : (askBps >= 0 ? "+" : "") + askBps.toFixed(1)} bps` +
        `   bid ${bidBps == null ? "  —  " : (bidBps >= 0 ? "+" : "") + bidBps.toFixed(1)} bps`
    );
    await sleep(150); // rate limits
  }

  // ---------------------------------------------------------------
  // 7. Render chart + save record
  // ---------------------------------------------------------------
  const outputDir = path.resolve(__dirname, "../../output");
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  const htmlPath = path.join(outputDir, "integrated-risk-curve.html");
  fs.writeFileSync(
    htmlPath,
    renderOffsetChart(points, {
      mid: MID,
      spreadBps: BASE_SPREAD_BPS,
      feeBps: FEE_BPS,
    }),
    "utf8"
  );

  const recordPath = path.join(outputDir, "integrated-risk-curve.json");
  fs.writeFileSync(
    recordPath,
    JSON.stringify(
      {
        network: "devnet",
        poolAddress: poolAddress.toBase58(),
        mid: MID,
        decimalsX: DECIMALS_X,
        decimalsY: DECIMALS_Y,
        baseSpreadBps: BASE_SPREAD_BPS,
        feeBps: FEE_BPS,
        totalValueUsd: TOTAL_VALUE_USD,
        riskCurve: { shape: "piecewise-linear", points: RISK_POINTS },
        points,
        createdAt: new Date().toISOString(),
      },
      null,
      2
    )
  );

  logHeader("Done");
  logInfo("Chart:", htmlPath);
  logInfo("Record:", recordPath);
  logExplorer("Pool:", poolAddress.toBase58());
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

// ============================================================================
// HTML chart (Plotly)
// ============================================================================

function renderOffsetChart(
  points: QuotePoint[],
  cfg: { mid: number; spreadBps: number; feeBps: number }
): string {
  const clip = points.map((p) => p.clipUsd);
  const ask = points.map((p) => p.askBps);
  const bid = points.map((p) => p.bidBps);
  const maxClip = Math.max(...clip);

  // anchor the end labels on the last real quote
  const lastAsk = [...points].reverse().find((p) => p.askBps != null);
  const lastBid = [...points].reverse().find((p) => p.bidBps != null);
  const floorBps = cfg.spreadBps + cfg.feeBps;

  const ASK = "#b5451f";
  const BID = "#2f6fe0";

  const data = { clip, ask, bid };

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Integrated risk curve — execution offset vs clip size</title>
  <script src="https://cdn.plot.ly/plotly-2.27.0.min.js" integrity="sha384-Hl48Kq2HifOWdXEjMsKo6qxqvRLTYqIGbvlENBmkHAxZKIGCXv43H6W1jA671RzC" crossorigin="anonymous"><\/script>
  <style>
    :root {
      --ask: ${ASK};
      --bid: ${BID};
      --ink: #1f2430;
      --muted: #6b7280;
      --hair: #e6e8ec;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; background: #f2f3f5; color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, system-ui, sans-serif;
      -webkit-font-smoothing: antialiased; padding: 28px 20px;
    }
    .card {
      max-width: 900px; margin: 0 auto; background: #fff;
      border: 1px solid var(--hair); border-radius: 14px;
      padding: 26px 30px 20px; box-shadow: 0 1px 2px rgba(16,24,40,0.04);
    }
    h1 { font-size: 20px; font-weight: 700; letter-spacing: -0.01em; margin: 0 0 8px; }
    .sub { font-size: 14px; line-height: 1.55; color: var(--muted); margin: 0 0 14px; max-width: 640px; }
    code { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 0.94em; }
    .legend { display: flex; gap: 22px; font-family: ui-monospace, "SF Mono", Menlo, monospace;
      font-size: 13px; color: var(--muted); margin-bottom: 4px; }
    .legend .k { display: inline-flex; align-items: center; gap: 8px; }
    .legend .swatch { width: 22px; height: 3px; border-radius: 2px; display: inline-block; }
    #chart { width: 100%; height: 520px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Depth / price chart — execution offset vs clip size</h1>
    <p class="sub">Offset from fair mid ($${cfg.mid.toFixed(2)}) a taker realizes, fee included.
      Every marker is a real <code>hadron.so</code> devnet quote. Positive = taker pays above
      mid (ask); negative = receives below (bid).</p>
    <div class="legend">
      <span class="k"><span class="swatch" style="background:var(--ask)"></span>ask · taker buys base</span>
      <span class="k"><span class="swatch" style="background:var(--bid)"></span>bid · taker sells base</span>
    </div>
    <div id="chart"></div>
  </div>
  <script>
    const D = ${JSON.stringify(data)};
    const ASK = ${JSON.stringify(ASK)};
    const BID = ${JSON.stringify(BID)};
    const maxClip = ${maxClip};
    const floorBps = ${floorBps};
    const endAsk = ${JSON.stringify(lastAsk ? { x: lastAsk.clipUsd, y: lastAsk.askBps } : null)};
    const endBid = ${JSON.stringify(lastBid ? { x: lastBid.clipUsd, y: lastBid.bidBps } : null)};

    const traces = [
      { x: D.clip, y: D.ask, mode: 'lines+markers', name: 'ask',
        line: { color: ASK, width: 2.5 }, marker: { color: ASK, size: 6 },
        connectgaps: true, hovertemplate: '$%{x:.0f} · +%{y:.1f} bps<extra>ask</extra>' },
      { x: D.clip, y: D.bid, mode: 'lines+markers', name: 'bid',
        line: { color: BID, width: 2.5 }, marker: { color: BID, size: 6 },
        connectgaps: true, hovertemplate: '$%{x:.0f} · %{y:.1f} bps<extra>bid</extra>' }
    ];

    const annotations = [
      { x: maxClip * 0.05, y: floorBps + 6, xref: 'x', yref: 'y',
        text: '≈' + ${cfg.spreadBps} + ' bps spread + ' + ${cfg.feeBps} + ' bps fee',
        showarrow: false, xanchor: 'left',
        font: { family: 'ui-monospace, Menlo, monospace', size: 12.5, color: '#8a5a3c' } }
    ];
    if (endAsk) annotations.push({ x: endAsk.x, y: endAsk.y, text: 'ASK (taker buys)',
      showarrow: false, xanchor: 'left', xshift: 12, yshift: 2,
      font: { size: 13, color: ASK }, align: 'left' });
    if (endBid) annotations.push({ x: endBid.x, y: endBid.y, text: 'BID (taker sells)',
      showarrow: false, xanchor: 'left', xshift: 12, yshift: -2,
      font: { size: 13, color: BID }, align: 'left' });

    const layout = {
      paper_bgcolor: '#fff', plot_bgcolor: '#fff',
      font: { color: '#1f2430', family: '-apple-system, Segoe UI, Inter, sans-serif' },
      margin: { l: 64, r: 150, t: 14, b: 56 },
      showlegend: false,
      xaxis: {
        title: { text: 'clip size — USD notional taken', font: { size: 13, color: '#6b7280' } },
        range: [-maxClip * 0.02, maxClip * 1.04],
        tickprefix: '$', gridcolor: '#eef0f3', zeroline: false,
        linecolor: '#d7dae0', ticks: 'outside', tickcolor: '#d7dae0', tickfont: { size: 12 }
      },
      yaxis: {
        title: { text: 'execution offset from mid (bps)', font: { size: 13, color: '#6b7280' } },
        gridcolor: '#eef0f3', zeroline: false,
        tickprefix: '', ticksuffix: '', tickfont: { size: 12 },
        tickformat: '+d', linecolor: '#d7dae0', ticks: 'outside', tickcolor: '#d7dae0'
      },
      shapes: [
        { type: 'line', xref: 'paper', x0: 0, x1: 1, yref: 'y', y0: 0, y1: 0,
          line: { color: '#9aa4af', width: 1.5 } }
      ],
      annotations
    };

    Plotly.newPlot('chart', traces, layout, { displayModeBar: false, responsive: true });
  <\/script>
</body>
</html>`;
}
