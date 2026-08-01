import { WorkflowEdge, WorkflowNode } from '../../types'

export interface WorkflowGraph {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

/**
 * Every editor mutation is represented as a reversible command.
 * The history stores commands (behaviour), rather than raw graph snapshots.
 */
export interface WorkflowCommand {
  readonly label: string
  execute(graph: WorkflowGraph): WorkflowGraph
  undo(graph: WorkflowGraph): WorkflowGraph
}

export class UpdateNodesCommand implements WorkflowCommand {
  constructor(
    public readonly label: string,
    private readonly before: WorkflowNode[],
    private readonly after: WorkflowNode[],
  ) {}

  execute(graph: WorkflowGraph): WorkflowGraph {
    return { ...graph, nodes: this.after }
  }

  undo(graph: WorkflowGraph): WorkflowGraph {
    return { ...graph, nodes: this.before }
  }
}

export class UpdateEdgesCommand implements WorkflowCommand {
  constructor(
    public readonly label: string,
    private readonly before: WorkflowEdge[],
    private readonly after: WorkflowEdge[],
  ) {}

  execute(graph: WorkflowGraph): WorkflowGraph {
    return { ...graph, edges: this.after }
  }

  undo(graph: WorkflowGraph): WorkflowGraph {
    return { ...graph, edges: this.before }
  }
}

export class UpdateGraphCommand implements WorkflowCommand {
  constructor(
    public readonly label: string,
    private readonly before: WorkflowGraph,
    private readonly after: WorkflowGraph,
  ) {}

  execute(): WorkflowGraph {
    return this.after
  }

  undo(): WorkflowGraph {
    return this.before
  }
}
