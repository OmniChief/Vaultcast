'use strict';

const { setTimeout: delay } = require('timers/promises');
const { performance } = require('perf_hooks');

const documentName = 'stalker-download-settings';
function validRate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1024 && (value === 0 || value >= 0.1);
}
function createLimiter(rate = 0) {
  let bytesPerSecond = 0, deadline = 0;
  function setRate(value) {
    const next = validRate(value) ? value * 1024 * 1024 : 0;
    if (next !== bytesPerSecond) { bytesPerSecond = next; deadline = 0; }
  }
  setRate(rate);
  return {
    setRate,
    async consume(bytes, signal) {
      if (!bytesPerSecond) return;
      const time = performance.now();
      deadline = Math.max(time, deadline) + bytes * 1000 / bytesPerSecond;
      const wait = deadline - time;
      if (wait > 0) await delay(Math.ceil(wait), undefined, { signal });
    }
  };
}
module.exports = { documentName, validRate, createLimiter };
