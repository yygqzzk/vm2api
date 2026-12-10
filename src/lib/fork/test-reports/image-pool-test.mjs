import { randomUUID } from 'node:crypto'

// The scheduled loopback and the Node protocol handler share this process. A public
// master-key pin alone cannot claim the one-use recovery test exception.
const scheduled = new Map()

export async function withImagePoolTest(vmId, run) {
  const sessionId = randomUUID()
  scheduled.set(sessionId, vmId)
  try {
    return await run(sessionId)
  } finally {
    scheduled.delete(sessionId)
  }
}

export function takeImagePoolTest(vmId, sessionId) {
  return !!vmId && scheduled.get(sessionId) === vmId && scheduled.delete(sessionId)
}
