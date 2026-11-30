const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadBrowserClass(file, className) {
  const source = fs.readFileSync(path.join(__dirname, "..", "public", file), "utf8");
  const context = { window: {} };
  vm.runInNewContext(source, context, { filename: file });
  return context.window[className];
}

test("entry location blocks longs in Premium and shorts in Discount", () => {
  const ModeAnalysisEngine = loadBrowserClass("mode-engine.js", "ModeAnalysisEngine");
  const engine = new ModeAnalysisEngine();

  const allows = (bias, premiumDiscount) => engine.entryLocationAllows({
    bias,
    executionFrame: { smc: { premiumDiscount } },
    reason: "",
    nextCondition: ""
  });

  assert.equal(allows("BULLISH", "PREMIUM"), false);
  assert.equal(allows("BEARISH", "DISCOUNT"), false);
  assert.equal(allows("BULLISH", "DISCOUNT"), true);
  assert.equal(allows("BEARISH", "PREMIUM"), true);
  assert.equal(allows("BULLISH", "EQUILIBRIUM"), true);
  assert.equal(allows("BEARISH", "UNKNOWN"), false);
});

test("missing liquidity sweep lowers setup quality and records a warning", () => {
  const RiskEngine = loadBrowserClass("risk.js", "RiskEngine");
  const engine = new RiskEngine();

  const base = {
    directionalContext: "BEARISH",
    riskReward: 2,
    volatility: "LOW"
  };
  const structure = { trend: "BEARISH" };
  const priceAction = { momentum: "BEARISH MOMENTUM" };
  const mtf = { confidence: "STRONG" };
  const alignedSmc = {
    bullishScore: 0,
    bearishScore: 5,
    confluenceGrade: "STRONG",
    premiumDiscount: "PREMIUM",
    liquiditySweep: "BUY-SIDE LIQUIDITY SWEEP"
  };

  const confirmed = { ...base };
  engine.calculateSetupQuality(
    structure,
    priceAction,
    alignedSmc,
    mtf,
    confirmed
  );

  const noSweep = { ...base };
  engine.calculateSetupQuality(
    structure,
    priceAction,
    { ...alignedSmc, liquiditySweep: "NO CONFIRMED SWEEP" },
    mtf,
    noSweep
  );

  assert.equal(confirmed.setupQuality - noSweep.setupQuality, 12);
  assert.ok(noSweep.qualityWarnings.includes("No confirmed liquidity sweep"));
});


test("RiskEngine explains when a nearby resistance blocks the minimum 1.5R target", () => {
  const RiskEngine = loadBrowserClass("risk.js", "RiskEngine");
  const engine = new RiskEngine();
  const r = {
    directionalContext: "BULLISH",
    entryReference: 100,
    stopLoss: 90,
    currentPrice: 100,
    riskDistance: 10,
    atr: 2,
    target1: 104,
    target2: NaN,
    rr1: 0.4,
    rr2: NaN,
    riskReward: 0.4,
    targetLogic: "Nearest resistance caps upside before 1.5R",
    setupQuality: 90,
    decision: "TRADE-CANDIDATE",
    entryStatus: "VALID TRADE CANDIDATE",
    reason: ""
  };
  engine.determineDecision({ executionState: "BULLISH CONDITIONS ALIGNED" }, r);
  assert.equal(r.decision, "SKIP");
  assert.match(r.reason, /Nearest resistance is inside the minimum 1.5R target/);
});

test("RiskEngine explains when a nearby support blocks the minimum 1.5R target", () => {
  const RiskEngine = loadBrowserClass("risk.js", "RiskEngine");
  const engine = new RiskEngine();
  const r = {
    directionalContext: "BEARISH",
    entryReference: 100,
    stopLoss: 110,
    currentPrice: 100,
    riskDistance: 10,
    atr: 2,
    target1: 96,
    target2: NaN,
    rr1: 0.4,
    rr2: NaN,
    riskReward: 0.4,
    targetLogic: "Nearest support caps downside before 1.5R",
    setupQuality: 90,
    decision: "TRADE-CANDIDATE",
    entryStatus: "VALID TRADE CANDIDATE",
    reason: ""
  };
  engine.determineDecision({ executionState: "BEARISH CONDITIONS ALIGNED" }, r);
  assert.equal(r.decision, "SKIP");
  assert.match(r.reason, /Nearest support is inside the minimum 1.5R target/);
});
