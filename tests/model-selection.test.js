const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defaultModel, resolveModel, modelLabel } = require('../model-selection');

test('default compares numeric versions without reordering the catalog', () => {
  const models = ['gpt-6-sol', 'gpt-5.6-terra', 'gpt-6.2-terra', 'gpt-6.10-terra', 'gpt-6-terra'].map(slug => ({ slug }));
  const original = models.slice();
  assert.equal(defaultModel(models), 'gpt-6.10-terra');
  assert.deepEqual(models, original);
  assert.equal(resolveModel(models, 'gpt-6-sol', false), 'gpt-6.10-terra');
  assert.equal(resolveModel(models, 'gpt-6-sol', true), 'gpt-6-sol');
  assert.equal(resolveModel(models, 'missing', true), 'gpt-6.10-terra');
});

test('display names identify Terra and versions; no Terra falls back to first listed', () => {
  const models = [{ slug: 'first', displayName: 'GPT-6.1 Sol' },
    { slug: 'middle', displayName: 'GPT-5.6 Terra' }, { slug: 'newest', displayName: 'GPT-6.1 Terra' }];
  assert.equal(defaultModel(models), 'newest');
  assert.equal(modelLabel(models[2], 'newest'), 'GPT-6.1 Terra · 중급(기본)');
  assert.equal(defaultModel([models[0], { slug: 'gpt-7-astra' }]), 'first');
  assert.equal(defaultModel([]), '');
});
