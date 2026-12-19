// Fork prover (design 5.24.9, evidence G22): decides whether the CALLING session's history contains the completed
// `vs_start` tool part of a Run (same callID, output carries the Run token). The core hands in what it journaled
// (callID + token); this module only reads the caller's history through the runtime.
//
//   forkProver(callerSid, { callID, token })  -> Promise<boolean>
//   forkProver(callerSid)                     -> Promise<Array<{ callID, messageID, output }>>   (all completed vs_start parts)
//
// A token typed as plain text, or printed by another tool, does not match (G22): the tool name, the callID, the
// `completed` status and the token must all be on the same tool part. The owner itself also matches; excluding
// the owner is the core's job.

export function createForkProver({ runtime, toolName = "vs_start", log = () => {} } = {}) {
  return async function forkProver(callerSid, expect) {
    let parts;
    try {
      parts = await runtime.completedToolParts(callerSid, toolName);
    } catch (e) {
      log(`forkProver: history of ${callerSid} unreadable: ${e?.message ?? e}`);
      return expect ? false : [];
    }
    if (!expect) return parts;
    const { callID, token } = expect;
    if (!callID || !token) return false;
    return parts.some((p) => p.callID === callID && p.output.includes(token));
  };
}
