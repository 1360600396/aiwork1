import { useCallback, useEffect, useRef } from 'react'
import { ReactFlow, 
  Background, 
  Controls, 
  MiniMap, 
  useReactFlow,
  Panel,
  NodeChange,
} from '@xyflow/react'
import { Button, Tooltip } from 'antd'
import { CopyOutlined, DeleteOutlined, RedoOutlined, UndoOutlined } from '@ant-design/icons'
import '@xyflow/react/dist/style.css'
import { useStore } from '../../store'
import StartNode from './nodes/StartNode'
import UserInputNode from './nodes/UserInputNode'
import LLMNode from './nodes/LLMNode'
import RAGNode from './nodes/RAGNode'
import SkillNode from './nodes/SkillNode'
import ConditionNode from './nodes/ConditionNode'
import OutputNode from './nodes/OutputNode'
import { NodeType, WorkflowNode } from '../../types'
import './WorkflowCanvas.css'

// 自定义节点类型
const nodeTypes = {
  start: StartNode,
  userInput: UserInputNode,
  llm: LLMNode,
  rag: RAGNode,
  skill: SkillNode,
  condition: ConditionNode,
  output: OutputNode,
}

const createNodeData = (type: NodeType): WorkflowNode['data'] => {
  switch (type) {
    case 'start':
      return { label: '开始', variables: [] }
    case 'userInput':
      return { label: '用户输入', inputField: '' }
    case 'llm':
      return {
        label: '大模型',
        provider: 'qwen',
        model: 'qwen-turbo',
        systemPrompt: '',
        userPrompt: '',
        temperature: 0.7,
        maxTokens: 1024,
      }
    case 'rag':
      return {
        label: 'RAG检索',
        knowledgeBaseId: '',
        query: '',
        topK: 3,
        similarityThreshold: 0.7,
        strategy: 'hybrid',
        cacheTtl: 60,
      }
    case 'skill':
      return {
        label: '工具',
        skillId: '',
        skillType: 'builtin',
        parameters: {},
      }
    case 'condition':
      return { label: '条件分支', conditions: [] }
    case 'output':
      return { label: '输出', outputValue: '' }
  }
}

const WorkflowCanvas: React.FC = () => {
  const { 
    nodes, 
    edges, 
    onNodesChange: applyNodesChange,
    onEdgesChange,
    onConnect,
    setNodes,
    setSelectedNode, 
    executionStates,
    historyPast,
    historyFuture,
    undo,
    redo,
    duplicateSelected,
    deleteSelected,
  } = useStore()

  const reactFlowWrapper = useRef<HTMLDivElement>(null)
  const pendingNodeChangesRef = useRef<NodeChange<WorkflowNode>[] | null>(null)
  const nodeChangeFrameRef = useRef<number | null>(null)
  const { screenToFlowPosition } = useReactFlow()

  const flushPendingNodeChanges = useCallback(() => {
    if (nodeChangeFrameRef.current !== null) {
      cancelAnimationFrame(nodeChangeFrameRef.current)
      nodeChangeFrameRef.current = null
    }

    const pendingChanges = pendingNodeChangesRef.current
    pendingNodeChangesRef.current = null
    if (pendingChanges) {
      applyNodesChange(pendingChanges)
    }
  }, [applyNodesChange])

  const onNodesChange = useCallback(
    (changes: NodeChange<WorkflowNode>[]) => {
      const isDragging = changes.some(
        (change) =>
          change.type === 'position' &&
          change.dragging === true,
      )

      if (!isDragging) {
        // 先提交最后一帧拖拽位置，再处理 dragging=false 等最终事件，
        // 保证最终坐标和撤销历史都使用完整状态。
        flushPendingNodeChanges()
        applyNodesChange(changes)
        return
      }

      // 同一动画帧内只保留最新一批位置变化，避免每个 pointermove
      // 都触发一次 Zustand 更新和受控 React Flow 重渲染。
      pendingNodeChangesRef.current = changes
      if (nodeChangeFrameRef.current !== null) return

      nodeChangeFrameRef.current = requestAnimationFrame(() => {
        nodeChangeFrameRef.current = null
        const pendingChanges = pendingNodeChangesRef.current
        pendingNodeChangesRef.current = null
        if (pendingChanges) {
          applyNodesChange(pendingChanges)
        }
      })
    },
    [applyNodesChange, flushPendingNodeChanges],
  )

  const onNodeClick = useCallback((event: React.MouseEvent, node: any) => {
    setSelectedNode(node)
  }, [setSelectedNode])

  const onDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }, [])

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault()

      const type = event.dataTransfer.getData('application/reactflow') as NodeType

      // check if the dropped element is valid
      if (typeof type === 'undefined' || !type) {
        return
      }

      const position = screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      })
      
      const newNode: WorkflowNode = {
        id: `${type}_${Date.now()}`,
        type,
        position,
        data: createNodeData(type),
      }

      setNodes([...nodes, newNode])
    },
    [screenToFlowPosition, nodes, setNodes]
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement
      if (['INPUT', 'TEXTAREA'].includes(target.tagName) || target.isContentEditable) return
      const command = event.metaKey || event.ctrlKey
      if (command && event.key.toLowerCase() === 'z') { event.preventDefault(); event.shiftKey ? redo() : undo() }
      else if (command && event.key.toLowerCase() === 'y') { event.preventDefault(); redo() }
      else if (command && event.key.toLowerCase() === 'd') { event.preventDefault(); duplicateSelected() }
      else if (event.key === 'Backspace' || event.key === 'Delete') { event.preventDefault(); deleteSelected() }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [undo, redo, duplicateSelected, deleteSelected])

  useEffect(() => {
    return () => {
      if (nodeChangeFrameRef.current !== null) {
        cancelAnimationFrame(nodeChangeFrameRef.current)
      }
    }
  }, [])

  return (
    <div className="workflow-canvas" ref={reactFlowWrapper}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onNodeClick={onNodeClick}
        onDragOver={onDragOver}
        onDrop={onDrop}
        nodeTypes={nodeTypes}
        fitView
        selectionOnDrag={false}
        selectionKeyCode="Shift"
        panOnDrag={[0, 1, 2]}
        multiSelectionKeyCode={["Meta", "Control", "Shift"]}
        deleteKeyCode={null}
        attributionPosition="top-right"
      >
        <Background color="#f0f0f0" gap={16} />
        <Controls />
        <MiniMap
          position="bottom-right"
          pannable
          zoomable
          nodeColor="#c4b5fd"
          maskColor="rgba(124, 58, 237, 0.10)"
        />
        <Panel position="top-left" className="canvas-toolbar">
          <Tooltip title="撤销 (⌘/Ctrl+Z)"><Button size="small" icon={<UndoOutlined />} disabled={!historyPast.length} onClick={undo} /></Tooltip>
          <Tooltip title="重做 (⌘/Ctrl+Y)"><Button size="small" icon={<RedoOutlined />} disabled={!historyFuture.length} onClick={redo} /></Tooltip>
          <Tooltip title="复制选中节点 (⌘/Ctrl+D)"><Button size="small" icon={<CopyOutlined />} onClick={duplicateSelected} /></Tooltip>
          <Tooltip title="删除选中内容"><Button size="small" danger icon={<DeleteOutlined />} onClick={deleteSelected} /></Tooltip>
        </Panel>
      </ReactFlow>
    </div>
  )
}

export default WorkflowCanvas
