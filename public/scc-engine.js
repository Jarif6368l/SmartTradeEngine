/*
 * Smart Candle Concepts (SCC) — central analysis orchestrator.
 *
 * Existing calculation modules remain internal helpers. SCC is the single
 * orchestration/decision pipeline. This wrapper intentionally preserves the
 * current Unified strategy rules; user-defined SCC candle rules are not
 * activated until they are explicitly specified and tested.
 */
class SCCEngine {
  analyze({ frames, selectedStyle, selectedCandles }) {
    if (!frames || !Array.isArray(selectedCandles) || selectedCandles.length < 10) {
      throw new Error("SCC: insufficient valid market candles");
    }

    const { d1, h4, h1, m15 } = frames;
    for (const [name, candles] of Object.entries({ d1, h4, h1, m15 })) {
      if (!Array.isArray(candles) || candles.length < 10) {
        throw new Error("SCC: insufficient " + name + " timeframe candles");
      }
    }

    const mtf = new MultiTimeframeEngine().analyze(
      d1, h4, h1, m15, selectedStyle
    );

    const styleAnalysis = new ModeAnalysisEngine().analyze(
      { d1, h4, h1, m15 }, selectedStyle
    );

    const structure = new MarketStructureEngine().analyze(selectedCandles);
    const priceAction = new PriceActionEngine().analyze(selectedCandles, structure);

    const executionCandles = selectedStyle === "swing" ? h1 : m15;
    const executionTimeframe = selectedStyle === "swing" ? "1H" : "15m";
    const executionStructure = new MarketStructureEngine().analyze(executionCandles);
    const executionPriceAction = new PriceActionEngine().analyze(
      executionCandles, executionStructure
    );

    const risk = new RiskEngine().analyze(
      executionCandles,
      executionStructure,
      executionPriceAction,
      null,
      mtf
    );
    risk.executionTimeframe = executionTimeframe;

    const reasoning = new ReasoningEngine().analyze(
      executionStructure,
      executionPriceAction,
      null,
      mtf,
      risk
    );

    return {
      engine: "SCC",
      version: 1,
      mtf,
      styleAnalysis,
      structure,
      priceAction,
      executionCandles,
      executionTimeframe,
      executionStructure,
      executionPriceAction,
      risk,
      reasoning
    };
  }
}
