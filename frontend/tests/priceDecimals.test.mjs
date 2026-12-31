import { test } from 'node:test'
import assert from 'node:assert/strict'
import { priceDecimals } from '../src/utils/priceDecimals.js'

for (const [name, prices, expected] of [
  ['large prices',               [98765432.1], 2],
  ['normal prices',              [185.2, 190], 2],
  ['prices of a few cents',      [0.02, 0.01], 5],
  ['prices under a dollar',      [0.42, 0.95], 4],
  ['prices around a dollar',     [0.95, 1.1], 3],
  ['prices once under a dollar', [0.8, 200], 2],
  ['no prices',                  [], 2],
  ['zeros and missing prices',   [0, null, undefined, 12], 2],
  ['prices under a cent',        [0.0045, 0.0051], 6],
  ['prices far under a cent',    [0.0000123, 0.0000119], 8],
  ['prices that crossed a cent', [0.008, 0.5], 4],
  ['non-finite prices ignored',  [0.02, Infinity, NaN], 5],
  ['only non-finite prices',     [Infinity, NaN, -Infinity], 2],
]) {
  test(`${name}: ${expected} decimals`, () => assert.equal(priceDecimals(prices), expected))
}
