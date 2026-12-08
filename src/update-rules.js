'use strict';

// When a downloaded update may restart the Launcher. Kept free of Electron so
// it can be tested.
//
// A restart in the middle of a call would drop it, so while a call is being
// made, ringing or held, "Restart to update" waits: the update installs the
// moment the call ends, exactly as it would have.
//   status: the updater's status ('ready' when downloaded)
//   eligible: a packaged build that can install its own updates
//   inCall: calls.busy()
// Returns 'install' | 'wait' | 'none'.
function installDecision({ status, eligible, inCall }) {
  if (status !== 'ready' || !eligible) return 'none';
  return inCall ? 'wait' : 'install';
}

module.exports = { installDecision };
