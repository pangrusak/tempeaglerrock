/* Isolated worker used by the Chromebook offline POC.
 * It does not touch the game runtime. It verifies that a worker can be loaded
 * from Cache Storage and exchange data with the page through SharedArrayBuffer
 * and Atomics.
 */

self.addEventListener("message", (event) => {
  const message = event.data || {};
  if (message.type !== "check") return;

  try {
    if (typeof SharedArrayBuffer !== "function") {
      throw new Error("SharedArrayBuffer is unavailable in the worker");
    }
    if (!(message.buffer instanceof SharedArrayBuffer)) {
      throw new Error("worker did not receive a SharedArrayBuffer");
    }
    if (!Number.isInteger(message.expected)) {
      throw new Error("worker did not receive the expected page value");
    }

    const words = new Int32Array(message.buffer, 0, 4);
    const observed = Atomics.load(words, 0);
    if (observed !== message.expected) {
      throw new Error(`worker read ${observed} from page, expected ${message.expected}`);
    }

    Atomics.store(words, 0, 42);
    Atomics.store(words, 1, 0x1234);
    Atomics.notify(words, 0);

    self.postMessage({
      type: "check-result",
      ok: true,
      observed,
      value: 42,
      marker: 0x1234,
      crossOriginIsolated: self.crossOriginIsolated,
      sharedArrayBuffer: typeof SharedArrayBuffer,
      atomics: typeof Atomics.add
    });
  } catch (error) {
    self.postMessage({
      type: "check-result",
      ok: false,
      error: String(error && error.message || error),
      crossOriginIsolated: self.crossOriginIsolated,
      sharedArrayBuffer: typeof SharedArrayBuffer,
      atomics: typeof Atomics.add
    });
  }
});
