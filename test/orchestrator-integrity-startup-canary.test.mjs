// P2-11: the startup canary barrier must be awaited by every concurrent
// pre-step, and a failed verification must be retryable instead of being
// recorded as already checked.
import test from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../lib/registration.js';
import { ERROR_SUMMARY_MAX, redactCredentialShapes, safeErrorDto } from '../lib/error-boundary.js';

function fixture(config = {}) {
  const listeners = new Map();
  const ctx = {
    dynamicCordisRunner: {},
    tools: { register: () => {} },
    systemPrompt: { section: () => {} },
    on: (event, listener) => listeners.set(event, listener),
    logger: { warn: () => {} },
  };
  const core = apply(ctx, { startupDrift: false, memory: {}, eventBridge: {}, ...config });
  return { core, listeners, preStep: listeners.get('agent/pre-step') };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const agent = { id: 'startup-canary-agent' };
const wait = () => new Promise((resolve) => setImmediate(resolve));

test('a second concurrent pre-step waits for the startup canary instead of skipping it', async () => {
  const { core, preStep } = fixture();
  const calls = [];
  const gate = deferred();
  core.verifyStartupCanary = async (who) => { calls.push(who.id); return gate.promise; };

  const steps = [];
  const first = preStep({ agent }, () => steps.push('first'));
  const second = preStep({ agent }, () => steps.push('second'));
  await wait();
  assert.deepEqual(calls, [agent.id], 'the verification is shared, not duplicated');
  assert.deepEqual(steps, [], 'neither step continues while the canary is being verified');

  gate.resolve({ status: 'none' });
  await Promise.all([first, second]);
  assert.deepEqual(steps.sort(), ['first', 'second'], 'both steps continue only after the barrier settles');
  assert.deepEqual(calls, [agent.id], 'the settled check is not repeated');
});

test('a failed startup canary is retried by the next pre-step', async () => {
  const { core, preStep } = fixture();
  let attempts = 0;
  core.verifyStartupCanary = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('canary verification failed');
    return { status: 'verified' };
  };

  await assert.rejects(preStep({ agent }, () => {}), /canary verification failed/);
  assert.equal(attempts, 1);

  let continued = false;
  await preStep({ agent }, () => { continued = true; });
  assert.equal(attempts, 2, 'a failure does not mark the startup check as done');
  assert.equal(continued, true);
});

// The pre-step flush is the same durable write the tool wrapper performs, and
// its rejection reaches the same place a tool error does: the host renders it
// into the session record the model re-reads. A domain-store message can quote
// a credential, so this edge crosses the one projection too. Pre-fix the raw
// text (`token: hunter2`) reached the caller in cleartext while the tool edge
// redacted the identical failure.
test('a pre-step flush failure crosses the redaction boundary instead of surfacing raw text', async () => {
  const raw = 'flush failed for token: hunter2 in /private/state.json';
  const { preStep } = fixture({ domainStorage: { flush: async () => { throw new Error(raw); } } });
  let continued = false;
  await assert.rejects(preStep({ agent }, () => { continued = true; }), (error) => {
    assert.equal(error.message.includes('hunter2'), false, `the credential must not reach the caller: ${error.message}`);
    assert.match(error.message, /\[redacted\]/, 'the projection keeps the marker');
    assert.equal(error.errorCategory, 'cleanup-or-rollback', 'the same phase the tool wrapper records for this failure');
    assert.match(error.errorDigest, /^sha256:[a-f0-9]{16}$/, 'the failure stays comparable through its digest');
    return true;
  });
  assert.equal(continued, false, 'a failed flush still stops the step');
});

// The canary pre-step is the other rejection this listener can raise, and it is
// raised *before* the flush further down: `ensureStartupCanary()` awaits
// `verifyStartupCanary()`, which reads the durable promotion journal. A journal
// whose phase cannot be classified is refused by `assertJournalRecoverable()`
// (lib/orchestrator.js:4845) with a message string that carries the unrecognised
// phase and the state directory. Pre-fix that rejection reached the host - and
// therefore the session record the model re-reads on every later request - as the
// original error object, while the flush further down already crossed
// `redactedToolError`. The text is foreign (it comes from the journal, not from
// this bundle), so it crosses the one projection like every other tool-facing
// failure: bounded, classified, with its code, name and digest kept.
//
// The base text below is the one the production branch builds. It is constructed
// here instead of by writing a damaged journal, because the property under test is
// this pre-step edge's projection, not the recovery flow that produces the text.
// The trailing credential-shaped assignment is this case's own addition: the
// journal text carries none, and the property it exercises is that this edge runs
// the boundary's credential rule table, not only its length bound.
//
// The state directory in that text stays, and that is by design rather than an
// accepted leak: `lib/error-boundary.js` reduces paths (`TOOL_FAILURE_PATH` /
// `TOOL_FAILURE_QUOTED_PATH`) only on the way into `toolFailurePatternDigest`,
// which is the *grouping* identity that merges equivalent failures; `errorSummary`
// guarantees a bound and credential redaction, and nothing else. This edge is that
// same projection, so it neither adds nor drops a path scrubber, and the assertions
// below state what the boundary does guarantee instead of what it does not.
test('an unclassified canary journal phase crosses the same projection as the flush', async () => {
  const stateDir = '/home/example/.dsh/storages/evolution/state/promotions/0123456789ab/experiment-7';
  const raw = `Evolution promotion journal recovery refused: unrecognised promotion journal phase "canary-observe"; journal preserved at ${stateDir}; token: hunter2`;
  const failure = new Error(raw);
  failure.code = 'E_PROMOTION_JOURNAL_STATE_UNKNOWN';
  const { core, preStep } = fixture();
  core.verifyStartupCanary = async () => { throw failure; };

  let continued = false;
  await assert.rejects(preStep({ agent }, () => { continued = true; }), (error) => {
    // Same boundary, not a second rule set: the message is exactly what the one
    // entry point produces for this text - the DTO summary (which carries the
    // phase classification) and, separately, the credential scrubber's own output
    // truncated at the scrubber's own bound.
    assert.equal(error.message, safeErrorDto(failure, 'startup-canary').errorSummary);
    assert.equal(error.message, redactCredentialShapes(raw).slice(0, ERROR_SUMMARY_MAX),
      'the text is the scrubber output cut at its own bound, so it crossed the one boundary');
    assert.ok(error.message.length <= ERROR_SUMMARY_MAX,
      `the message is bounded by the projection's own bound, got ${error.message.length}`);
    assert.equal(error.message.includes('hunter2'), false, `a credential shape must not reach the caller: ${error.message}`);
    assert.match(error.message, /\[redacted\]/, 'the projection keeps the marker, so redaction is visible');
    assert.equal(error.message.includes('unrecognised promotion journal phase'), true, 'the structural part stays diagnosable');
    assert.equal(error.code, 'E_PROMOTION_JOURNAL_STATE_UNKNOWN', 'callers that branch on the code still see it');
    assert.equal(error.name, 'Error');
    assert.equal(error.errorCategory, 'durable-promotion', 'a journal failure is classified as one');
    assert.match(error.errorDigest, /^sha256:[a-f0-9]{16}$/, 'distinct failures stay distinguishable');
    assert.equal(error.errorLength, raw.length, 'the measured length of the original text survives the bound');
    return true;
  });
  assert.equal(continued, false, 'a refused journal still stops the step');
});

// Whatever the producer appends to that message, only a bounded prefix can reach
// the session record. The producer is `lib/orchestrator.js` (G2's write path) and
// it appends the absolute state directory after the phase. That directory is kept
// while it fits inside the bound, for the reason stated above: the boundary's path
// reduction feeds `toolFailurePatternDigest` only, so `errorSummary` is a credential
// boundary plus a length bound and never a path scrubber (the flush test above
// shows the same fact for `/private/state.json`). What this edge does guarantee,
// and what this case pins, is that the text is cut at `ERROR_SUMMARY_MAX` instead
// of being rethrown whole.
test('a canary rejection whose text exceeds the bound is cut instead of rethrown whole', async () => {
  const stateDir = `/${'deeply-nested-segment/'.repeat(12)}promotions`;
  const raw = `Evolution promotion journal recovery refused: unrecognised promotion journal phase "canary-observe"; journal preserved at ${stateDir}`;
  assert.ok(raw.length > ERROR_SUMMARY_MAX, 'the fixture must exceed the bound for this case to mean anything');
  const failure = new Error(raw);
  const { core, preStep } = fixture();
  core.verifyStartupCanary = async () => { throw failure; };

  await assert.rejects(preStep({ agent }, () => {}), (error) => {
    assert.equal(error.message.length, ERROR_SUMMARY_MAX);
    assert.equal(error.message.includes(stateDir), false, 'the tail of the producer text does not reach the caller');
    assert.equal(error.errorDigest, safeErrorDto(failure, 'startup-canary').errorDigest, 'the digest still describes the whole original text');
    return true;
  });
});
