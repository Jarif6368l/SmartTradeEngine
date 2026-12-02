"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function load(path, exportName) {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path, "utf8"), context);
  return context.window[exportName];
}

const ModeAnalysisEngine = load("public/mode-engine.js", "ModeAnalysisEngine");
const MultiTimeframeEngine = load("public/mtf.js", "MultiTimeframeEngine");

function frame(trend, momentum = trend, overrides = {}) {
  const bullish = trend === "BULLISH";
  return {
    structure: { trend, structure: trend, structureEvent: "NO NEW BREAK" },
    priceAction: {
      momentum,
      candleDirection: trend,
      bodyPercent: 55,
      upperWickPercent: bullish ? 15 : 20,
      lowerWickPercent: bullish ? 20 : 15,
      breakout: "NO ACTIVE BREAKOUT",
      ...overrides.priceAction
    },
    smc: {
      premiumDiscount: "EQUILIBRIUM",
      confluenceGrade: "MEDIUM",
      bullishScore: bullish ? 6 : 1,
      bearishScore: bullish ? 1 : 6,
      ...overrides.smc
    },
    momentum,
    bullishEvidence: 5,
    bearishEvidence: 1,
    quality: "HIGH"
  };
}

test("Unified mode profile fixes 4H context, 1H confirmation and 15m execution", () => {
  const profile = new ModeAnalysisEngine().getProfile("unified");
  assert.equal(profile.higher, "4H");
  assert.equal(profile.context, "1H");
  assert.equal(profile.execution, "15m");
});

test("Unified mode ignores opposing Daily trend when 4H, 1H and 15m align", () => {
  const engine = new ModeAnalysisEngine();
  engine.entryLocationAllows = () => true;
  engine.momentumConfirms = () => true;
  const result = {
    daily: frame("BEARISH"),
    h4: frame("BULLISH"),
    h1: frame("BULLISH"),
    m15: frame("BULLISH"),
    bias: "NEUTRAL",
    decision: "WAIT",
    reason: "initial",
    nextCondition: "",
    executionFrame: null
  };

  engine.analyzeUnified(result);
  assert.equal(result.bias, "BULLISH");
  assert.equal(result.executionFrame, result.m15);
  assert.equal(result.decision, "TRADE-CANDIDATE");
});

test("Unified mode blocks when 1H does not confirm the 4H direction", () => {
  const engine = new ModeAnalysisEngine();
  const result = {
    daily: frame("BULLISH"),
    h4: frame("BULLISH"),
    h1: frame("BEARISH"),
    m15: frame("BULLISH"),
    decision: "WAIT",
    reason: "",
    nextCondition: ""
  };
  engine.analyzeUnified(result);
  assert.equal(result.decision, "WAIT");
  assert.match(result.reason, /1H structure is not aligned/i);
});

test("Unified MTF bias and execution use 4H, 1H and 15m, not Daily", () => {
  const engine = new MultiTimeframeEngine();
  const r = {
    mode: "unified",
    daily: { structure: "BEARISH", bullishEvidence: 0, bearishEvidence: 9 },
    fourHour: { structure: "BULLISH", bullishEvidence: 8, bearishEvidence: 0 },
    oneHour: { structure: "BULLISH", bullishEvidence: 7, bearishEvidence: 0 },
    fifteenMinute: { structure: "BULLISH", momentum: "BULLISH", bullishEvidence: 6, bearishEvidence: 0 },
    higherTimeframeBias: "",
    alignment: "",
    lowerTimeframeState: "",
    executionState: ""
  };

  engine.determineHigherTimeframeBias(r);
  engine.determineLowerTimeframeState(r);
  engine.determineAlignment(r);
  engine.determineExecutionState(r);

  assert.match(r.higherTimeframeBias, /BULLISH.*4H PRIMARY DIRECTION/);
  assert.match(r.alignment, /4H \/ 1H \/ 15M BULLISH ALIGNMENT/);
  assert.equal(r.executionState, "BULLISH CONDITIONS ALIGNED");
});

test("Unified MTF blocks when 1H or 15m confirmation is missing", () => {
  const engine = new MultiTimeframeEngine();
  const r = {
    mode: "unified",
    fourHour: { structure: "BULLISH" },
    oneHour: { structure: "BEARISH" },
    fifteenMinute: { structure: "BULLISH", momentum: "BULLISH" },
    executionState: ""
  };
  engine.determineExecutionState(r);
  assert.equal(r.executionState, "WAIT — 1H STRUCTURE NOT BULLISH");

  r.oneHour.structure = "BULLISH";
  r.fifteenMinute.structure = "BEARISH";
  engine.determineExecutionState(r);
  assert.equal(r.executionState, "WAIT — 15m STRUCTURE NOT BULLISH");
});


test("Unified blocks weak execution candles", () => {
  const engine = new ModeAnalysisEngine();
  engine.entryLocationAllows = () => true;
  engine.momentumConfirms = () => true;
  const result = {
    daily: frame("BEARISH"),
    h4: frame("BULLISH"),
    h1: frame("BULLISH"),
    m15: frame("BULLISH", "BULLISH MOMENTUM", {
      priceAction: { bodyPercent: 20 }
    }),
    bias: "NEUTRAL", decision: "WAIT", reason: "", nextCondition: ""
  };
  engine.analyzeUnified(result);
  assert.equal(result.decision, "WAIT");
  assert.match(result.reason, /candle body is too weak/i);
});

test("Unified blocks strong wick rejection against the trade direction", () => {
  const engine = new ModeAnalysisEngine();
  engine.entryLocationAllows = () => true;
  engine.momentumConfirms = () => true;
  const result = {
    daily: frame("BEARISH"),
    h4: frame("BULLISH"),
    h1: frame("BULLISH"),
    m15: frame("BULLISH", "BULLISH MOMENTUM", {
      priceAction: { upperWickPercent: 60 }
    }),
    bias: "NEUTRAL", decision: "WAIT", reason: "", nextCondition: ""
  };
  engine.analyzeUnified(result);
  assert.equal(result.decision, "WAIT");
  assert.match(result.reason, /strong rejection/i);
});

test("Unified blocks weak or opposing SMC confluence", () => {
  const engine = new ModeAnalysisEngine();
  engine.entryLocationAllows = () => true;
  engine.momentumConfirms = () => true;
  const result = {
    daily: frame("BEARISH"),
    h4: frame("BULLISH"),
    h1: frame("BULLISH"),
    m15: frame("BULLISH", "BULLISH MOMENTUM", {
      smc: { confluenceGrade: "WEAK", bullishScore: 2, bearishScore: 1 }
    }),
    bias: "NEUTRAL", decision: "WAIT", reason: "", nextCondition: ""
  };
  engine.analyzeUnified(result);
  assert.equal(result.decision, "WAIT");
  assert.match(result.reason, /SMC confluence is weak/i);
});

test("Unified blocks failed or weak breakouts", () => {
  const engine = new ModeAnalysisEngine();
  engine.entryLocationAllows = () => true;
  engine.momentumConfirms = () => true;
  const result = {
    daily: frame("BEARISH"),
    h4: frame("BULLISH"),
    h1: frame("BULLISH"),
    m15: frame("BULLISH", "BULLISH MOMENTUM", {
      priceAction: { breakout: "POSSIBLE BULL TRAP / FAILED UPSIDE BREAK" }
    }),
    bias: "NEUTRAL", decision: "WAIT", reason: "", nextCondition: ""
  };
  engine.analyzeUnified(result);
  assert.equal(result.decision, "WAIT");
  assert.match(result.reason, /breakout confirmation failed/i);
});

test("Unified accepts a decisive candle with aligned medium SMC confluence", () => {
  const engine = new ModeAnalysisEngine();
  engine.entryLocationAllows = () => true;
  engine.momentumConfirms = () => true;
  const result = {
    daily: frame("BEARISH"),
    h4: frame("BULLISH"),
    h1: frame("BULLISH"),
    m15: frame("BULLISH"),
    bias: "NEUTRAL", decision: "WAIT", reason: "", nextCondition: ""
  };
  engine.analyzeUnified(result);
  assert.equal(result.decision, "TRADE-CANDIDATE");
});
