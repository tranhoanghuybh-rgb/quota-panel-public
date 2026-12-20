## EventEmitter Timing in Tests

When testing `EventEmitter` behavior, always register listeners before triggering the action that emits events.

If you call `emit()` before `on()`, `once()`, or `events.once(...)` is attached, the event is lost and the test may hang or fail intermittently.

```js
import { EventEmitter, once } from 'node:events';
import { it } from 'node:test';

it('waits for ready event', async (t) => {
  const emitter = new EventEmitter();

  // GOOD: subscribe first
  const readyPromise = once(emitter, 'ready');

  emitter.emit('ready', { status: 'ok' });

  const [payload] = await readyPromise;
  t.assert.equal(payload.status, 'ok');
});
```

This ordering is critical for reliable tests and avoiding flaky race conditions.
