import type { IPty } from "node-pty";

interface WindowsPtyAgent {
  inSocket: { destroy(): void };
  _conoutSocketWorker: { dispose(): void };
  kill(): void;
}

export function createWindowsPtyControl(pty: IPty) {
  const agent = (pty as IPty & { _agent: WindowsPtyAgent })._agent;
  let closed = false;

  return {
    kill() {
      if (!closed) {
        closed = true;
        agent.kill();
      }
    },
    dispose() {
      closed = true;
      agent.inSocket.destroy();
      agent._conoutSocketWorker.dispose();
    },
  };
}
