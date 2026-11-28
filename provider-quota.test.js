"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isTwelveDataDailyQuotaError
} = require("./telegram-watcher");

test("detects explicit Twelve Data daily API credit exhaustion", () => {
  assert.equal(
    isTwelveDataDailyQuotaError("You have run out of API credits for the day. Please upgrade your plan."),
    true
  );
  assert.equal(
    isTwelveDataDailyQuotaError("Daily API credits limit has been exceeded."),
    true
  );
});

test("does not classify generic limits or unrelated provider errors as daily quota exhaustion", () => {
  assert.equal(isTwelveDataDailyQuotaError("The current limit being applied is 8 requests per minute."), false);
  assert.equal(isTwelveDataDailyQuotaError("Rate limit exceeded. Please retry later."), false);
  assert.equal(isTwelveDataDailyQuotaError("You have run out of API credits for the month."), false);
  assert.equal(isTwelveDataDailyQuotaError("Invalid API key."), false);
  assert.equal(isTwelveDataDailyQuotaError("Twelve Data network request failed"), false);
  assert.equal(isTwelveDataDailyQuotaError(""), false);
});
