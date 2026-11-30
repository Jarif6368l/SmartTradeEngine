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
