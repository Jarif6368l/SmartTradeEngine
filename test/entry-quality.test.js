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


test("Unified strategy profile uses 4H context, 1H confirmation and 15m execution", () => {
  const ModeAnalysisEngine = loadBrowserClass("mode-engine.js", "ModeAnalysisEngine");
  const profile = new ModeAnalysisEngine().getProfile("unified");
  assert.equal(profile.key, "unified");
  assert.equal(profile.execution, "15m");
  assert.equal(profile.context, "1H");
  assert.equal(profile.higher, "4H");
});

test("Unified MTF weighting prioritizes 4H, then 1H, then 15m", () => {
  const MultiTimeframeEngine = loadBrowserClass("mtf.js", "MultiTimeframeEngine");
  const engine = new MultiTimeframeEngine();
  const weights = [];
  engine.addFrameScore = (_r, frame, weight) => weights.push([frame.timeframe, weight]);
  engine.calculateWeightedScores({
    mode: "unified",
    bullishScore: 0,
    bearishScore: 0,
    daily: { timeframe: "1D" },
    fourHour: { timeframe: "4H" },
    oneHour: { timeframe: "1H" },
    fifteenMinute: { timeframe: "15m" }
  });
  assert.deepEqual(weights, [["4H", 4], ["1H", 3], ["15m", 2]]);
});

test("Unified MTF execution requires 4H, 1H and 15m directional confirmation", () => {
  const MultiTimeframeEngine = loadBrowserClass("mtf.js", "MultiTimeframeEngine");
  const engine = new MultiTimeframeEngine();
  const frame = (structure, momentum = "BULLISH MOMENTUM") => ({
    structure,
    momentum,
    structureEvent: "BULLISH BOS"
  });
  const analysis = {
    mode: "unified",
    fourHour: frame("BULLISH"),
    oneHour: frame("BULLISH"),
    fifteenMinute: frame("BULLISH")
  };
  engine.determineExecutionState(analysis);
  assert.equal(analysis.executionState, "BULLISH CONDITIONS ALIGNED");

  analysis.fifteenMinute = frame("BEARISH", "BEARISH MOMENTUM");
  engine.determineExecutionState(analysis);
  assert.equal(analysis.executionState, "WAIT — 15m STRUCTURE NOT BULLISH");
});


test("Unified ModeAnalysisEngine uses the intraday safety gates with 15m execution", () => {
  const ModeAnalysisEngine = loadBrowserClass("mode-engine.js", "ModeAnalysisEngine");
  const engine = new ModeAnalysisEngine();
  engine.frame = candles => ({ candles, structure: {}, priceAction: {}, smc: {} });
  engine.analyzeUnified = result => {
    result.decision = "TRADE-CANDIDATE";
    result.reason = "Unified strategy candidate";
    result.executionFrame = result.m15;
  };
  engine.buildTradePlan = () => ({
    active: true,
    status: "TRADE-CANDIDATE",
    reason: ""
  });

  const result = engine.analyze(
    { d1: [], h4: [], h1: [], m15: [] },
    "unified"
  );

  assert.equal(result.profile.key, "unified");
  assert.equal(result.executionFrame, result.m15);
  assert.match(result.reason, /Unified strategy/);
});

test("Unified risk context never falls back to 15m when 4H bias is unresolved", () => {
  const RiskEngine = loadBrowserClass("risk.js", "RiskEngine");
  const engine = new RiskEngine();
  const risk = { directionalContext: "UNSET" };

  engine.determineDirectionalContext(
    { trend: "BULLISH" },
    {
      mode: "unified",
      executionState: "WAIT — 4H BIAS NOT DIRECTIONAL",
      fourHour: { structure: "SIDEWAYS / MIXED" },
      oneHour: { structure: "BULLISH" }
    },
    risk
  );

  assert.equal(risk.directionalContext, "NEUTRAL / CONFLICTED");
});
