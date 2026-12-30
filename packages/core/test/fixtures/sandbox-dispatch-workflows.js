// Calls the sandbox activities the way the sandbox provider does: by name, on the shard's queue.
const { ActivityCancellationType, proxyActivities } = require('@temporalio/workflow');

const activities = () =>
  proxyActivities({
    taskQueue: 'agent-sandbox-0',
    scheduleToStartTimeout: '30 seconds',
    startToCloseTimeout: '1 minute',
    heartbeatTimeout: '3 seconds',
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    retry: { maximumAttempts: 1 },
  });

exports.allSandboxActivities = async function allSandboxActivities() {
  const sandbox = activities();
  return [
    await sandbox.prepareWorkspace({ step: 'prepare' }),
    await sandbox.runAgent({ step: 'run' }),
    await sandbox.verifyWorkspace({ step: 'verify' }),
    await sandbox.snapshotWorkspace({ step: 'snapshot' }),
    await sandbox.cleanupWorkspace({ step: 'cleanup' }),
  ];
};

exports.oneAgentRun = async function oneAgentRun() {
  return activities().runAgent({ step: 'run' });
};
