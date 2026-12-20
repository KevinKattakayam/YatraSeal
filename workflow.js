export class ConflictWorkflow {
  constructor(repository, sfn, stateMachineArn, now = () => new Date().toISOString()) { this.repository = repository; this.sfn = sfn; this.arn = stateMachineArn; this.now = now; }
  async start(id) {
    const row = await this.repository.getConflict(id);
    if (!row) throw Error('Conflict missing');
    if (!['PENDING_START', 'START_FAILED'].includes(row.workflowStatus)) return row;
    if ((row.workflowAttempts || 0) >= 5) throw Error('Workflow start retry limit reached');
    let executionArn;
    try {
      const started = await this.sfn.startExecution({ stateMachineArn: this.arn, name: id, input: JSON.stringify({ conflictId: id }) });
      executionArn = started.executionArn;
    } catch (error) {
      if (error.name === 'ExecutionAlreadyExists') executionArn = `${this.arn.replace(':stateMachine:', ':execution:')}:${id}`;
      else {
      await this.repository.markWorkflowStartFailed(id, this.now());
      throw error;
      }
    }
    return this.repository.markWorkflowStarted(id, executionArn, this.now());
  }
  async recover(limit = 10) {
    const rows = (await this.repository.listConflicts()).filter(c => (['PENDING_START', 'START_FAILED'].includes(c.workflowStatus) && (c.workflowAttempts || 0) < 5) || (c.workflowStatus !== 'AUDIT_RECORDED' && ['ACKNOWLEDGED', 'REVIEWED'].includes(c.reviewStatus) && c.taskToken && c.taskToken !== 'USED' && (c.callbackAttempts || 0) < 5)).slice(0, limit);
    const result = { attempted: rows.length, started: 0, completed: 0, failed: 0 };
    for (const row of rows) try { if (row.taskToken && ['ACKNOWLEDGED', 'REVIEWED'].includes(row.reviewStatus)) { await this.complete(row); result.completed++; } else { await this.start(row.conflictId); result.started++; } } catch { result.failed++; }
    return result;
  }
  async complete(row) {
    if (!row.taskToken || row.taskToken === 'USED') return;
    if ((row.callbackAttempts || 0) >= 5) throw Error('Workflow callback retry limit reached');
    try { await this.sfn.sendTaskSuccess({ taskToken: row.taskToken, output: JSON.stringify({ conflictId: row.conflictId, reviewStatus: row.reviewStatus }) }); }
    catch (error) { await this.repository.updateConflict(row.conflictId, { callbackAttempts: (row.callbackAttempts || 0) + 1, workflowUpdatedAt: this.now() }); throw error; }
    await this.repository.updateConflict(row.conflictId, { taskToken: 'USED', workflowUpdatedAt: this.now() });
  }
  async task(action, id, taskToken) {
    const row = await this.repository.getConflict(id);
    if (!row) throw Error('Conflict missing');
    if (action === 'validate') return { conflictId: id, valid: row.reason === 'DUPLICATE_AFTER_SYNC' };
    if (action === 'wait') { await this.repository.updateConflict(id, { taskToken, workflowStatus: 'REVIEW_REQUIRED', workflowUpdatedAt: this.now() }); return { conflictId: id }; }
    if (action === 'audit') { await this.repository.updateConflict(id, { workflowStatus: 'AUDIT_RECORDED', workflowUpdatedAt: this.now() }); return { conflictId: id, reviewStatus: row.reviewStatus }; }
    throw Error('Unknown workflow action');
  }
}
export async function createWorkflow(repository, region, arn) {
  const { SFNClient, StartExecutionCommand, SendTaskSuccessCommand } = await import('@aws-sdk/client-sfn');
  const client = new SFNClient({ region });
  return new ConflictWorkflow(repository, { startExecution: input => client.send(new StartExecutionCommand(input)), sendTaskSuccess: input => client.send(new SendTaskSuccessCommand(input)) }, arn);
}
