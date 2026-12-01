/**
 * Domain unit tests for the turn-discipline guard.
 *
 * The guard watches the tool calls a turn has already made and decides
 * whether the model is stalling: reading and re-reading without changing
 * anything, or making the same call over and over. It is a pure function
 * over the calls the turn has made, so it can be exercised without the
 * host.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  DEFAULT_EXPLORE_STALL_THRESHOLD,
  DEFAULT_REPEAT_STALL_THRESHOLD,
  assessTurnDiscipline,
  isReadTool,
  isWriteTool,
  toolNameTokens,
} from './turn-discipline.js';

describe('toolNameTokens', () => {
  it('splits separators and camelCase into words', () => {
    assert.deepEqual(toolNameTokens('read_file'), ['read', 'file']);
    assert.deepEqual(toolNameTokens('readFile'), ['read', 'file']);
    assert.deepEqual(toolNameTokens('semantic_search'), ['semantic', 'search']);
  });
});

describe('isWriteTool', () => {
  it('treats the editing tools as writes', () => {
    assert.equal(isWriteTool('edit'), true);
    assert.equal(isWriteTool('edit_file'), true);
    assert.equal(isWriteTool('apply_patch'), true);
    assert.equal(isWriteTool('create_file'), true);
    assert.equal(isWriteTool('replace_in_file'), true);
  });

  it('treats a reading tool as not a write', () => {
    assert.equal(isWriteTool('view'), false);
    assert.equal(isWriteTool('grep'), false);
    assert.equal(isWriteTool('read_bash'), false);
  });

  it('does not count a sub-agent dispatch as a write to the repo', () => {
    assert.equal(isWriteTool('write_agent'), false);
    assert.equal(isWriteTool('task'), false);
  });
});

describe('isReadTool', () => {
  it('treats the inspection tools as reads', () => {
    assert.equal(isReadTool('view'), true);
    assert.equal(isReadTool('grep'), true);
    assert.equal(isReadTool('glob'), true);
    assert.equal(isReadTool('read_bash'), true);
    assert.equal(isReadTool('semantic_search'), true);
  });

  it('does not treat an editing tool as a read', () => {
    assert.equal(isReadTool('edit'), false);
    assert.equal(isReadTool('create_file'), false);
  });

  it('does not mistake a name that merely contains a read word', () => {
    assert.equal(isReadTool('catalog'), false);
    assert.equal(isReadTool('delete_session'), false);
  });
});

describe('assessTurnDiscipline', () => {
  it('leaves a turn that edits alone', () => {
    const verdict = assessTurnDiscipline([{ name: 'view' }, { name: 'view' }, { name: 'edit' }]);
    assert.equal(verdict.stalled, false);
    assert.equal(verdict.directive, undefined);
  });

  it('leaves a short read-only turn alone', () => {
    const verdict = assessTurnDiscipline([{ name: 'view' }, { name: 'grep' }]);
    assert.equal(verdict.stalled, false);
  });

  it('flags a turn that reads many times and never edits', () => {
    const calls = Array.from({ length: DEFAULT_EXPLORE_STALL_THRESHOLD }, () => ({ name: 'view' }));
    const verdict = assessTurnDiscipline(calls);
    assert.equal(verdict.stalled, true);
    assert.ok(verdict.directive, 'expected a directive');
    assert.match(verdict.directive ?? '', /edit/i);
  });

  it('flags a turn that makes the same call over and over', () => {
    const calls = Array.from({ length: DEFAULT_REPEAT_STALL_THRESHOLD }, () => ({
      name: 'markdownlint',
      input: { args: ['**/*.md'] },
    }));
    const verdict = assessTurnDiscipline(calls);
    assert.equal(verdict.stalled, true);
    assert.match(verdict.directive ?? '', /markdownlint/);
  });

  it('does not flag the same tool called with different arguments', () => {
    const calls = Array.from({ length: DEFAULT_REPEAT_STALL_THRESHOLD + 1 }, (_, i) => ({
      name: 'grep',
      input: { pattern: `needle-${String(i)}` },
    }));
    const verdict = assessTurnDiscipline(calls);
    assert.equal(verdict.stalled, false);
  });

  it('counts a write as ending the read run', () => {
    const half = Math.floor(DEFAULT_EXPLORE_STALL_THRESHOLD / 2);
    const calls = [
      ...Array.from({ length: half }, () => ({ name: 'view' })),
      { name: 'edit' },
      ...Array.from({ length: half }, () => ({ name: 'view' })),
    ];
    const verdict = assessTurnDiscipline(calls);
    assert.equal(verdict.stalled, false);
    assert.equal(verdict.readRun, half);
  });

  it('honours a custom threshold', () => {
    const verdict = assessTurnDiscipline([{ name: 'view' }, { name: 'view' }, { name: 'view' }], {
      exploreStallThreshold: 3,
    });
    assert.equal(verdict.stalled, true);
  });
});
