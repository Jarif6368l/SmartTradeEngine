require("dotenv").config();
const { downloadFromCloud, uploadToCloud } = require("./cloud-sync");

// === PROJECT VERSION (Identity Card) ===
let VERSION_INFO = { project: "SmartTradeEngine", version: "unknown", signature: "unknown", buildDate: "unknown" };
try { VERSION_INFO = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "version.json"), "utf8")); } catch (e) {}

// Auto-read latest git commit
try {
  const { execSync } = require("child_process");
  const commitHash = execSync("git rev-parse --short HEAD", { cwd: __dirname }).toString().trim();
  const commitCount = execSync("git rev-list --count HEAD", { cwd: __dirname }).toString().trim();
  VERSION_INFO.liveCommit = commitHash;
  VERSION_INFO.buildNumber = commitCount;
} catch (e) {
  VERSION_INFO.liveCommit = "no-git";
}

console.log("");
console.log("╔═══════════════════════════════════════════════╗");
console.log("║  🚀 " + (VERSION_INFO.project || "SmartTradeEngine"));
console.log("║  📦 Version:    " + VERSION_INFO.version);
console.log("║  🏷️  Signature:  " + VERSION_INFO.signature);
console.log("║  📅 Build Date: " + VERSION_INFO.buildDate);
console.log("║  🔄 Live Commit: " + VERSION_INFO.liveCommit + " (Build #" + (VERSION_INFO.buildNumber || "0") + ")");
console.log("╚═══════════════════════════════════════════════╝");
console.log("");

const {
  WebSocketServer,
  WebSocket
} = require("ws");

const express =
  require("express");

const path =
  require("path");

const fs =
  require("fs");

const {
  listSignalHistory,
  getSignalHistoryStats,
  exportSignalHistory
} = require("./signal-history");
let historyRestoreComplete = false;

function requirePrivateHistoryApiAuth(req, res, next) {
  if (!historyRestoreComplete) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(503).json({
      ok: false,
      error: "Signal history restore is not complete"
    });
  }
  return next();
}


const app =
  express();

// Render terminates TLS at its proxy; trust the single proxy hop for client IPs.
app.set("trust proxy", 1);

const PORT =
  process.env.PORT ||
  3000;


const HOST =
  String(
    process.env.HOST ||
    "0.0.0.0"
  ).trim() ||
  "0.0.0.0";

const CACHE_TTL =
  10 * 60 * 1000;

const marketCache =
  new Map();

// Coalesce identical concurrent Twelve Data candle requests to avoid wasting credits.
const twelveDataCandleInFlight = new Map();

async function runSingleFlight(map, key, task) {
  const existing = map.get(key);
  if (existing) return existing;

  const pending = Promise.resolve().then(task);
  map.set(key, pending);
  try {
    return await pending;
  } finally {
    if (map.get(key) === pending) map.delete(key);
  }
}

const API_RATE_WINDOW_MS =
  60 * 1000;

const API_RATE_MAX =
  120;

const MAX_RATE_CLIENTS =
  500;

const apiRateState =
  new Map();


function validateMarketInput(
  symbol,
  exchange = ""
) {

  const cleanSymbol =
    String(symbol || "")
      .trim()
      .toUpperCase();

  let cleanExchange =
    String(exchange || "")
      .trim()
      .toUpperCase();


  if (
    cleanExchange ===
      "COINBASE"
  ) {

    cleanExchange =
      "COINBASE PRO";
  }


  if (
    !cleanSymbol ||
    cleanSymbol.length > 40 ||
    !/^[A-Z0-9._:/^-]+$/.test(
      cleanSymbol
    )
  ) {

    throw new Error(
      "Invalid symbol"
    );
  }


  if (
    cleanExchange.length > 40 ||
    (
      cleanExchange &&
      !/^[A-Z0-9._ -]+$/.test(
        cleanExchange
      )
    )
  ) {

    throw new Error(
      "Invalid exchange"
    );
  }


  return {
    symbol:
      cleanSymbol,

    exchange:
      cleanExchange
  };
}


function apiRateLimiter(
  req,
  res,
  next
) {

  const now =
    Date.now();

  const key =
    String(
      req.ip ||
      req.socket
        ?.remoteAddress ||
      "unknown"
    );


  let state =
    apiRateState.get(
      key
    );


  if (
    !state ||
    now -
      state.windowStart >=
      API_RATE_WINDOW_MS
  ) {

    state = {
      windowStart:
        now,

      count:
        0
    };
  }


  state.count++;


  apiRateState.delete(
    key
  );

  apiRateState.set(
    key,
    state
  );


  while (
    apiRateState.size >
      MAX_RATE_CLIENTS
  ) {

    const oldestKey =
      apiRateState.keys()
        .next()
        .value;

    if (
      oldestKey ===
        undefined
    ) {
      break;
    }

    apiRateState.delete(
      oldestKey
    );
  }


  if (
    state.count >
      API_RATE_MAX
  ) {

    const retryAfter =
      Math.max(
        1,
        Math.ceil(
          (
            state.windowStart +
            API_RATE_WINDOW_MS -
            now
          ) /
          1000
        )
      );


    res.set(
      "Retry-After",
      String(
        retryAfter
      )
    );


    return res
      .status(429)
      .json({
        ok: false,

        error:
          "Too many API requests. Please retry shortly."
      });
  }


  next();
}


const INTERVAL_MS = {
  "15min":
    15 * 60 * 1000,

  "1h":
    60 * 60 * 1000,

  "4h":
    4 * 60 * 60 * 1000,

  "1day":
    24 * 60 * 60 * 1000
};


const CACHE_CLOSE_GRACE =
  5000;

const MAX_MARKET_CACHE_ENTRIES =
  120;

const MAX_CURRENT_CANDLE_CACHE_ENTRIES =
  120;


function cacheExpiryForInterval(
  interval,
  savedAt = Date.now()
) {

  const duration =
    INTERVAL_MS[
      interval
    ];

  if (!duration) {

    return (
      savedAt +
      CACHE_TTL
    );
  }


  /*
   * Never keep a closed-candle response
   * beyond the next candle close.
   * A small grace period lets the data
   * provider publish the newly closed bar.
   */
  const nextClose =
    (
      Math.floor(
        savedAt /
        duration
      ) + 1
    ) *
      duration +
    CACHE_CLOSE_GRACE;


  return Math.min(
    savedAt +
      CACHE_TTL,
    nextClose
  );
}


function setBoundedCache(
  cache,
  key,
  value,
  maxEntries
) {

  if (
    cache.has(
      key
    )
  ) {

    cache.delete(
      key
    );
  }


  cache.set(
    key,
    value
  );


  while (
    cache.size >
      maxEntries
  ) {

    const oldestKey =
      cache.keys()
        .next()
        .value;

    if (
      oldestKey ===
        undefined
    ) {
      break;
    }

    cache.delete(
      oldestKey
    );
  }
}

app.use(
  express.json({
    limit:
      "32kb"
  })
);


app.use(
  "/api",
  apiRateLimiter
);

app.get("/api/version", (req, res) => res.json({ ok: true, ...VERSION_INFO }));

app.get("/", (req, res) => {
  res.redirect("/report.html");
});

app.use(
  express.static(
    path.join(
      __dirname,
      "public"
    ),
    {
      setHeaders:
        (
          res,
          filePath
        ) => {

          if (
            /\.(?:html|js|css)$/i.test(
              filePath
            )
          ) {

            res.setHeader(
              "Cache-Control",
              "no-store, no-cache, must-revalidate"
            );

            res.setHeader(
              "Pragma",
              "no-cache"
            );
          }
        }
    }
  )
);



/* === UPSTOX TOKEN STORAGE === */

const UPSTOX_TOKEN_FILE =
  path.join(
    __dirname,
    ".upstox-token.json"
  );


function loadUpstoxToken() {

  try {

    if (
      !fs.existsSync(
        UPSTOX_TOKEN_FILE
      )
    ) {
      return;
    }

    const data =
      JSON.parse(
        fs.readFileSync(
          UPSTOX_TOKEN_FILE,
          "utf8"
        )
      );

    const token =
      String(
        data.access_token ||
        ""
      ).trim();

    if (token) {

      process.env.UPSTOX_ACCESS_TOKEN =
        token;

      console.log(
        "[Upstox] Saved token loaded"
      );
    }

  } catch (error) {

    console.error(
      "[Upstox] Saved token load failed:",
      error?.message || error
    );
  }
}


function saveUpstoxToken(
  token
) {

  const cleanToken =
    String(
      token || ""
    ).trim();

  if (!cleanToken) {

    throw new Error(
      "Cannot save empty Upstox token"
    );
  }

  const tempFile =
    UPSTOX_TOKEN_FILE +
    ".tmp";

  fs.writeFileSync(
    tempFile,
    JSON.stringify({
      access_token:
        cleanToken,
      saved_at:
        new Date()
          .toISOString()
    }),
    {
      encoding:
        "utf8",
      mode:
        0o600
    }
  );

  fs.renameSync(
    tempFile,
    UPSTOX_TOKEN_FILE
  );
}


loadUpstoxToken();


/* === UPSTOX OAUTH === */

app.get(
  "/api/upstox/login",
  (req, res) => {

    const clientId =
      String(
        process.env.UPSTOX_API_KEY || ""
      ).trim();

    const redirectUri =
      String(
        process.env.UPSTOX_REDIRECT_URI || ""
      ).trim();

    if (
      !clientId ||
      !redirectUri
    ) {

      return res
        .status(503)
        .json({
          ok: false,
          error:
            "Upstox API key or redirect URI is not configured"
        });
    }

    const params =
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri
      });

    res.redirect(
      "https://api.upstox.com/v2/login/authorization/dialog?" +
      params.toString()
    );
  }
);


app.get(
  "/api/upstox/callback",
  async (req, res) => {

    try {

      const code =
        String(
          req.query.code || ""
        ).trim();

      if (!code) {
        return res
          .status(400)
          .send(
            "Upstox authorization code missing."
          );
      }

      const clientId =
        String(
          process.env.UPSTOX_API_KEY || ""
        ).trim();

      const clientSecret =
        String(
          process.env.UPSTOX_API_SECRET || ""
        ).trim();

      const redirectUri =
        String(
          process.env.UPSTOX_REDIRECT_URI || ""
        ).trim();

      if (
        !clientId ||
        !clientSecret ||
        !redirectUri
      ) {

        return res
          .status(503)
          .send(
            "Upstox server configuration incomplete."
          );
      }

      const body =
        new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type:
            "authorization_code"
        });

      const response =
        await fetch(
          "https://api.upstox.com/v2/login/authorization/token",
          {
            method: "POST",
            headers: {
              accept:
                "application/json",
              "Content-Type":
                "application/x-www-form-urlencoded"
            },
            body
          }
        );

      const data =
        await response.json();

      if (
        !response.ok ||
        !data.access_token
      ) {

        console.error(
          "[Upstox OAuth] Token exchange failed:",
          response.status,
          data?.errors ||
          data?.status ||
          "unknown error"
        );

        return res
          .status(502)
          .send(
            "Upstox connection failed. Check server logs."
          );
      }

      /*
       * Keep token server-side only.
       * Never expose it to browser.
       */
      process.env.UPSTOX_ACCESS_TOKEN =
        data.access_token;

      saveUpstoxToken(
        data.access_token
      );

      console.log(
        "[Upstox OAuth] Connected successfully"
      );

      res.redirect(
        "/report.html?upstox=connected"
      );

    } catch (error) {

      console.error(
        "[Upstox OAuth]",
        error?.message || error
      );

      res
        .status(500)
        .send(
          "Upstox connection error."
        );
    }
  }
);

app.get(
  "/api/status",
  (req, res) => {

    res.json({
      ok: true,

      apiConfigured:
        Boolean(
          process.env
            .TWELVE_DATA_API_KEY
        ),

      upstoxConfigured:
        Boolean(
          process.env
            .UPSTOX_ACCESS_TOKEN
        ),      cacheMinutes: 10
    });
  }
);



/* === UPSTOX INSTRUMENT RESOLVER === */

const upstoxInstrumentCache =
  new Map();


async function resolveUpstoxInstrument(
  symbol,
  exchange = "NSE"
) {

  const validated =
    validateMarketInput(
      symbol,
      exchange
    );

  const cleanSymbol =
    validated.symbol;

  const cleanExchange =
    validated.exchange ||
    "NSE";

  if (
    cleanExchange !== "NSE" &&
    cleanExchange !== "BSE"
  ) {

    throw new Error(
      "Upstox supports NSE/BSE stocks here"
    );
  }

  const cacheKey =
    cleanExchange +
    "|" +
    cleanSymbol;

  const cached =
    upstoxInstrumentCache.get(
      cacheKey
    );

  if (cached) {
    return cached;
  }

  const token =
    String(
      process.env
        .UPSTOX_ACCESS_TOKEN ||
      ""
    ).trim();

  if (!token) {

    throw new Error(
      "Upstox is not authorized"
    );
  }

  const params =
    new URLSearchParams({
      query:
        cleanSymbol,
      exchanges:
        cleanExchange,
      segments:
        "EQ",
      page_number:
        "1",
      records:
        "30"
    });

  const response =
    await fetch(
      "https://api.upstox.com/v2/instruments/search?" +
        params.toString(),
      {
        headers: {
          Accept:
            "application/json",
          Authorization:
            "Bearer " + token
        }
      }
    );

  let data;

  try {

    data =
      JSON.parse(
        await response.text()
      );

  } catch {

    throw new Error(
      "Upstox instrument search returned invalid data"
    );
  }

  if (
    !response.ok ||
    data.status !== "success" ||
    !Array.isArray(data.data)
  ) {

    throw new Error(
      data?.errors?.[0]?.message ||
      "Upstox instrument search failed"
    );
  }

  const instrument =
    data.data.find(
      item =>
        String(
          item.trading_symbol ||
          ""
        )
          .trim()
          .toUpperCase() ===
          cleanSymbol &&
        String(
          item.exchange ||
          ""
        )
          .trim()
          .toUpperCase() ===
          cleanExchange &&
        String(
          item.segment ||
          ""
        )
          .trim()
          .toUpperCase() ===
          cleanExchange +
          "_EQ" &&
        (
          (
            cleanExchange === "NSE" &&
            String(
              item.instrument_type ||
              ""
            )
              .trim()
              .toUpperCase() ===
              "EQ"
          ) ||
          (
            cleanExchange === "BSE" &&
            String(
              item.instrument_type ||
              ""
            )
              .trim()
              .toUpperCase() ===
              "A"
          )
        )
    );

  if (
    !instrument ||
    !instrument.instrument_key
  ) {

    throw new Error(
      cleanSymbol +
      " " +
      cleanExchange +
      " equity instrument not found on Upstox"
    );
  }

  const result = {
    symbol:
      cleanSymbol,

    exchange:
      cleanExchange,

    instrumentKey:
      String(
        instrument.instrument_key
      ),

    isin:
      String(
        instrument.isin ||
        ""
      ).trim(),

    name:
      String(
        instrument.name ||
        cleanSymbol
      )
  };

  upstoxInstrumentCache.set(
    cacheKey,
    result
  );

  return result;
}


const MARKET_REFERENCE_TTL =
  12 * 60 * 60 * 1000;

const marketReferenceCache =
  new Map();


async function fetchMarketReference(
  type
) {

  const apiKey =
    process.env
      .TWELVE_DATA_API_KEY;


  if (!apiKey) {

    throw new Error(
      "Twelve Data API key is not configured"
    );
  }


  const cached =
    marketReferenceCache.get(
      type
    );


  if (
    cached &&
    Date.now() -
      cached.savedAt <
      MARKET_REFERENCE_TTL
  ) {

    return {
      source:
        "CACHE",

      markets:
        cached.markets
    };
  }


  const endpoint =
    type === "crypto"
      ? "cryptocurrencies"
      : type === "stocks"
        ? "stocks"
        : "forex_pairs";


  const collected =
    [];

  let page =
    1;

  let expectedCount =
    Infinity;


  while (
    page <= 6 &&
    collected.length <
      expectedCount
  ) {

    const params =
      new URLSearchParams({
        apikey:
          apiKey,

        format:
          "JSON",

        page:
          String(page),

        outputsize:
          "5000"
      });


    if (type === "stocks") {
      params.set(
        "country",
        "India"
      );
    }


    const controller =
      new AbortController();

    const timeout =
      setTimeout(
        () =>
          controller.abort(),
        25000
      );


    let response;

    try {

      response =
        await fetch(
          "https://api.twelvedata.com/" +
            endpoint +
            "?" +
            params.toString(),
          {
            signal:
              controller.signal
          }
        );

    } catch (
      error
    ) {

      if (
        error &&
        error.name ===
          "AbortError"
      ) {

        throw new Error(
          "Market catalog request timed out"
        );
      }

      throw new Error(
        "Market catalog network request failed"
      );

    } finally {

      clearTimeout(
        timeout
      );
    }


    let data;

    try {

      data =
        JSON.parse(
          await response.text()
        );

    } catch {

      throw new Error(
        "Market catalog provider returned invalid data"
      );
    }


    if (
      !response.ok ||
      data.status ===
        "error"
    ) {

      throw new Error(
        data.message ||
        "Market catalog request failed"
      );
    }


    if (
      !Array.isArray(
        data.data
      )
    ) {

      throw new Error(
        "Market catalog data is unavailable"
      );
    }


    expectedCount =
      Number.isFinite(
        Number(
          data.count
        )
      )
        ? Number(
            data.count
          )
        : data.data.length;


    if (
      data.data.length === 0
    ) {
      break;
    }


    collected.push(
      ...data.data
    );


    if (
      data.data.length <
        5000
    ) {
      break;
    }


    page++;
  }


  let markets;


  if (
    type === "crypto"
  ) {

    const pairMap =
      new Map();


    for (
      const row of
        collected
    ) {

      const symbol =
        String(
          row.symbol ||
          ""
        )
          .trim()
          .toUpperCase();


      if (!symbol) {
        continue;
      }


      const exchanges =
        Array.isArray(
          row.available_exchanges
        )
          ? row
              .available_exchanges
              .map(
                value =>
                  String(
                    value ||
                    ""
                  ).trim()
              )
              .filter(
                Boolean
              )
          : [];


      if (
        !pairMap.has(
          symbol
        )
      ) {

        pairMap.set(
          symbol,
          {
            symbol,

            assetType:
              "crypto",

            base:
              String(
                row.currency_base ||
                ""
              ),

            quote:
              String(
                row.currency_quote ||
                ""
              ),

            exchanges:
              []
          }
        );
      }


      const item =
        pairMap.get(
          symbol
        );


      item.exchanges =
        Array.from(
          new Set([
            ...item.exchanges,
            ...exchanges
          ])
        );
    }


    markets =
      Array.from(
        pairMap.values()
      );

  } else if (
    type === "stocks"
  ) {

    const stockMap =
      new Map();


    for (
      const row of
        collected
    ) {

      const symbol =
        String(
          row.symbol ||
          ""
        )
          .trim()
          .toUpperCase();

      const exchange =
        String(
          row.exchange ||
          ""
        )
          .trim()
          .toUpperCase();

      const country =
        String(
          row.country ||
          ""
        )
          .trim();

      if (
        !symbol ||
        (
          exchange !== "NSE" &&
          exchange !== "BSE"
        )
      ) {
        continue;
      }

      const key =
        symbol + "|" + exchange;

      if (
        stockMap.has(
          key
        )
      ) {
        continue;
      }

      stockMap.set(
        key,
        {
          symbol,

          assetType:
            "stocks",

          name:
            String(
              row.name ||
              symbol
            ).trim(),

          group:
            String(
              row.type ||
              "Stock"
            ).trim(),

          base:
            symbol,

          quote:
            String(
              row.currency ||
              "INR"
            )
              .trim()
              .toUpperCase(),

          country,

          exchange,

          exchanges:
            [exchange]
        }
      );
    }


    markets =
      Array.from(
        stockMap.values()
      );

  } else {

    const pairMap =
      new Map();


    for (
      const row of
        collected
    ) {

      const symbol =
        String(
          row.symbol ||
          ""
        )
          .trim()
          .toUpperCase();


      if (
        !symbol ||
        pairMap.has(
          symbol
        )
      ) {
        continue;
      }


      pairMap.set(
        symbol,
        {
          symbol,

          assetType:
            "forex",

          group:
            String(
              row.currency_group ||
              ""
            ),

          base:
            String(
              row.currency_base ||
              ""
            ),

          quote:
            String(
              row.currency_quote ||
              ""
            ),

          exchanges:
            []
        }
      );
    }


    markets =
      Array.from(
        pairMap.values()
      );
  }


  const popularSymbols =
    type === "crypto"
      ? [
          "BTC/USD",
          "ETH/USD",
          "SOL/USD",
          "XRP/USD",
          "BNB/USD",
          "DOGE/USD",
          "ADA/USD",
          "LTC/USD"
        ]
      : type === "stocks"
        ? [
            "RELIANCE",
            "TCS",
            "HDFCBANK",
            "ICICIBANK",
            "INFY",
            "SBIN",
            "BHARTIARTL",
            "ITC"
          ]
        : [
            "EUR/USD",
            "GBP/USD",
            "USD/JPY",
            "USD/CHF",
            "AUD/USD",
            "USD/CAD",
            "NZD/USD",
            "EUR/GBP"
          ];


  const popularRank =
    new Map(
      popularSymbols.map(
        (symbol, index) => [
          symbol,
          index
        ]
      )
    );


  markets.sort(
    (
      a,
      b
    ) => {

      const aRank =
        popularRank.has(
          a.symbol
        )
          ? popularRank.get(
              a.symbol
            )
          : Infinity;

      const bRank =
        popularRank.has(
          b.symbol
        )
          ? popularRank.get(
              b.symbol
            )
          : Infinity;


      if (
        aRank !== bRank
      ) {
        return (
          aRank -
          bRank
        );
      }


      return a.symbol.localeCompare(
        b.symbol
      );
    }
  );


  marketReferenceCache.set(
    type,
    {
      savedAt:
        Date.now(),

      markets
    }
  );


  return {
    source:
      "REST",

    markets
  };
}


app.get(
  "/api/markets",
  async (
    req,
    res
  ) => {

    try {

      const type =
        String(
          req.query.type ||
          "crypto"
        )
          .trim()
          .toLowerCase();


      if (
        type !== "crypto" &&
        type !== "forex" &&
        type !== "stocks"
      ) {

        return res
          .status(400)
          .json({
            ok: false,

            error:
              "Unsupported market type"
          });
      }


      const search =
        String(
          req.query.search ||
          ""
        )
          .trim()
          .toUpperCase()
          .slice(
            0,
            80
          );


      const offset =
        Math.max(
          0,
          Number(
            req.query.offset
          ) || 0
        );


      const limit =
        Math.max(
          20,
          Math.min(
            250,
            Number(
              req.query.limit
            ) || 100
          )
        );


      const result =
        await fetchMarketReference(
          type
        );



      const popularStockSymbols = new Set([
        "RELIANCE", "TCS", "HDFCBANK", "ICICIBANK",
        "INFY", "SBIN", "BHARTIARTL", "ITC"
      ]);

      const availableMarkets = type === "stocks"
        ? result.markets.filter(item =>
            popularStockSymbols.has(
              String(item.symbol || "").trim().toUpperCase()
            )
          )
        : result.markets;

      const filtered =
        search
          ? availableMarkets.filter(
              item => {

                const haystack =
                  [
                    item.symbol,
                    item.name,
                    item.exchange,
                    item.base,
                    item.quote,
                    item.group,
                    ...(
                      item.exchanges ||
                      []
                    )
                  ]
                    .join(
                      " "
                    )
                    .toUpperCase();


                return haystack.includes(
                  search
                );
              }
            )
          : availableMarkets;


      const markets =
        filtered.slice(
          offset,
          offset +
            limit
        );


      res.json({
        ok: true,

        type,

        source:
          result.source,

        total:
          availableMarkets.length,

        matched:
          filtered.length,

        offset,

        limit,

        hasMore:
          offset +
            markets.length <
          filtered.length,

        markets
      });

    } catch (
      error
    ) {

      res
        .status(500)
        .json({
          ok: false,

          error:
            error.message ||
            "Market catalog error"
        });
    }
  }
);



function parseTime(
  value
) {

  if (
    !value ||
    typeof value !==
      "string"
  ) {
    return NaN;
  }

  if (
    value.length === 10
  ) {

    return Date.parse(
      value +
      "T00:00:00Z"
    );
  }

  const normalized =
    value.replace(
      " ",
      "T"
    );

  /*
   * Preserve provider timezone when
   * timestamp already contains Z or
   * an explicit UTC offset.
   */
  if (
    /(?:Z|[+-]\d{2}:?\d{2})$/i.test(
      normalized
    )
  ) {

    return Date.parse(
      normalized
    );
  }

  /*
   * Existing Twelve Data timestamps
   * are interpreted as UTC.
   */
  return Date.parse(
    normalized + "Z"
  );
}


function removeIncomplete(
  candles,
  interval
) {

  const duration =
    INTERVAL_MS[
      interval
    ];

  if (!duration) {
    return candles;
  }

  const now =
    Date.now();

  while (
    candles.length
  ) {

    const last =
      candles[
        candles.length - 1
      ];

    const start =
      parseTime(
        last.time
      );

    if (
      !Number.isFinite(
        start
      )
    ) {
      break;
    }

    if (
      start +
        duration <=
      now
    ) {
      break;
    }

    candles.pop();
  }

  return candles;
}


function aggregateCandles(
  candles,
  timeframeMs
) {

  const out = [];

  let bucket =
    null;

  let current =
    null;

  for (
    const c of candles
  ) {

    const time =
      parseTime(
        c.time
      );

    if (
      !Number.isFinite(
        time
      )
    ) {
      continue;
    }

    const nextBucket =
      Math.floor(
        time /
        timeframeMs
      ) *
      timeframeMs;

    if (
      bucket === null ||
      nextBucket !==
        bucket
    ) {

      if (current) {
        out.push(
          current
        );
      }

      bucket =
        nextBucket;

      current = {
        time:
          new Date(
            bucket
          )
            .toISOString(),

        open:
          c.open,

        high:
          c.high,

        low:
          c.low,

        close:
          c.close,

        volume:
          c.volume || 0
      };

    } else {

      current.high =
        Math.max(
          current.high,
          c.high
        );

      current.low =
        Math.min(
          current.low,
          c.low
        );

      current.close =
        c.close;

      current.volume +=
        c.volume || 0;
    }
  }

  if (
    current &&
    bucket +
      timeframeMs <=
      Date.now()
  ) {

    out.push(
      current
    );
  }

  return out;
}



/* === UPSTOX HISTORICAL CANDLES === */

const UPSTOX_INTERVALS = {
  "15min": {
    unit: "minutes",
    value: "15"
  },

  "1h": {
    unit: "hours",
    value: "1"
  },

  "4h": {
    unit: "hours",
    value: "4"
  },

  "1day": {
    unit: "days",
    value: "1"
  }
};


function formatUpstoxDate(
  value
) {

  const date =
    value instanceof Date
      ? value
      : new Date(value);

  return date
    .toISOString()
    .slice(0, 10);
}


async function fetchUpstoxHistoricalRange(
  instrumentKey,
  interval,
  fromDate,
  toDate
) {

  const config =
    UPSTOX_INTERVALS[
      interval
    ];

  if (!config) {

    throw new Error(
      "Unsupported Upstox interval"
    );
  }

  const token =
    String(
      process.env
        .UPSTOX_ACCESS_TOKEN ||
      ""
    ).trim();

  if (!token) {

    throw new Error(
      "Upstox is not authorized"
    );
  }

  const url =
    "https://api.upstox.com/v3/historical-candle/" +
    encodeURIComponent(
      instrumentKey
    ) +
    "/" +
    config.unit +
    "/" +
    config.value +
    "/" +
    formatUpstoxDate(
      toDate
    ) +
    "/" +
    formatUpstoxDate(
      fromDate
    );

  const controller =
    new AbortController();

  const timeout =
    setTimeout(
      () =>
        controller.abort(),
      12000
    );

  let response;

  try {

    response =
      await fetch(
        url,
        {
          headers: {
            Accept:
              "application/json",

            Authorization:
              "Bearer " +
              token
          },

          signal:
            controller.signal
        }
      );

  } catch (error) {

    if (
      error?.name ===
      "AbortError"
    ) {

      throw new Error(
        "Upstox request timed out"
      );
    }

    throw new Error(
      "Upstox network request failed"
    );

  } finally {

    clearTimeout(
      timeout
    );
  }

  let data;

  try {

    data =
      JSON.parse(
        await response.text()
      );

  } catch {

    throw new Error(
      "Upstox returned an invalid response"
    );
  }

  if (
    !response.ok ||
    data.status !== "success"
  ) {

    throw new Error(
      data?.errors?.[0]?.message ||
      (
        "Upstox request failed (" +
        response.status +
        ")"
      )
    );
  }

  if (
    !Array.isArray(
      data?.data?.candles
    )
  ) {

    throw new Error(
      "Upstox returned no candle data"
    );
  }

  return data.data.candles;
}



async function fetchUpstoxCandles(
  symbol,
  interval,
  exchange,
  outputsize
) {

  if (!UPSTOX_INTERVALS[interval]) {
    throw new Error(
      "Unsupported Upstox interval"
    );
  }

  const validated =
    validateMarketInput(
      symbol,
      exchange
    );

  const cleanSymbol =
    validated.symbol;

  const cleanExchange =
    validated.exchange ||
    "NSE";

  if (
    cleanExchange !== "NSE" &&
    cleanExchange !== "BSE"
  ) {
    throw new Error(
      "Upstox candle routing requires NSE or BSE"
    );
  }

  const limit =
    Math.max(
      50,
      Math.min(
        5000,
        Number(outputsize) ||
          500
      )
    );

  const cacheKey =
    [
      "UPSTOX",
      cleanSymbol,
      cleanExchange,
      interval,
      limit
    ].join("|");

  const cached =
    marketCache.get(
      cacheKey
    );

  if (
    cached &&
    Date.now() <
      cached.expiresAt
  ) {
    return {
      candles:
        cached.candles,
      source:
        "UPSTOX CACHE"
    };
  }

  if (cached) {
    marketCache.delete(
      cacheKey
    );
  }

  const instrument =
    await resolveUpstoxInstrument(
      cleanSymbol,
      cleanExchange
    );

  /*
   * Keep every request inside
   * Upstox V3 historical limits.
   *
   * 15m  -> 28-day chunks
   * 1h/4h -> 85-day chunks
   * 1day -> large multi-year chunk
   */
  const chunkDays =
    interval === "15min"
      ? 28
      : interval === "1h" ||
          interval === "4h"
        ? 85
        : 3650;

  /*
   * Calendar history required to
   * comfortably cover weekends and
   * exchange holidays.
   */
  const estimatedDays =
    interval === "15min"
      ? Math.ceil(
          limit / 25 * 1.7
        )
      : interval === "1h"
        ? Math.ceil(
            limit / 7 * 1.7
          )
        : interval === "4h"
          ? Math.ceil(
              limit / 2 * 1.7
            )
          : Math.ceil(
              limit / 0.68 * 1.15
            );

  const maxHistoryDays =
    interval === "1day"
      ? 3650
      : Math.max(
          chunkDays,
          estimatedDays
        );

  const end =
    new Date();

  const earliest =
    new Date(
      end.getTime() -
      maxHistoryDays *
        24 *
        60 *
        60 *
        1000
    );

  const rows = [];

  let cursorEnd =
    new Date(end);

  while (
    cursorEnd >= earliest &&
    rows.length < limit
  ) {

    const cursorStart =
      new Date(
        Math.max(
          earliest.getTime(),
          cursorEnd.getTime() -
            chunkDays *
              24 *
              60 *
              60 *
              1000
        )
      );

    const batch =
      await fetchUpstoxHistoricalRange(
        instrument.instrumentKey,
        interval,
        cursorStart,
        cursorEnd
      );

    rows.push(
      ...batch
    );

    cursorEnd =
      new Date(
        cursorStart.getTime() -
        24 *
          60 *
          60 *
          1000
      );
  }

  const normalized =
    rows
      .map(
        row => {

          if (
            !Array.isArray(row) ||
            row.length < 5
          ) {
            return null;
          }

          const timestamp =
            String(
              row[0] || ""
            );

          const timeMs =
            parseTime(
              timestamp
            );

          const open =
            Number(row[1]);

          const high =
            Number(row[2]);

          const low =
            Number(row[3]);

          const close =
            Number(row[4]);

          const rawVolume =
            Number(row[5]);

          const volume =
            Number.isFinite(
              rawVolume
            ) &&
            rawVolume >= 0
              ? rawVolume
              : 0;

          const candle = {
            time:
              timestamp,
            open,
            high,
            low,
            close,
            volume
          };

          if (
            !Number.isFinite(
              timeMs
            ) ||
            !Number.isFinite(open) ||
            !Number.isFinite(high) ||
            !Number.isFinite(low) ||
            !Number.isFinite(close) ||
            open <= 0 ||
            high <= 0 ||
            low <= 0 ||
            close <= 0 ||
            high < low ||
            high <
              Math.max(
                open,
                close
              ) ||
            low >
              Math.min(
                open,
                close
              )
          ) {
            return null;
          }

          return {
            timeMs,
            candle
          };
        }
      )
      .filter(Boolean)
      .sort(
        (a, b) =>
          a.timeMs -
          b.timeMs
      );

  const unique =
    new Map();

  for (const item of normalized) {
    unique.set(
      item.timeMs,
      item.candle
    );
  }

  let candles =
    Array.from(
      unique.entries()
    )
      .sort(
        (a, b) =>
          a[0] - b[0]
      )
      .map(
        entry =>
          entry[1]
      );

  candles =
    removeIncomplete(
      candles,
      interval
    );

  if (
    candles.length > limit
  ) {
    candles =
      candles.slice(
        -limit
      );
  }

  if (!candles.length) {
    throw new Error(
      "No valid closed candles returned by Upstox"
    );
  }

  const savedAt =
    Date.now();

  setBoundedCache(
    marketCache,
    cacheKey,
    {
      savedAt,

      expiresAt:
        cacheExpiryForInterval(
          interval,
          savedAt
        ),

      candles
    },
    MAX_MARKET_CACHE_ENTRIES
  );

  return {
    candles,
    source:
      "UPSTOX REST"
  };
}


async function fetchMarketCandles(
  symbol,
  interval,
  exchange,
  outputsize,
  options = {}
) {

  const cleanExchange =
    String(
      exchange || ""
    )
      .trim()
      .toUpperCase();

  if (
    cleanExchange === "NSE" ||
    cleanExchange === "BSE"
  ) {
    return fetchUpstoxCandles(
      symbol,
      interval,
      cleanExchange,
      outputsize
    );
  }

  const requestKey = [
    String(symbol || "").trim().toUpperCase(),
    interval,
    cleanExchange,
    String(outputsize == null ? "" : outputsize)
  ].join("|");

  return runSingleFlight(
    twelveDataCandleInFlight,
    requestKey,
    () => fetchTwelveCandles(
      symbol,
      interval,
      exchange,
      outputsize,
      options
    )
  );
}


async function fetchTwelveCandles(
  symbol,
  interval,
  exchange,
  outputsize,
  options = {}
) {

  const apiKey =
    process.env
      .TWELVE_DATA_API_KEY;

  if (!apiKey) {

    throw new Error(
      "Twelve Data API key is not configured."
    );
  }


  if (
    !INTERVAL_MS[
      interval
    ]
  ) {

    throw new Error(
      "Unsupported interval"
    );
  }


  const validated =
    validateMarketInput(
      symbol,
      exchange
    );

  const cleanSymbol =
    validated.symbol;

  const cleanExchange =
    validated.exchange;


  const limit =
    Math.max(
      50,
      Math.min(
        5000,
        Number(outputsize) ||
          500
      )
    );


  const cacheKey =
    [
      cleanSymbol,
      cleanExchange,
      interval,
      limit
    ].join("|");


  const cached =
    marketCache.get(
      cacheKey
    );


  if (
    cached &&
    Date.now() <
      cached.expiresAt
  ) {

    return {
      candles:
        cached.candles,

      source:
        "CACHE"
    };
  }


  if (cached) {

    marketCache.delete(
      cacheKey
    );
  }

  // Reserve the watcher credit only after a cache miss and immediately
  // before the Twelve Data provider request.
  if (typeof options.beforeProviderRequest === "function") {
    options.beforeProviderRequest();
  }

  const params =
    new URLSearchParams({
      symbol:
        cleanSymbol,

      interval,

      outputsize:
        String(limit),

      timezone:
        "UTC",

      apikey:
        apiKey
    });


  if (cleanExchange) {

    params.set(
      "exchange",
      cleanExchange
    );
  }


  const controller =
    new AbortController();

  const timeout =
    setTimeout(
      () =>
        controller.abort(),
      12000
    );


  let response;

  try {

    response =
      await fetch(
        "https://api.twelvedata.com/time_series?" +
          params.toString(),
        {
          signal:
            controller.signal
        }
      );

  } catch (error) {

    const causeCode =
      error?.cause?.code || "NO_CAUSE_CODE";
    const errorName =
      error?.name || "UnknownError";

    console.error(
      "[Twelve Data] Network diagnostic:",
      JSON.stringify({
        name: errorName,
        causeCode,
        message: String(error?.cause?.message || error?.message || "Unknown error").slice(0, 180)
      })
    );

    if (
      error &&
      error.name === "AbortError"
    ) {
      throw new Error("Twelve Data request timed out");
    }

    throw new Error(
      "Twelve Data network request failed"
    );

  } finally {

    clearTimeout(
      timeout
    );
  }


  let data;

  try {

    const body =
      await response.text();

    data =
      JSON.parse(
        body
      );

  } catch {

    throw new Error(
      "Twelve Data returned an invalid response"
    );
  }


  if (
    !response.ok ||
    data.status ===
      "error"
  ) {

    throw new Error(
      data.message ||
      (
        "Twelve Data request failed (" +
        response.status +
        ")"
      )
    );
  }


  if (
    !Array.isArray(
      data.values
    )
  ) {

    throw new Error(
      "Twelve Data returned no candle data"
    );
  }


  const normalized =
    data.values
      .map(
        row => {

          const time =
            parseTime(
              row.datetime
            );

          const open =
            Number(
              row.open
            );

          const high =
            Number(
              row.high
            );

          const low =
            Number(
              row.low
            );

          const close =
            Number(
              row.close
            );

          const rawVolume =
            Number(
              row.volume
            );

          const volume =
            Number.isFinite(
              rawVolume
            ) &&
            rawVolume >= 0
              ? rawVolume
              : 0;


          return {
            timeMs:
              time,

            candle: {
              time:
                row.datetime,

              open,
              high,
              low,
              close,
              volume
            }
          };
        }
      )
      .filter(
        item => {

          const c =
            item.candle;

          return (
            Number.isFinite(
              item.timeMs
            ) &&
            Number.isFinite(
              c.open
            ) &&
            Number.isFinite(
              c.high
            ) &&
            Number.isFinite(
              c.low
            ) &&
            Number.isFinite(
              c.close
            ) &&
            c.open > 0 &&
            c.high > 0 &&
            c.low > 0 &&
            c.close > 0 &&
            c.high >= c.low &&
            c.high >=
              Math.max(
                c.open,
                c.close
              ) &&
            c.low <=
              Math.min(
                c.open,
                c.close
              )
          );
        }
      )
      .sort(
        (a, b) =>
          a.timeMs -
          b.timeMs
      );


  /*
   * Duplicate timestamps:
   * keep the newest provider row.
   */
  const unique =
    new Map();

  for (
    const item of normalized
  ) {

    unique.set(
      item.timeMs,
      item.candle
    );
  }


  let candles =
    Array.from(
      unique.entries()
    )
      .sort(
        (a, b) =>
          a[0] - b[0]
      )
      .map(
        entry =>
          entry[1]
      );


  candles =
    removeIncomplete(
      candles,
      interval
    );


  if (
    candles.length === 0
  ) {

    throw new Error(
      "No valid closed candles returned by Twelve Data"
    );
  }


  const savedAt =
    Date.now();


  setBoundedCache(
    marketCache,
    cacheKey,
    {
      savedAt,

      expiresAt:
        cacheExpiryForInterval(
          interval,
          savedAt
        ),

      candles
    },
    MAX_MARKET_CACHE_ENTRIES
  );


  return {
    candles,
    source:
      "REST"
  };
}


app.get(
  "/api/candles",
  async (
    req,
    res
  ) => {

    try {

      const symbol =
        String(
          req.query.symbol ||
          "BTC/USD"
        ).trim();

      const interval =
        String(
          req.query.interval ||
          "1h"
        ).trim();

      const exchange =
        String(
          req.query.exchange ||
          ""
        ).trim();

      const result =
        await fetchMarketCandles(
          symbol,
          interval,
          exchange,
          req.query.outputsize ||
            500
        );

      res.json({
        ok: true,
        symbol,
        interval,
        exchange,

        source:
          result.source,

        count:
          result.candles
            .length,

        candles:
          result.candles
      });

    } catch (error) {

      res
        .status(500)
        .json({
          ok: false,

          error:
            error.message ||
            "Server error"
        });
    }
  }
);


app.get(
  "/api/mtf",
  async (
    req,
    res
  ) => {

    try {

      const symbol =
        String(
          req.query.symbol ||
          "BTC/USD"
        ).trim();

      const exchange =
        String(
          req.query.exchange ||
          ""
        ).trim();

      const m15 =
        await fetchMarketCandles(
          symbol,
          "15min",
          exchange,
          2400
        );

      const requests =
        await Promise.allSettled([
          fetchMarketCandles(
            symbol,
            "1h",
            exchange,
            1800
          ),

          fetchMarketCandles(
            symbol,
            "4h",
            exchange,
            1200
          ),

          fetchMarketCandles(
            symbol,
            "1day",
            exchange,
            730
          )
        ]);

      const h1 =
        requests[0]
          .status ===
          "fulfilled" &&
        requests[0]
          .value
          .candles
          .length >= 100
          ? requests[0]
              .value
          : {
              candles:
                aggregateCandles(
                  m15.candles,
                  INTERVAL_MS[
                    "1h"
                  ]
                ),

              source:
                "15m FALLBACK"
            };

      const h4 =
        requests[1]
          .status ===
          "fulfilled" &&
        requests[1]
          .value
          .candles
          .length >= 100
          ? requests[1]
              .value
          : {
              candles:
                aggregateCandles(
                  m15.candles,
                  INTERVAL_MS[
                    "4h"
                  ]
                ),

              source:
                "15m FALLBACK"
            };

      const dailyFallbackCandidates = [
        {
          candles:
            aggregateCandles(
              h4.candles,
              INTERVAL_MS[
                "1day"
              ]
            ),

          source:
            "4H → 1D FALLBACK"
        },

        {
          candles:
            aggregateCandles(
              h1.candles,
              INTERVAL_MS[
                "1day"
              ]
            ),

          source:
            "1H → 1D FALLBACK"
        },

        {
          candles:
            aggregateCandles(
              m15.candles,
              INTERVAL_MS[
                "1day"
              ]
            ),

          source:
            "15m → 1D FALLBACK"
        }
      ]
        .sort(
          (a, b) =>
            b.candles.length -
            a.candles.length
        );


      const bestDailyFallback =
        dailyFallbackCandidates[0];


      const d1 =
        requests[2]
          .status ===
          "fulfilled" &&
        requests[2]
          .value
          .candles
          .length >= 60
          ? requests[2]
              .value
          : bestDailyFallback;


      if (
        !d1 ||
        d1.candles.length < 60
      ) {

        throw new Error(
          "Insufficient Daily history for reliable MTF analysis"
        );
      }

      res.json({
        ok: true,
        symbol,
        exchange,

        frames: {
          m15,
          h1,
          h4,
          d1
        },

        counts: {
          m15:
            m15.candles
              .length,

          h1:
            h1.candles
              .length,

          h4:
            h4.candles
              .length,

          d1:
            d1.candles
              .length
        }
      });

    } catch (error) {

      res
        .status(500)
        .json({
          ok: false,

          error:
            error.message ||
            "MTF data error"
        });
    }
  }
);



const {
  startTelegramTradeWatcher,
  getTelegramWatcherStatus
} = require("./telegram-watcher");


app.get(
  "/api/health",
  (
    req,
    res
  ) => {

    const watcher =
      getTelegramWatcherStatus();


    const ok =
      watcher.healthy;


    res
      .status(
        ok
          ? 200
          : 503
      )
      .json({
        ok,

        server: {
          status:
            "RUNNING",

          uptimeSeconds:
            Math.round(
              process.uptime()
            )
        },

        watcher
      });
  }
);




app.get('/api/notifications', requirePrivateHistoryApiAuth, (req, res) => {
  try {
    const file = process.env.NOTIFICATIONS_FILE
      ? path.resolve(process.env.NOTIFICATIONS_FILE)
      : path.join(__dirname, '.notifications.json');
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return res.json({ ok: true, notifications: data });
    }
    res.json({ ok: true, notifications: [] });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Read-only signal history API.
app.get("/api/signal-history/export", requirePrivateHistoryApiAuth, (req, res) => {
  try {
    const history = exportSignalHistory();
    res.json({ ok: true, count: history.length, history });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message || "Signal history export error"
    });
  }
});

app.get("/api/signal-history/stats", requirePrivateHistoryApiAuth, (req, res) => {
  try {
    res.json({ ok: true, stats: getSignalHistoryStats() });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message || "Signal statistics error"
    });
  }
});

app.get("/api/signal-history", requirePrivateHistoryApiAuth, (req, res) => {
  try {
    const history = listSignalHistory({
      limit: req.query.limit,
      pair: req.query.pair,
      style: req.query.style,
      status: req.query.status
    });
    res.json({ ok: true, count: history.length, history });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message || "Signal history error"
    });
  }
});


// === CLOUD SYNC STARTUP ===
// Keep the Render web service available while restoring history, but never
// start the signal watcher until the authoritative cloud history is restored.
const server = require("http").createServer(app);
let telegramWatcherStarted = false;
let cloudUploadTimer = null;

function startWatcherAfterHistoryRestore() {
  if (telegramWatcherStarted) return;
  telegramWatcherStarted = true;

  startTelegramTradeWatcher({
    fetchTwelveCandles: fetchMarketCandles
  });

  if (!cloudUploadTimer) {
    cloudUploadTimer = setInterval(() => {
      uploadToCloud().catch(error => {
        console.error("[Cloud Sync] Scheduled upload failed:", error.message);
      });
    }, 5 * 60 * 1000);
    if (typeof cloudUploadTimer.unref === "function") cloudUploadTimer.unref();
  }
}

async function restoreHistoryAndStartWatcher() {
  try {
    const result = await downloadFromCloud();
    historyRestoreComplete = true;
    console.log("[Cloud Sync] Initial history restore completed:", result);
    startWatcherAfterHistoryRestore();
  } catch (error) {
    historyRestoreComplete = false;
    console.error("[Cloud Sync] Initial restore failed; watcher remains paused:", error.message);
    const retry = setTimeout(restoreHistoryAndStartWatcher, 60 * 1000);
    if (typeof retry.unref === "function") retry.unref();
  }
}

server.listen(PORT, HOST, () => {
  console.log("AI Trading Analyst Web running on http://" + HOST + ":" + PORT);
});
void restoreHistoryAndStartWatcher();


// === LIVE WS BRIDGE ===

const currentCandleCache =
  new Map();


app.get(
  "/api/current-candle",
  async (
    req,
    res
  ) => {

    try {

      const symbol =
        String(
          req.query.symbol ||
          "BTC/USD"
        ).trim();

      const exchange =
        String(
          req.query.exchange ||
          ""
        ).trim();

      const interval =
        String(
          req.query.interval ||
          "15min"
        ).trim();


      const validated =
        validateMarketInput(
          symbol,
          exchange
        );

      const cleanSymbol =
        validated.symbol;

      const cleanExchange =
        validated.exchange;


      if (
        !INTERVAL_MS[
          interval
        ]
      ) {

        return res
          .status(400)
          .json({
            ok: false,
            error:
              "Unsupported interval"
          });
      }


      const apiKey =
        process.env
          .TWELVE_DATA_API_KEY;


      if (!apiKey) {

        throw new Error(
          "Twelve Data API key is not configured"
        );
      }


      const cacheKey =
        [
          cleanSymbol,

          cleanExchange,

          interval
        ].join("|");


      const cached =
        currentCandleCache
          .get(
            cacheKey
          );


      if (
        cached &&
        Date.now() -
          cached.savedAt <
          5000
      ) {

        return res.json({
          ok: true,
          source:
            "SHORT CACHE",
          candle:
            cached.candle
        });
      }


      if (cached) {

        currentCandleCache
          .delete(
            cacheKey
          );
      }


      const params =
        new URLSearchParams({
          symbol:
            cleanSymbol,
          interval,
          outputsize:
            "2",
          timezone:
            "UTC",
          apikey:
            apiKey
        });


      if (cleanExchange) {

        params.set(
          "exchange",
          cleanExchange
        );
      }


      const controller =
        new AbortController();

      const timeout =
        setTimeout(
          () =>
            controller.abort(),
          12000
        );


      let response;

      try {

        response =
          await fetch(
            "https://api.twelvedata.com/time_series?" +
              params.toString(),
            {
              signal:
                controller.signal
            }
          );

      } catch (error) {

        if (
          error &&
          error.name ===
            "AbortError"
        ) {

          throw new Error(
            "Current candle request timed out"
          );
        }

        throw new Error(
          "Current candle network request failed"
        );

      } finally {

        clearTimeout(
          timeout
        );
      }


      let data;

      try {

        const body =
          await response.text();

        data =
          JSON.parse(
            body
          );

      } catch {

        throw new Error(
          "Current candle provider returned invalid data"
        );
      }


      if (
        !response.ok ||
        data.status ===
          "error"
      ) {

        throw new Error(
          data.message ||
          (
            "Current candle request failed (" +
            response.status +
            ")"
          )
        );
      }


      if (
        !Array.isArray(
          data.values
        ) ||
        !data.values.length
      ) {

        throw new Error(
          "No current candle returned"
        );
      }


      const row =
        data.values[0];

      const candleTime =
        parseTime(
          row.datetime
        );

      const rawVolume =
        Number(
          row.volume
        );


      const candle = {
        time:
          row.datetime,

        open:
          Number(
            row.open
          ),

        high:
          Number(
            row.high
          ),

        low:
          Number(
            row.low
          ),

        close:
          Number(
            row.close
          ),

        volume:
          Number.isFinite(
            rawVolume
          ) &&
          rawVolume >= 0
            ? rawVolume
            : 0
      };


      if (
        !Number.isFinite(
          candleTime
        ) ||
        !Number.isFinite(
          candle.open
        ) ||
        !Number.isFinite(
          candle.high
        ) ||
        !Number.isFinite(
          candle.low
        ) ||
        !Number.isFinite(
          candle.close
        ) ||
        candle.open <= 0 ||
        candle.high <= 0 ||
        candle.low <= 0 ||
        candle.close <= 0 ||
        candle.high <
          candle.low ||
        candle.high <
          Math.max(
            candle.open,
            candle.close
          ) ||
        candle.low >
          Math.min(
            candle.open,
            candle.close
          )
      ) {

        throw new Error(
          "Invalid current candle"
        );
      }


      setBoundedCache(
        currentCandleCache,
        cacheKey,
        {
          savedAt:
            Date.now(),

          candle
        },
        MAX_CURRENT_CANDLE_CACHE_ENTRIES
      );


      res.json({
        ok: true,
        source:
          "TWELVE DATA REST",
        candle
      });


    } catch (
      error
    ) {

      res
        .status(500)
        .json({
          ok: false,

          error:
            error.message ||
            "Current candle error"
        });
    }
  }
);


const browserLiveClients =
  new Set();


function sendLiveToClient(
  client,
  message
) {

  if (
    client &&
    client.readyState ===
      WebSocket.OPEN
  ) {

    client.send(
      JSON.stringify(
        message
      )
    );
  }
}


function stopClientUpstream(
  client
) {

  client._liveGeneration =
    Number(
      client._liveGeneration ||
      0
    ) + 1;


  if (
    client._upstreamHeartbeat
  ) {

    clearInterval(
      client._upstreamHeartbeat
    );

    client._upstreamHeartbeat =
      null;
  }


  if (
    client._reconnectTimer
  ) {

    clearTimeout(
      client._reconnectTimer
    );

    client._reconnectTimer =
      null;
  }


  client._reconnectAttempt =
    0;


  if (
    client._upstreamSocket
  ) {

    const socket =
      client._upstreamSocket;

    client._upstreamSocket =
      null;

    try {
      socket.close();
    } catch {
    }
  }
}


function scheduleClientReconnect(
  client,
  generation
) {

  if (
    client._liveGeneration !==
      generation ||
    client.readyState !==
      WebSocket.OPEN ||
    !client._liveSubscription
  ) {
    return;
  }


  if (
    client._reconnectTimer
  ) {
    return;
  }


  client._reconnectAttempt =
    Math.min(
      Number(
        client._reconnectAttempt ||
        0
      ) + 1,
      10
    );


  const delay =
    Math.min(
      30000,
      1000 *
        Math.pow(
          2,
          client._reconnectAttempt -
            1
        )
    );


  sendLiveToClient(
    client,
    {
      type:
        "status",

      status:
        "reconnecting",

      retryInMs:
        delay,

      attempt:
        client._reconnectAttempt
    }
  );


  client._reconnectTimer =
    setTimeout(
      () => {

        client._reconnectTimer =
          null;


        if (
          client._liveGeneration !==
            generation ||
          client.readyState !==
            WebSocket.OPEN ||
          !client._liveSubscription
        ) {
          return;
        }


        const subscription =
          client._liveSubscription;


        if (
          subscription.exchange ===
            "BINANCE"
        ) {

          startBinanceForClient(
            client,
            subscription.symbol,
            subscription.interval,
            generation
          );

          return;
        }


        startTwelveForClient(
          client,
          subscription.symbol,
          subscription.exchange,
          generation
        );
      },
      delay
    );
}


function toBinanceStreamSymbol(
  symbol
) {

  const cleaned =
    String(symbol || "")
      .trim()
      .toUpperCase();

  const parts =
    cleaned.split("/");

  if (parts.length === 2) {

    let base =
      parts[0]
        .replace(
          /[^A-Z0-9]/g,
          ""
        );

    let quote =
      parts[1]
        .replace(
          /[^A-Z0-9]/g,
          ""
        );

    if (
      quote === "USD"
    ) {

      quote =
        "USDT";
    }

    return (
      base +
      quote
    );
  }

  return cleaned
    .replace(
      /[^A-Z0-9]/g,
      ""
    );
}


function startBinanceForClient(
  client,
  symbol,
  interval,
  generation
) {

  const mapped =
    toBinanceStreamSymbol(
      symbol
    );

  const binanceInterval =
    interval === "1h"
      ? "1h"
      : "15m";


  sendLiveToClient(
    client,
    {
      type:
        "status",

      status:
        "connecting",

      provider:
        "BINANCE",

      mappedSymbol:
        mapped,

      interval:
        binanceInterval
    }
  );


  const streamName =
    mapped
      .toLowerCase() +
    "@kline_" +
    binanceInterval;

  const url =
    "wss://stream.binance.com:9443/ws/" +
    streamName;

  const socket =
    new WebSocket(
      url
    );

  client._upstreamSocket =
    socket;


  socket.on(
    "open",
    () => {

      if (
        client._liveGeneration !==
          generation ||
        client._upstreamSocket !==
          socket
      ) {
        return;
      }

      client._reconnectAttempt =
        0;


      sendLiveToClient(
        client,
        {
          type:
            "status",

          status:
            "connected",

          provider:
            "BINANCE",

          mappedSymbol:
            mapped,

          interval:
            binanceInterval
        }
      );
    }
  );


  socket.on(
    "message",
    raw => {

      if (
        client._liveGeneration !==
          generation ||
        client._upstreamSocket !==
          socket
      ) {
        return;
      }

      let message;

      try {

        message =
          JSON.parse(
            raw.toString()
          );

      } catch {
        return;
      }


      if (
        message.e !==
          "kline" ||
        !message.k
      ) {
        return;
      }

      const k =
        message.k;

      const candle = {
        time:
          new Date(
            Number(k.t)
          ).toISOString(),

        _bucket:
          Number(k.t),

        open:
          Number(k.o),

        high:
          Number(k.h),

        low:
          Number(k.l),

        close:
          Number(k.c),

        volume:
          Number(
            k.v || 0
          )
      };


      if (
        !Number.isFinite(
          candle.open
        ) ||
        !Number.isFinite(
          candle.high
        ) ||
        !Number.isFinite(
          candle.low
        ) ||
        !Number.isFinite(
          candle.close
        )
      ) {
        return;
      }


      sendLiveToClient(
        client,
        {
          type:
            "kline",

          provider:
            "BINANCE",

          symbol,

          mappedSymbol:
            mapped,

          interval:
            binanceInterval,

          closed:
            Boolean(k.x),

          candle
        }
      );
    }
  );


  socket.on(
    "error",
    error => {

      if (
        client._liveGeneration !==
          generation ||
        client._upstreamSocket !==
          socket
      ) {
        return;
      }

      sendLiveToClient(
        client,
        {
          type:
            "status",

          status:
            "error",

          provider:
            "BINANCE",

          message:
            error.message ||
            "Binance WebSocket error"
        }
      );
    }
  );


  socket.on(
    "close",
    () => {

      if (
        client._liveGeneration !==
          generation ||
        client._upstreamSocket !==
          socket
      ) {
        return;
      }

      client._upstreamSocket =
        null;

      sendLiveToClient(
        client,
        {
          type:
            "status",

          status:
            "closed",

          provider:
            "BINANCE"
        }
      );


      scheduleClientReconnect(
        client,
        generation
      );
    }
  );
}


function startTwelveForClient(
  client,
  symbol,
  exchange,
  generation
) {

  const apiKey =
    process.env
      .TWELVE_DATA_API_KEY;


  if (!apiKey) {

    sendLiveToClient(
      client,
      {
        type:
          "status",

        status:
          "error",

        message:
          "API key not configured"
      }
    );

    return;
  }


  sendLiveToClient(
    client,
    {
      type:
        "status",

      status:
        "connecting",

      provider:
        "TWELVE DATA",

      symbol,

      exchange
    }
  );


  const url =
    "wss://ws.twelvedata.com/v1/quotes/price?apikey=" +
    encodeURIComponent(
      apiKey
    );

  const socket =
    new WebSocket(
      url
    );

  client._upstreamSocket =
    socket;


  socket.on(
    "open",
    () => {

      if (
        client._liveGeneration !==
          generation ||
        client._upstreamSocket !==
          socket
      ) {
        return;
      }

      socket.send(
        JSON.stringify({
          action:
            "subscribe",

          params: {
            symbols:
              symbol
          }
        })
      );


      client._upstreamHeartbeat =
        setInterval(
          () => {

            if (
              client._liveGeneration ===
                generation &&
              client._upstreamSocket ===
                socket &&
              socket.readyState ===
                WebSocket.OPEN
            ) {

              socket.send(
                JSON.stringify({
                  action:
                    "heartbeat"
                })
              );
            }

          },
          10000
        );


      client._reconnectAttempt =
        0;


      sendLiveToClient(
        client,
        {
          type:
            "status",

          status:
            "connected",

          provider:
            "TWELVE DATA",

          symbol,

          exchange
        }
      );
    }
  );


  socket.on(
    "message",
    raw => {

      if (
        client._liveGeneration !==
          generation ||
        client._upstreamSocket !==
          socket
      ) {
        return;
      }

      let message;

      try {

        message =
          JSON.parse(
            raw.toString()
          );

      } catch {
        return;
      }


      if (
        message.event ===
          "price" &&
        Number.isFinite(
          Number(
            message.price
          )
        )
      ) {

        sendLiveToClient(
          client,
          {
            type:
              "price",

            provider:
              "TWELVE DATA",

            symbol:
              message.symbol ||
              symbol,

            price:
              Number(
                message.price
              ),

            timestamp:
              Number(
                message.timestamp ||
                Math.floor(
                  Date.now() /
                  1000
                )
              ),

            exchange:
              message.exchange ||
              exchange ||
              ""
          }
        );

        return;
      }


      if (
        message.status ===
          "error" ||
        message.event ===
          "error"
      ) {

        sendLiveToClient(
          client,
          {
            type:
              "status",

            status:
              "error",

            provider:
              "TWELVE DATA",

            message:
              message.message ||
              "WebSocket subscription rejected"
          }
        );

        return;
      }


      if (
        message.event ===
          "subscribe-status"
      ) {

        sendLiveToClient(
          client,
          {
            type:
              "provider-status",

            provider:
              "TWELVE DATA",

            status:
              message.status ||
              "",

            message:
              message.message ||
              ""
          }
        );
      }
    }
  );


  socket.on(
    "error",
    error => {

      if (
        client._liveGeneration !==
          generation ||
        client._upstreamSocket !==
          socket
      ) {
        return;
      }

      sendLiveToClient(
        client,
        {
          type:
            "status",

          status:
            "error",

          provider:
            "TWELVE DATA",

          message:
            error.message ||
            "WebSocket error"
        }
      );
    }
  );


  socket.on(
    "close",
    () => {

      if (
        client._liveGeneration !==
          generation ||
        client._upstreamSocket !==
          socket
      ) {
        return;
      }

      if (
        client._upstreamHeartbeat
      ) {

        clearInterval(
          client._upstreamHeartbeat
        );

        client._upstreamHeartbeat =
          null;
      }

      client._upstreamSocket =
        null;

      sendLiveToClient(
        client,
        {
          type:
            "status",

          status:
            "closed",

          provider:
            "TWELVE DATA"
        }
      );


      scheduleClientReconnect(
        client,
        generation
      );
    }
  );
}


function startClientUpstream(
  client,
  symbol,
  exchange = "",
  interval = "15min"
) {

  stopClientUpstream(
    client
  );

  const generation =
    client._liveGeneration;

  const normalizedExchange =
    String(exchange || "")
      .trim()
      .toUpperCase();

  client._liveSubscription = {
    symbol,

    exchange:
      normalizedExchange,

    interval
  };


  if (
    normalizedExchange ===
      "BINANCE"
  ) {

    startBinanceForClient(
      client,
      symbol,
      interval,
      generation
    );

    return;
  }


  startTwelveForClient(
    client,
    symbol,
    normalizedExchange,
    generation
  );
}


const LIVE_MAX_CONNECTIONS = 40;
const LIVE_MAX_CONNECTIONS_PER_IP = 4;
const LIVE_MAX_HANDSHAKES_PER_IP_PER_MINUTE = 20;
const liveConnectionsByIp = new Map();
const liveHandshakeWindowsByIp = new Map();

function getLiveClientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket?.remoteAddress || "unknown";
}

function allowLiveHandshake(ip) {
  const now = Date.now();
  let window = liveHandshakeWindowsByIp.get(ip);
  if (!window || now - window.startedAt >= 60 * 1000) {
    window = { startedAt: now, count: 0 };
  }
  if (window.count >= LIVE_MAX_HANDSHAKES_PER_IP_PER_MINUTE) return false;
  window.count += 1;
  liveHandshakeWindowsByIp.set(ip, window);

  if (liveHandshakeWindowsByIp.size > 500) {
    for (const [key, value] of liveHandshakeWindowsByIp) {
      if (now - value.startedAt >= 60 * 1000) liveHandshakeWindowsByIp.delete(key);
    }
    while (liveHandshakeWindowsByIp.size > 500) {
      liveHandshakeWindowsByIp.delete(liveHandshakeWindowsByIp.keys().next().value);
    }
  }
  return true;
}

const browserWss =
  new WebSocketServer({
    server,
    path: "/live",
    maxPayload: 8192,
    perMessageDeflate: false,
    verifyClient: (info, done) => {
      let sameOrigin = false;
      try {
        const origin = new URL(info.origin || "");
        const requestHost = String(info.req.headers.host || "").toLowerCase();
        sameOrigin = Boolean(requestHost && origin.host.toLowerCase() === requestHost);
      } catch {
        sameOrigin = false;
      }

      if (!sameOrigin) {
        done(false, 403, "WebSocket origin not allowed");
        return;
      }

      const ip = getLiveClientIp(info.req);
      const perIp = liveConnectionsByIp.get(ip) || 0;
      if (!allowLiveHandshake(ip) ||
          browserLiveClients.size >= LIVE_MAX_CONNECTIONS ||
          perIp >= LIVE_MAX_CONNECTIONS_PER_IP) {
        done(false, 429, "WebSocket connection limit reached");
        return;
      }

      done(true);
    }
  });


browserWss.on(
  "connection",
  (client, req) => {

    const liveIp = getLiveClientIp(req);
    client._liveIp = liveIp;
    liveConnectionsByIp.set(liveIp, (liveConnectionsByIp.get(liveIp) || 0) + 1);

    browserLiveClients.add(
      client
    );

    client._liveGeneration =
      0;

    client._upstreamSocket =
      null;

    client._upstreamHeartbeat =
      null;

    client._reconnectTimer =
      null;

    client._reconnectAttempt =
      0;

    client._liveSubscription =
      null;


    sendLiveToClient(
      client,
      {
        type:
          "status",

        status:
          "ready"
      }
    );


    client.on(
      "message",
      raw => {

        const rawSize =
          Buffer.isBuffer(
            raw
          )
            ? raw.length
            : Buffer.byteLength(
                String(raw)
              );


        if (
          rawSize >
            8192
        ) {

          sendLiveToClient(
            client,
            {
              type:
                "status",

              status:
                "error",

              message:
                "WebSocket message too large"
            }
          );

          return;
        }


        let message;

        try {

          message =
            JSON.parse(
              raw.toString()
            );

        } catch {

          sendLiveToClient(
            client,
            {
              type:
                "status",

              status:
                "error",

              message:
                "Invalid WebSocket message"
            }
          );

          return;
        }


        if (
          message.action !==
            "subscribe" ||
          typeof message.symbol !==
            "string"
        ) {
          return;
        }

        const now = Date.now();
        if (client._lastSubscriptionAt && now - client._lastSubscriptionAt < 1500) {
          sendLiveToClient(client, {
            type: "status",
            status: "error",
            message: "Subscription changes are rate-limited"
          });
          return;
        }
        client._lastSubscriptionAt = now;


        const interval =
          String(
            message.interval ||
            "15min"
          ).trim();


        if (
          !INTERVAL_MS[
            interval
          ]
        ) {

          sendLiveToClient(
            client,
            {
              type:
                "status",

              status:
                "error",

              message:
                "Unsupported interval"
            }
          );

          return;
        }


        let validated;

        try {

          validated =
            validateMarketInput(
              message.symbol,
              message.exchange ||
                ""
            );

        } catch (
          error
        ) {

          sendLiveToClient(
            client,
            {
              type:
                "status",

              status:
                "error",

              message:
                error.message ||
                "Invalid market input"
            }
          );

          return;
        }


        /*
         * Explicit non-Binance exchanges
         * are handled by exchange-specific
         * REST polling in workspace.js.
         *
         * Twelve Data generic WebSocket
         * must not silently return a
         * different exchange.
         */
        if (
          validated.exchange &&
          validated.exchange !==
            "BINANCE"
        ) {

          sendLiveToClient(
            client,
            {
              type:
                "status",

              status:
                "error",

              message:
                "Exchange-specific live WebSocket unavailable; use REST live polling"
            }
          );

          return;
        }


        startClientUpstream(
          client,
          validated.symbol,
          validated.exchange,
          interval
        );
      }
    );


    client.on(
      "close",
      () => {

        browserLiveClients.delete(
          client
        );

        const ip = client._liveIp;
        const count = liveConnectionsByIp.get(ip) || 0;
        if (count <= 1) liveConnectionsByIp.delete(ip);
        else liveConnectionsByIp.set(ip, count - 1);

        stopClientUpstream(
          client
        );
      }
    );
  }
);
