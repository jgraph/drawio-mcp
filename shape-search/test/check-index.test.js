// The limits of check-index.js, which the daily workflow runs on an index PR
// before it merges it by itself.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkIndex, MAX_LOSS } from '../check-index.js';

function indexOf(count, untitled)
{
  const entries = [];

  for (let i = 0; i < count; i++)
  {
    entries.push({ style: 'shape=mxgraph.test.s' + i + ';', w: 50, h: 40,
      title: i < (untitled || 0) ? '' : 'Shape ' + i, tags: 'test s' + i, type: 'vertex' });
  }

  return JSON.stringify(entries);
}

test('passes an index that lost up to 5% of main\'s entries and fails one that lost more', function()
{
  assert.equal(MAX_LOSS, 0.05);
  assert.deepEqual(checkIndex(indexOf(1000), indexOf(950)), []);
  assert.equal(checkIndex(indexOf(1000), indexOf(949)).length, 1);
});

test('passes up to 5% of main\'s entry count more entries without a title, and fails more', function()
{
  assert.deepEqual(checkIndex(indexOf(1000, 10), indexOf(1000, 60)), []);
  assert.equal(checkIndex(indexOf(1000, 10), indexOf(1000, 61)).length, 1);
});

test('passes an index that only grew', function()
{
  assert.deepEqual(checkIndex(indexOf(1000), indexOf(1400)), []);
});

test('fails when main\'s index cannot be read, as there is nothing to compare with', function()
{
  assert.match(checkIndex('{', indexOf(1000))[0], /main's index is not valid JSON/);
});
