"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const watcher = require("../telegram-watcher");
const source = fs.readFileSync(
  path.join(__dirname, "..", "telegram-watcher.js"),
  "utf8"
);

test("Twelve Data watcher stays closed before 07:00 IST", () => {
  assert.equal(
    watcher.isTwelveDataWatcherOpen(new Date("2026-11-29T01:29:00.000Z")),
    false
  );
});

test("Twelve Data watcher opens exactly at 07:00 IST", () => {
  assert.equal(
    watcher.isTwelveDataWatcherOpen(new Date("2026-11-29T01:30:00.000Z")),
    true
  );
});

test("Twelve Data watcher remains open through 23:59 IST", () => {
  assert.equal(
    watcher.isTwelveDataWatcherOpen(new Date("2026-11-29T18:29:00.000Z")),
    true
  );
});

test("Twelve Data watcher closes exactly at 00:00 IST", () => {
  assert.equal(
    watcher.isTwelveDataWatcherOpen(new Date("2026-11-29T18:30:00.000Z")),
    false
  );
});

test("scheduled scans and offline recovery both respect the IST scanning window", () => {
  assert.match(source, /if\s*\(\s*!isTwelveDataWatcherOpen\(\)\s*\)\s*\{\s*return;/);
  assert.match(source, /Offline recovery skipped — scanning window is 07:00 AM to 12:00 AM IST/);
});
