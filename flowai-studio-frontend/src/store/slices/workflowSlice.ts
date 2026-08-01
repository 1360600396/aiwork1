import { StateCreator } from 'zustand'
import { Workflow, WorkflowNode, WorkflowEdge, NodeExecution, ExecutionLog, TokenUsage, WorkflowExecutionSummary } from '../../types'
import request from '../../utils/axios'
import { 
  OnNodesChange, 
  OnEdgesChange, 
  OnConnect, 
  applyNodeChanges, 
  applyEdgeChanges, 
  addEdge 
} from '@xyflow/react'

import { createParser } from 'eventsource-parser'
import {
  UpdateEdgesCommand,
  UpdateGraphCommand,
  UpdateNodesCommand,
  WorkflowCommand,
} from '../commands/workflowCommands'

export interface WorkflowSlice {
  workflows: Workflow[]
  currentWorkflow: Workflow | null
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  selectedNode: WorkflowNode | null
  canvasZoom: number
  executionStates: Record<string, NodeExecution>
  executionStatus: string | null
  isLoading: boolean
  historyPast: WorkflowCommand[]
  historyFuture: WorkflowCommand[]
  currentExecutionId: string | null
  currentTraceId: string | null
  executionLogs: ExecutionLog[]
  executionUsage: TokenUsage
  executionHistory: WorkflowExecutionSummary[]
  
  // Actions
  setWorkflows: (workflows: Workflow[]) => void
  setCurrentWorkflow: (workflow: Workflow | null) => void
  setNodes: (nodes: WorkflowNode[]) => void
  setEdges: (edges: WorkflowEdge[]) => void
  onNodesChange: OnNodesChange<WorkflowNode>
  onEdgesChange: OnEdgesChange<WorkflowEdge>
  onConnect: OnConnect
  setSelectedNode: (node: WorkflowNode | null) => void
  updateNodeData: (nodeId: string, data: any) => void
  setCanvasZoom: (zoom: number) => void
  setExecutionState: (nodeId: string, state: NodeExecution) => void
  setExecutionStatus: (status: string | null) => void
  setExecutionStates: (states: Record<string, NodeExecution>) => void
  fetchWorkflows: (appId: string) => Promise<Workflow[]>
  fetchWorkflowById: (id: string) => Promise<Workflow>
  createWorkflow: (appId: string, data: { name: string; description?: string; nodes?: any[]; edges?: any[] }) => Promise<Workflow>
  updateWorkflow: (id: string, data: Partial<Workflow>) => Promise<Workflow>
  saveWorkflow: (id: string, data: { nodes: WorkflowNode[]; edges: WorkflowEdge[] }) => Promise<Workflow>
  runWorkflow: (workflowId: string) => Promise<any>
  streamRunWorkflow: (workflowId: string, inputs: Record<string, any>) => Promise<void>
  deleteWorkflow: (id: string) => Promise<void>
  clearExecutionStates: () => void
  executeCommand: (command: WorkflowCommand) => void
  undo: () => void
  redo: () => void
  duplicateSelected: () => void
  deleteSelected: () => void
  cancelExecution: () => Promise<void>
  fetchExecutionHistory: (workflowId: string) => Promise<void>
}

let activeStreamController: AbortController | null = null
let dragStartNodes: WorkflowNode[] | null = null
const emptyUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCost: 0 }
const HISTORY_LIMIT = 50

const findSelectedNode = (
  selectedNode: WorkflowNode | null,
  nodes: WorkflowNode[],
): WorkflowNode | null => {
  if (!selectedNode) return null
  return nodes.find((node) => node.id === selectedNode.id) || null
}

export const createWorkflowSlice: StateCreator<WorkflowSlice> = (set, get) => ({
  workflows: [],
  currentWorkflow: null,
  nodes: [],
  edges: [],
  selectedNode: null,
  canvasZoom: 1,
  executionStates: {},
  executionStatus: null,
  isLoading: false,
  historyPast: [],
  historyFuture: [],
  currentExecutionId: null,
  currentTraceId: null,
  executionLogs: [],
  executionUsage: emptyUsage,
  executionHistory: [],

  setWorkflows: (workflows) => set({ workflows }),
  
  setCurrentWorkflow: (workflow) => {
    dragStartNodes = null
    if (workflow) {
      set({
        currentWorkflow: workflow,
        nodes: workflow.nodes,
        edges: workflow.edges,
        selectedNode: null,
        historyPast: [],
        historyFuture: [],
        executionStates: {},
        executionStatus: null,
        currentExecutionId: null,
        currentTraceId: null,
        executionLogs: [],
        executionUsage: emptyUsage,
      })
    } else {
      set({
        currentWorkflow: null,
        nodes: [],
        edges: [],
        selectedNode: null,
        historyPast: [],
        historyFuture: [],
        executionStates: {},
        executionStatus: null,
        currentExecutionId: null,
        currentTraceId: null,
        executionLogs: [],
        executionUsage: emptyUsage,
      })
    }
  },
  
  setNodes: (nodes) => {
    const state = get()
    get().executeCommand(new UpdateNodesCommand('更新节点', state.nodes, nodes))
  },
  
  setEdges: (edges) => {
    const state = get()
    get().executeCommand(new UpdateEdgesCommand('更新连线', state.edges, edges))
  },

  onNodesChange: (changes) => {
    const state = get()
    const nextNodes = applyNodeChanges(changes, state.nodes)
    const positionChanges = changes.filter((change) => change.type === 'position')
    const isOnlyTransientChange = changes.every(
      (change) => change.type === 'select' || change.type === 'dimensions',
    )

    if (isOnlyTransientChange) {
      set({
        nodes: nextNodes,
        selectedNode: findSelectedNode(state.selectedNode, nextNodes),
      })
      return
    }

    if (positionChanges.length > 0) {
      const isDragging = positionChanges.some(
        (change) => 'dragging' in change && change.dragging === true,
      )

      if (isDragging) {
        dragStartNodes ||= state.nodes
        set({
          nodes: nextNodes,
          selectedNode: findSelectedNode(state.selectedNode, nextNodes),
        })
        return
      }

      const beforeNodes = dragStartNodes || state.nodes
      dragStartNodes = null
      get().executeCommand(
        new UpdateNodesCommand('移动节点', beforeNodes, nextNodes),
      )
      return
    }

    dragStartNodes = null
    get().executeCommand(
      new UpdateNodesCommand('修改节点', state.nodes, nextNodes),
    )
  },

  onEdgesChange: (changes) => {
    const state = get()
    const nextEdges = applyEdgeChanges(changes, state.edges)
    if (changes.every((change) => change.type === 'select')) {
      set({ edges: nextEdges })
      return
    }
    get().executeCommand(
      new UpdateEdgesCommand('修改连线', state.edges, nextEdges),
    )
  },

  onConnect: (connection) => {
    const state = get()
    get().executeCommand(
      new UpdateEdgesCommand(
        '连接节点',
        state.edges,
        addEdge(connection, state.edges),
      ),
    )
  },
  
  setSelectedNode: (node) => set({ selectedNode: node }),
  
  updateNodeData: (nodeId, data) => {
    const state = get()
    const nextNodes = state.nodes.map((node) =>
      node.id === nodeId ? { ...node, data: { ...node.data, ...data } } : node
    )
    get().executeCommand(
      new UpdateNodesCommand('更新节点配置', state.nodes, nextNodes),
    )
  },
  
  setCanvasZoom: (zoom) => set({ canvasZoom: zoom }),
  
  setExecutionState: (nodeId, state) => {
    set({
      executionStates: {
        ...get().executionStates,
        [nodeId]: state,
      },
    })
  },
  
  setExecutionStatus: (status) => set({ executionStatus: status }),
  
  setExecutionStates: (states) => set({ executionStates: states }),
  
  runWorkflow: async (workflowId) => {
    set({ isLoading: true, executionStatus: 'running', executionStates: {} })
    try {
      const response = await request.post(`/workflows/${workflowId}/run`, { inputs: {} })
      set({ isLoading: false, executionStatus: 'success' })
      return response.data
    } catch (error) {
      set({ isLoading: false, executionStatus: 'failed' })
      throw error
    }
  },

  streamRunWorkflow: async (workflowId, inputs) => {
    set({ executionStatus: 'running', executionStates: {}, executionLogs: [], executionUsage: emptyUsage, currentExecutionId: null, currentTraceId: null })
    activeStreamController = new AbortController()
    
    try {
      const response = await fetch(`/api/workflows/${workflowId}/run/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${localStorage.getItem('token')}`
        },
        body: JSON.stringify({ inputs }),
        signal: activeStreamController.signal,
      })

      if (!response.ok) throw new Error('Stream request failed')

      const reader = response.body?.getReader()
      if (!reader) throw new Error('No reader available')

      const parser = createParser((event) => {
        if (event.type === 'event') {
          try {
            const data = JSON.parse(event.data)
            if (data.type === 'execution_started') {
              set({ currentExecutionId: data.data.executionId, currentTraceId: data.data.traceId })
            } else if (data.type === 'log') {
              set((state) => ({ executionLogs: [...state.executionLogs, data.data] }))
            } else if (data.type === 'node_status') {
              const { nodeId, status, output, error, duration, spanId, usage } = data.data
              set((state) => ({
                executionStates: {
                  ...state.executionStates,
                  [nodeId]: { nodeId, status, output, error, duration, spanId, usage }
                }
              }))
            } else if (data.type === 'done') {
              set({ executionStatus: 'success', executionUsage: data.data.usage || emptyUsage })
            } else if (data.type === 'cancelled') {
              set({ executionStatus: 'stopped' })
            } else if (data.type === 'error') {
              set({ executionStatus: 'failed' })
            }
          } catch (e) {
            console.error('Error parsing SSE data:', e)
          }
        }
      })

      const decoder = new TextDecoder()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        parser.feed(decoder.decode(value))
      }
    } catch (error: any) {
      if (error?.name === 'AbortError') set({ executionStatus: 'stopped' })
      else set({ executionStatus: 'failed' })
      throw error
    } finally {
      activeStreamController = null
    }
  },

  fetchWorkflows: async (appId) => {
    set({ isLoading: true })
    try {
      const response = await request.get(`/workflows/app/${appId}`) as any
      const workflows = (Array.isArray(response.data) ? response.data : []) as Workflow[]
      set({ workflows, isLoading: false })
      return workflows
    } catch (error) {
      set({ isLoading: false })
      set({ workflows: [] })
      throw error
    }
  },

  fetchWorkflowById: async (id) => {
    set({ isLoading: true })
    try {
      const response = await request.get(`/workflows/${id}`) as any
      const workflow = response.data as Workflow
      dragStartNodes = null
      set({
        currentWorkflow: workflow,
        nodes: workflow.nodes || [],
        edges: workflow.edges || [],
        selectedNode: null,
        isLoading: false,
        historyPast: [],
        historyFuture: [],
        executionStates: {},
        executionStatus: null,
        currentExecutionId: null,
        currentTraceId: null,
        executionLogs: [],
        executionUsage: emptyUsage,
      })
      return workflow
    } catch (error) {
      set({ isLoading: false })
      throw error
    }
  },

  createWorkflow: async (appId, data) => {
    set({ isLoading: true })
    try {
      const response = await request.post('/workflows', { ...data, applicationId: appId }) as any
      const workflow = response.data as Workflow
      const currentWorkflows = Array.isArray(get().workflows) ? get().workflows : []
      set({ workflows: [...currentWorkflows, workflow], isLoading: false })
      return workflow
    } catch (error) {
      set({ isLoading: false })
      throw error
    }
  },

  updateWorkflow: async (id, data) => {
    set({ isLoading: true })
    try {
      const response = await request.patch(`/workflows/${id}`, data) as any
      const updatedWorkflow = response.data as Workflow
      const currentWorkflows = Array.isArray(get().workflows) ? get().workflows : []
      
      set({
        workflows: currentWorkflows.map((wf) => wf.id === id ? updatedWorkflow : wf),
        currentWorkflow: get().currentWorkflow?.id === id ? updatedWorkflow : get().currentWorkflow,
        isLoading: false,
      })
      
      return updatedWorkflow
    } catch (error) {
      set({ isLoading: false })
      throw error
    }
  },

  saveWorkflow: async (id, data) => {
    set({ isLoading: true })
    try {
      const response = await request.patch(`/workflows/${id}`, data) as any
      const updatedWorkflow = response.data as Workflow
      set({ currentWorkflow: updatedWorkflow, isLoading: false })
      return updatedWorkflow
    } catch (error) {
      set({ isLoading: false })
      throw error
    }
  },

  deleteWorkflow: async (id) => {
    set({ isLoading: true })
    try {
      await request.delete(`/workflows/${id}`)
      set({
        workflows: get().workflows.filter((wf) => wf.id !== id),
        currentWorkflow: get().currentWorkflow?.id === id ? null : get().currentWorkflow,
        isLoading: false,
      })
    } catch (error) {
      set({ isLoading: false })
      throw error
    }
  },

  clearExecutionStates: () => set({ executionStates: {}, executionLogs: [], executionUsage: emptyUsage }),

  executeCommand: (command) => {
    const state = get()
    const graph = command.execute({ nodes: state.nodes, edges: state.edges })
    set({
      ...graph,
      selectedNode: findSelectedNode(state.selectedNode, graph.nodes),
      historyPast: [...state.historyPast, command].slice(-HISTORY_LIMIT),
      historyFuture: [],
    })
  },

  undo: () => {
    const state = get()
    const command = state.historyPast[state.historyPast.length - 1]
    if (!command) return
    dragStartNodes = null
    const graph = command.undo({ nodes: state.nodes, edges: state.edges })
    set({
      ...graph,
      selectedNode: findSelectedNode(state.selectedNode, graph.nodes),
      historyPast: state.historyPast.slice(0, -1),
      historyFuture: [command, ...state.historyFuture].slice(0, HISTORY_LIMIT),
    })
  },

  redo: () => {
    const state = get()
    const command = state.historyFuture[0]
    if (!command) return
    dragStartNodes = null
    const graph = command.execute({ nodes: state.nodes, edges: state.edges })
    set({
      ...graph,
      selectedNode: findSelectedNode(state.selectedNode, graph.nodes),
      historyPast: [...state.historyPast, command].slice(-HISTORY_LIMIT),
      historyFuture: state.historyFuture.slice(1),
    })
  },

  duplicateSelected: () => {
    const state = get()
    const selected = state.nodes.filter((node) => node.selected)
    if (!selected.length) return
    const idMap = new Map(selected.map((node) => [node.id, `${node.type}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`]))
    const copies = selected.map((node) => ({ ...node, id: idMap.get(node.id)!, position: { x: node.position.x + 40, y: node.position.y + 40 }, selected: true }))
    const copiedEdges = state.edges.filter((edge) => idMap.has(edge.source) && idMap.has(edge.target)).map((edge) => ({ ...edge, id: `edge_${Date.now()}_${Math.random()}`, source: idMap.get(edge.source)!, target: idMap.get(edge.target)! }))
    get().executeCommand(
      new UpdateGraphCommand(
        '复制节点',
        { nodes: state.nodes, edges: state.edges },
        {
          nodes: [...state.nodes.map((node) => ({ ...node, selected: false })), ...copies],
          edges: [...state.edges, ...copiedEdges],
        },
      ),
    )
  },

  deleteSelected: () => {
    const state = get()
    const ids = new Set(state.nodes.filter((node) => node.selected).map((node) => node.id))
    if (!ids.size && !state.edges.some((edge) => edge.selected)) return
    get().executeCommand(
      new UpdateGraphCommand(
        '删除选中内容',
        { nodes: state.nodes, edges: state.edges },
        {
          nodes: state.nodes.filter((node) => !ids.has(node.id)),
          edges: state.edges.filter(
            (edge) => !edge.selected && !ids.has(edge.source) && !ids.has(edge.target),
          ),
        },
      ),
    )
  },

  cancelExecution: async () => {
    const executionId = get().currentExecutionId
    if (executionId) await request.post(`/workflows/executions/${executionId}/cancel`)
    activeStreamController?.abort()
    set({ executionStatus: 'stopped' })
  },

  fetchExecutionHistory: async (workflowId) => {
    const response = await request.get(`/workflows/${workflowId}/executions`) as any
    set({ executionHistory: Array.isArray(response.data) ? response.data : [] })
  },
})
