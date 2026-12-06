/**
 * Benchmark probe: drive complete Web turns from inside the Web-profile host.
 *
 * The official Web UI reaches the agent loop through the `sessionController`
 * Remote service (`create` then `prompt`). This probe calls the very same host
 * methods, so a measured turn contains the real agent loop, the real tool
 * execution and the real profile composition; only the browser render and the
 * `/api/remote.mux` WebSocket carriage are absent.
 *
 * The model is a deterministic loopback stub patched in through `llm-deepseek`,
 * so every turn runs the same three model rounds: one successful real `read`,
 * one failing `read` (the error path), then final text.
 *
 * The probe reports raw host-side timestamps only. Stub attribution stays with
 * the runner, which owns the stub process and never lets a host sample absorb
 * stub time.
 */
export const inject = ['sessionController', 'agents', 'sessions', 'tools'];

export function apply(ctx) {
  const evolutionTools = () => {
    try {
      return ctx.get('tools').schemas().filter((tool) => tool.name.startsWith('evolution_')).map((tool) => tool.name);
    } catch {
      return [];
    }
  };

  const hostIdentity = () => ({
    // Read from the live host, so the runner proves that A and B really differ
    // instead of assuming it.
    evolutionService: Boolean(ctx.get('evolution')),
    experienceService: Boolean(ctx.get('evolutionExperience')),
    evolutionTools: evolutionTools(),
    toolCount: ctx.get('tools').schemas().length,
    hmr: Boolean(ctx.get('hmr')),
  });

  const receive = (message) => {
    if (message?.op === 'identity') {
      process.send?.({ reply: { id: message.id, identity: hostIdentity() } });
      return;
    }
    if (message?.op !== 'run') return;
    void run(message).then(
      (result) => process.send?.({ reply: { id: message.id, result } }),
      (error) => process.send?.({ reply: { id: message.id, error: String(error?.stack || error) } }),
    );
  };

  ctx.effect(() => {
    process.on('message', receive);
    return () => process.off('message', receive);
  });
  process.send?.({ ready: true, identity: hostIdentity() });

  /** Resolve on the first `idle` that follows an observed `running` for this session. */
  function idleAfterRunning(sessionId) {
    let sawRunning = false;
    let dispose = () => {};
    const done = new Promise((resolve) => {
      dispose = ctx.on('agent/status', (payload) => {
        if (payload?.agent?.session?.id !== sessionId) return;
        if (payload.status === 'running') sawRunning = true;
        else if (payload.status === 'idle' && sawRunning) resolve('idle');
      });
    });
    return { done, dispose: () => dispose() };
  }

  /**
   * Tool timing from the session's own event log. The fixture issues one tool per
   * step, so call and result alternate and an ordered queue pairs them exactly.
   */
  function toolTimeline(sessionId) {
    const events = [];
    const pending = [];
    const off = ctx.on('session/event', (session, event) => {
      if (session?.id !== sessionId) return;
      const at = performance.now();
      if (event?.type === 'tool/call') {
        pending.push({ name: event.data?.name, at });
        events.push({ kind: 'call', at, name: event.data?.name });
      } else if (event?.type === 'tool/result') {
        const call = pending.shift();
        const isError = event.data?.message?.isError === true || event.data?.error !== undefined;
        events.push({ kind: 'result', at, name: call?.name ?? null, durationMs: call === undefined ? null : at - call.at, isError });
      }
    });
    return { events, dispose: () => (typeof off === 'function' ? off() : undefined) };
  }

  async function run(options) {
    // A session created by an earlier call is reused, so warm turns really are
    // consecutive turns of one session in one host process.
    const sessionId = options.sessionId ?? (await ctx.get('sessionController').create({ cwd: options.cwd })).sessionId;
    const selected = await ctx.get('sessionController').selectModel({ sessionId, provider: options.provider, model: options.model });
    const timeline = toolTimeline(sessionId);
    const before = process.memoryUsage();
    const cpuBefore = process.cpuUsage();
    const watcher = idleAfterRunning(sessionId);
    let admittedAt = null;
    const beganAt = performance.now();
    try {
      // `prompt` admits into the inbox and returns immediately, so the turn is
      // bounded by the idle status, not by this promise. It takes the caller's
      // cancellation signal as its second argument, exactly like the Wire call.
      await ctx.get('sessionController').prompt({
        requestId: options.requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: options.prompt }],
      }, new AbortController().signal);
      admittedAt = performance.now();
      await watcher.done;
    } finally {
      watcher.dispose();
    }
    const endedAt = performance.now();
    timeline.dispose();
    const cpu = process.cpuUsage(cpuBefore);
    const after = process.memoryUsage();

    const calls = timeline.events.filter((event) => event.kind === 'call');
    const results = timeline.events.filter((event) => event.kind === 'result');
    return {
      sessionId,
      selected: selected?.selected,
      identity: hostIdentity(),
      sample: {
        // A Web user waits for the whole turn, from submitting to the assistant
        // being idle again; `admitMs` isolates the inbox admission call.
        turnWallMs: endedAt - beganAt,
        admitMs: admittedAt === null ? null : admittedAt - beganAt,
        firstToolCallMs: calls.length > 0 ? calls[0].at - beganAt : null,
        toolCalls: calls.length,
        toolErrors: results.filter((event) => event.isError).length,
        toolMs: results.reduce((total, event) => total + (event.durationMs ?? 0), 0),
        toolCallNames: calls.map((event) => event.name),
        cpuUserMs: cpu.user / 1000,
        cpuSystemMs: cpu.system / 1000,
        rssBeforeMiB: before.rss / 1048576,
        rssAfterMiB: after.rss / 1048576,
        heapUsedBeforeMiB: before.heapUsed / 1048576,
        heapUsedAfterMiB: after.heapUsed / 1048576,
      },
    };
  }
}
