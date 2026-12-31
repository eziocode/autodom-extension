// Calls of one client leave for the browser in the order they came. That is so by itself until a
// call has to wait before it leaves, as an upload whose files are checked: then the calls after it
// queue up here. Each client has its own queue, so nobody waits for another client's upload.

export function createCallOrder() {
  const last = new Map(); // client -> settles when the last of its waiting calls has left

  return {
    isWaiting: (client) => last.has(client),

    /**
     * Calls send(what `ready` gave) once every call before this one has left, and resolves to what
     * send returns. The next call waits until this one has left, not for its answer. `ready` has to
     * settle in a limited time of its own: no call then waits longer than that, whatever is before it.
     */
    take(client, send, ready) {
      const before = last.get(client);
      let answer;
      const left = (async () => {
        await before;
        const value = await ready;
        try {
          answer = Promise.resolve(send(value));
        } catch (err) {
          answer = Promise.reject(err);
        }
        answer.catch(() => {}); // reported below
      })();
      const gone = left.catch(() => {});
      last.set(client, gone);
      void gone.then(() => {
        if (last.get(client) === gone) last.delete(client);
      });
      return left.then(() => answer);
    },
  };
}
