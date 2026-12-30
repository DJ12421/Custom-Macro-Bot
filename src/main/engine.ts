import type { RunLog, WindowInfo, Workflow, WorkflowEdge, WorkflowNode } from '../shared/workflow';
import { setTimeout as sleep } from 'node:timers/promises';
import { captureRegion, containsColor, containsText } from './capabilities/screen';
import { performAction, releaseAllInput } from './capabilities/input';
import { focusTarget, resolveTarget } from './capabilities/windows';

export class WorkflowEngine {
  private controller: AbortController | undefined;
  constructor(
    private log: (entry: RunLog) => void,
    private state: (running: boolean, nodeId?: string) => void,
  ) {}
  get running() {
    return !!this.controller;
  }
  stop() {
    this.controller?.abort(new Error('Execution canceled'));
  }
  async run(workflow: Workflow, selection?: WindowInfo) {
    if (this.running) throw new Error('Another workflow is already running');
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const nodes = new Map(workflow.nodes.map((n) => [n.id, n]));
    const routes = new Map<string, Map<WorkflowEdge['outcome'], string>>();
    const loops = new Map<string, { count: number; started: number }>();
    let node: WorkflowNode | undefined = workflow.nodes.find((n) => n.type === 'start');
    try {
      this.state(true);
      for (const edge of workflow.edges) {
        const outcomes = routes.get(edge.source) ?? new Map<WorkflowEdge['outcome'], string>();
        if (outcomes.has(edge.outcome))
          throw new Error(
            `Multiple '${edge.outcome}' routes from ${nodes.get(edge.source)?.label ?? edge.source}`,
          );
        outcomes.set(edge.outcome, edge.target);
        routes.set(edge.source, outcomes);
      }
      const target = await focusTarget(workflow.target, selection);
      this.emit('info', `Starting in ${workflow.safety.countdownSeconds}s`);
      await sleep(workflow.safety.countdownSeconds * 1000, undefined, { signal });
      while (node) {
        signal.throwIfAborted();
        this.state(true, node.id);
        this.emit('info', node.label, node.id);
        let outcome: WorkflowEdge['outcome'] = 'next';
        if (node.type === 'stop') break;
        const win = await resolveTarget(target);
        signal.throwIfAborted();
        if (node.type === 'delay') await sleep(node.milliseconds, undefined, { signal });
        if (node.type === 'action') await performAction(node, win, signal);
        if (node.type === 'detectColor' || node.type === 'detectText') {
          outcome = (await this.detect(node, target, signal)) ? 'found' : 'notFound';
        }
        if (node.type === 'loop') {
          const value = loops.get(node.id) ?? { count: 0, started: performance.now() };
          value.count++;
          loops.set(node.id, value);
          outcome =
            node.infinite ||
            (value.count < node.maxIterations &&
              performance.now() - value.started < node.maxDurationMs)
              ? 'repeat'
              : 'done';
          if (outcome === 'repeat') await sleep(0, undefined, { signal });
          if (outcome === 'done') loops.delete(node.id);
        }
        const targetId = routes.get(node.id)?.get(outcome);
        if (!targetId) throw new Error(`No '${outcome}' route from ${node.label}`);
        node = nodes.get(targetId);
      }
      this.emit('info', 'Workflow completed');
    } catch (error) {
      if (signal.aborted) this.emit('info', 'Workflow stopped');
      else {
        this.emit('error', error instanceof Error ? error.message : String(error), node?.id);
        throw error;
      }
    } finally {
      try {
        await releaseAllInput();
      } finally {
        this.controller = undefined;
        this.state(false);
      }
    }
  }
  private async detect(
    node: Extract<WorkflowNode, { type: 'detectColor' | 'detectText' }>,
    target: Awaited<ReturnType<typeof focusTarget>>,
    signal: AbortSignal,
  ) {
    const deadline = performance.now() + node.timeoutMs;
    do {
      signal.throwIfAborted();
      const win = await resolveTarget(target);
      const png = await captureRegion(win, node.region);
      const found =
        node.type === 'detectColor'
          ? containsColor(png, node.color, node.tolerance)
          : await containsText(png, node.text, node.confidence, signal);
      signal.throwIfAborted();
      if (found) return true;
      const remaining = deadline - performance.now();
      if (remaining > 0) await sleep(Math.min(node.pollMs, remaining), undefined, { signal });
    } while (performance.now() < deadline);
    return false;
  }
  private emit(level: RunLog['level'], message: string, nodeId?: string) {
    this.log({
      timestamp: new Date().toISOString(),
      level,
      message,
      ...(nodeId ? { nodeId } : {}),
    });
  }
}
