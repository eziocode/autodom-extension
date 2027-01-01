// A port the system says is free. A fixed or random one can be taken by another test file or
// another run of the suite. Never one a developer's live bridge uses (9876-9880).
import net from "node:net";

// port 0: the system chooses.
export function holdPort(port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

export async function freePort() {
  const server = await holdPort();
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port >= 9876 && port <= 9880 ? freePort() : port;
}
