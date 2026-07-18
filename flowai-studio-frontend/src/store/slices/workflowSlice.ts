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
  historyPast: Array<{ nodes: WorkflowNode[]; edges: WorkflowEdge[] }>
  historyFuture: Array<{ nodes: WorkflowNode[]; edges: WorkflowEdge[] }>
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
  undo: () => void
  redo: () => void
  duplicateSelected: () => void
  deleteSelected: () => void
  cancelExecution: () => Promise<void>
  fetchExecutionHistory: (workflowId: string) => Promise<void>
}

let activeStreamController: AbortController | null = null
const emptyUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCost: 0 }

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
    if (workflow) {
      set({ currentWorkflow: workflow, nodes: workflow.nodes, edges: workflow.edges })
    } else {
      set({ currentWorkflow: null, nodes: [], edges: [] })
    }
  },
  
  setNodes: (nodes) => set((state) => ({
    nodes,
    historyPast: [...state.historyPast.slice(-49), { nodes: state.nodes, edges: state.edges }],
    historyFuture: [],
  })),
  
  setEdges: (edges) => set((state) => ({
    edges,
    historyPast: [...state.historyPast.slice(-49), { nodes: state.nodes, edges: state.edges }],
    historyFuture: [],
  })),

  onNodesChange: (changes) => {
    const state = get()
    set({ nodes: applyNodeChanges(changes, state.nodes), historyPast: [...state.historyPast.slice(-49), { nodes: state.nodes, edges: state.edges }], historyFuture: [] })
  },

  onEdgesChange: (changes) => {
    const state = get()
    set({ edges: applyEdgeChanges(changes, state.edges), historyPast: [...state.historyPast.slice(-49), { nodes: state.nodes, edges: state.edges }], historyFuture: [] })
  },

  onConnect: (connection) => {
    const state = get()
    set({ edges: addEdge(connection, state.edges), historyPast: [...state.historyPast.slice(-49), { nodes: state.nodes, edges: state.edges }], historyFuture: [] })
  },
  
  setSelectedNode: (node) => set({ selectedNode: node }),
  
  updateNodeData: (nodeId, data) => {
    set((state) => ({
      historyPast: [...state.historyPast.slice(-49), { nodes: state.nodes, edges: state.edges }],
      historyFuture: [],
      nodes: state.nodes.map((node) =>
        node.id === nodeId ? { ...node, data: { ...node.data, ...data } } : node
      ),
      // 如果当前选中的是这个节点，同步更新选中的节点数据
      selectedNode: state.selectedNode?.id === nodeId 
        ? { ...state.selectedNode, data: { ...state.selectedNode.data, ...data } }
        : state.selectedNode
    }));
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
      set({ currentWorkflow: workflow, nodes: workflow.nodes || [], edges: workflow.edges || [], isLoading: false, historyPast: [], historyFuture: [] })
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

  undo: () => {
    const state = get()
    const previous = state.historyPast[state.historyPast.length - 1]
    if (!previous) return
    set({ nodes: previous.nodes, edges: previous.edges, historyPast: state.historyPast.slice(0, -1), historyFuture: [{ nodes: state.nodes, edges: state.edges }, ...state.historyFuture].slice(0, 50) })
  },

  redo: () => {
    const state = get()
    const next = state.historyFuture[0]
    if (!next) return
    set({ nodes: next.nodes, edges: next.edges, historyPast: [...state.historyPast, { nodes: state.nodes, edges: state.edges }].slice(-50), historyFuture: state.historyFuture.slice(1) })
  },

  duplicateSelected: () => {
    const state = get()
    const selected = state.nodes.filter((node) => node.selected)
    if (!selected.length) return
    const idMap = new Map(selected.map((node) => [node.id, `${node.type}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`]))
    const copies = selected.map((node) => ({ ...node, id: idMap.get(node.id)!, position: { x: node.position.x + 40, y: node.position.y + 40 }, selected: true }))
    const copiedEdges = state.edges.filter((edge) => idMap.has(edge.source) && idMap.has(edge.target)).map((edge) => ({ ...edge, id: `edge_${Date.now()}_${Math.random()}`, source: idMap.get(edge.source)!, target: idMap.get(edge.target)! }))
    set({ nodes: [...state.nodes.map((node) => ({ ...node, selected: false })), ...copies], edges: [...state.edges, ...copiedEdges], historyPast: [...state.historyPast.slice(-49), { nodes: state.nodes, edges: state.edges }], historyFuture: [] })
  },

  deleteSelected: () => {
    const state = get()
    const ids = new Set(state.nodes.filter((node) => node.selected).map((node) => node.id))
    if (!ids.size && !state.edges.some((edge) => edge.selected)) return
    set({ nodes: state.nodes.filter((node) => !ids.has(node.id)), edges: state.edges.filter((edge) => !edge.selected && !ids.has(edge.source) && !ids.has(edge.target)), selectedNode: null, historyPast: [...state.historyPast.slice(-49), { nodes: state.nodes, edges: state.edges }], historyFuture: [] })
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
