import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { Typography, Input, Button, Select, Divider, message, Empty } from 'antd'
import {
  SendOutlined,
  RobotOutlined,
  UserOutlined,
  PlayCircleOutlined,
  MessageOutlined,
  NodeIndexOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  LoadingOutlined,
  MinusCircleOutlined,
  ClearOutlined,
  HistoryOutlined,
  PlusOutlined,
  StopOutlined,
} from '@ant-design/icons'
import ReactMarkdown from 'react-markdown'
import { useStore } from '../store'
import request from '../utils/axios'
import { createParser } from 'eventsource-parser'
import VariableHeightVirtualList, {
  VariableHeightVirtualListHandle,
} from '../components/common/VariableHeightVirtualList'
import './Debug.css'

const { Text, Paragraph } = Typography
const { Option } = Select

interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  createdAt: string
  metadata?: {
    knowledgeBaseId?: string | null
    interrupted?: boolean
  }
}

interface NodeExecState {
  nodeId: string
  status: 'running' | 'success' | 'failed' | 'skipped'
  output?: any
  error?: string
}

interface ChatSession {
  sessionId: string
  title: string
  preview: string
  messageCount: number
  lastMessageAt: string
  knowledgeBaseId?: string
}

const CHAT_SESSION_STORAGE_KEY = 'flowai-active-chat-session'
const STREAM_RENDER_INTERVAL_MS = 60

const createSessionId = () => crypto.randomUUID()

const MemoizedMarkdown = memo(({ content }: { content: string }) => (
  <ReactMarkdown>{content}</ReactMarkdown>
))

function unwrapApiData<T>(response: unknown): T {
  if (
    response &&
    typeof response === 'object' &&
    'data' in response
  ) {
    return (response as { data: T }).data
  }
  return response as T
}

const getInitialSessionId = () => {
  const urlSessionId = new URLSearchParams(window.location.search).get('sessionId')
  return urlSessionId || localStorage.getItem(CHAT_SESSION_STORAGE_KEY) || createSessionId()
}

const Debug: React.FC = () => {
  const { isLoading, setIsLoading, apps, fetchApps, knowledgeBases, fetchKnowledgeBases } = useStore()
  const [input, setInput] = useState('')
  const isComposingRef = useRef(false) // 标记是否在输入法组合状态
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [sessionId, setSessionId] = useState(getInitialSessionId)
  const [chatSessions, setChatSessions] = useState<ChatSession[]>([])
  const [isHistoryLoading, setIsHistoryLoading] = useState(false)
  const [activeTab, setActiveTab] = useState<'chat' | 'workflow'>('chat')
  const [selectedAppId, setSelectedAppId] = useState<string>('')
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>('')
  const [workflows, setWorkflows] = useState<any[]>([])
  const [selectedKbId, setSelectedKbId] = useState<string>('')
  const [workflowInputsText, setWorkflowInputsText] = useState('{}')
  const [requiredInputFields, setRequiredInputFields] = useState<string[]>([])
  const [workflowResult, setWorkflowResult] = useState<any>(null)
  const [nodeStates, setNodeStates] = useState<Record<string, NodeExecState>>({})
  const [wfStatus, setWfStatus] = useState<'idle' | 'running' | 'success' | 'failed'>('idle')
  const [isStreaming, setIsStreaming] = useState(false)
  const [streamingContent, setStreamingContent] = useState('')
  const [continuationContent, setContinuationContent] = useState('')
  const [canContinue, setCanContinue] = useState(false)
  const [shouldAutoScroll, setShouldAutoScroll] = useState(true)
  const messagesListRef = useRef<VariableHeightVirtualListHandle>(null)
  const normalMessagesListRef = useRef<HTMLDivElement>(null)
  const historyRequestIdRef = useRef(0)
  const streamRenderFrameRef = useRef<number | null>(null)
  const pendingStreamingContentRef = useRef('')
  const lastStreamRenderAtRef = useRef(0)
  const chatAbortControllerRef = useRef<AbortController | null>(null)
  const activeChatRequestRef = useRef(false)
  const stopRequestedRef = useRef(false)
  const isMountedRef = useRef(true)

  const cancelStreamingRender = () => {
    if (streamRenderFrameRef.current !== null) {
      cancelAnimationFrame(streamRenderFrameRef.current)
      streamRenderFrameRef.current = null
    }
  }

  const flushStreamingRender = (timestamp: number) => {
    const elapsed = timestamp - lastStreamRenderAtRef.current
    if (elapsed < STREAM_RENDER_INTERVAL_MS) {
      streamRenderFrameRef.current = requestAnimationFrame(flushStreamingRender)
      return
    }

    streamRenderFrameRef.current = null
    lastStreamRenderAtRef.current = timestamp
    if (isMountedRef.current) {
      setStreamingContent(pendingStreamingContentRef.current)
    }
  }

  const scheduleStreamingRender = (content: string) => {
    pendingStreamingContentRef.current = content
    if (streamRenderFrameRef.current === null) {
      streamRenderFrameRef.current = requestAnimationFrame(flushStreamingRender)
    }
  }

  const resetStreamingRender = () => {
    cancelStreamingRender()
    pendingStreamingContentRef.current = ''
    lastStreamRenderAtRef.current = 0
    if (isMountedRef.current) {
      setStreamingContent('')
    }
  }

  useEffect(() => {
    fetchApps()
    fetchKnowledgeBases()
  }, [fetchApps, fetchKnowledgeBases])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      chatAbortControllerRef.current?.abort()
      chatAbortControllerRef.current = null
      activeChatRequestRef.current = false
      stopRequestedRef.current = false
      cancelStreamingRender()
    }
  }, [])

  const persistActiveSession = (nextSessionId: string) => {
    localStorage.setItem(CHAT_SESSION_STORAGE_KEY, nextSessionId)
    const url = new URL(window.location.href)
    url.searchParams.set('sessionId', nextSessionId)
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
  }

  const loadChatSessions = async () => {
    try {
      const response = await request.get('/ai/chat-histories', {
        params: { refreshedAt: Date.now() },
      })
      const data = unwrapApiData<ChatSession[]>(response)
      const restoredSessions = Array.isArray(data) ? data : []
      setChatSessions(restoredSessions)
      return restoredSessions
    } catch {
      message.error('获取历史对话失败')
      return []
    }
  }

  const loadChatHistory = async (targetSessionId: string) => {
    const requestId = ++historyRequestIdRef.current
    setIsHistoryLoading(true)
    try {
      const response = await request.get(`/ai/chat-histories/${targetSessionId}`, {
        params: { refreshedAt: Date.now() },
      })
      const data = unwrapApiData<ChatMessage[]>(response)
      const restoredMessages = Array.isArray(data) ? data : []
      if (requestId === historyRequestIdRef.current) {
        setMessages(restoredMessages)
        const latestMessage = restoredMessages[restoredMessages.length - 1]
        setSelectedKbId(latestMessage?.metadata?.knowledgeBaseId || '')
      }
      return restoredMessages
    } catch {
      if (requestId === historyRequestIdRef.current) {
        message.error('恢复对话失败')
        setMessages([])
      }
      return []
    } finally {
      if (requestId === historyRequestIdRef.current) {
        setIsHistoryLoading(false)
      }
    }
  }

  useEffect(() => {
    const restoreConversation = async () => {
      const [restoredMessages, restoredSessions] = await Promise.all([
        loadChatHistory(sessionId),
        loadChatSessions(),
      ])

      // localStorage 或 URL 可能残留一个从未发送过消息的空 session。
      // 此时自动回到最近一次真实会话，避免刷新后看起来像历史记录丢失。
      const sessionExists = restoredSessions.some(item => item.sessionId === sessionId)
      if (restoredMessages.length === 0 && !sessionExists && restoredSessions.length > 0) {
        const latestSessionId = restoredSessions[0].sessionId
        setSessionId(latestSessionId)
        persistActiveSession(latestSessionId)
        await loadChatHistory(latestSessionId)
        return
      }

      persistActiveSession(sessionId)
    }

    void restoreConversation()
  }, [])

  const handleSelectSession = async (nextSessionId: string) => {
    if (isStreaming || nextSessionId === sessionId) return
    setShouldAutoScroll(true)
    setCanContinue(false)
    setContinuationContent('')
    setSessionId(nextSessionId)
    persistActiveSession(nextSessionId)
    resetStreamingRender()
    await loadChatHistory(nextSessionId)
  }

  const handleNewConversation = () => {
    if (isStreaming) return
    const nextSessionId = createSessionId()
    setShouldAutoScroll(true)
    setCanContinue(false)
    setContinuationContent('')
    setSessionId(nextSessionId)
    // 首次发送前不覆盖上一次有效会话，避免空会话刷新后造成历史丢失错觉。
    setMessages([])
    resetStreamingRender()
    setInput('')
    setSelectedKbId('')
  }

  const handleAppChange = async (appId: string) => {
    setSelectedAppId(appId)
    setSelectedWorkflowId('')
    setWorkflows([])
    setWorkflowInputsText('{}')
    setRequiredInputFields([])
    if (appId) {
      try {
        const response = await request.get(`/workflows/app/${appId}`) as any
        setWorkflows(response.data || [])
      } catch {
        message.error('获取工作流失败')
      }
    }
  }

  // 选择工作流时，获取详情并自动预填充 UserInput 节点所需的输入参数
  const handleWorkflowChange = async (workflowId: string) => {
    setSelectedWorkflowId(workflowId)
    if (!workflowId) {
      setWorkflowInputsText('{}')
      setRequiredInputFields([])
      return
    }
    try {
      const response = await request.get(`/workflows/${workflowId}`) as any
      const wfData = response.data || response
      const nodes: any[] = Array.isArray(wfData.nodes) ? wfData.nodes : []
      // 找出所有 UserInput 节点，提取 inputField 作为预填充的 key
      const fields: string[] = []
      const inputTemplate: Record<string, string> = {}
      for (const node of nodes) {
        if (node.type === 'userInput' && node.data?.inputField) {
          const field = node.data.inputField
          fields.push(field)
          // 提供有意义的示例值，让用户知道需要填什么
          inputTemplate[field] = `请输入${node.data.label || field}`
        }
      }
      setRequiredInputFields(fields)
      if (fields.length > 0) {
        setWorkflowInputsText(JSON.stringify(inputTemplate, null, 2))
      } else {
        setWorkflowInputsText('{}')
      }
    } catch (err) {
      console.error('获取工作流详情失败:', err)
      setWorkflowInputsText('{}')
      setRequiredInputFields([])
    }
  }

  const handleSendMessage = async (
    messageOverride?: string,
    continueFrom?: string,
  ) => {
    const trimmed = (messageOverride ?? input).trim()
    if (!trimmed || isStreaming || activeChatRequestRef.current) return

    // 立即清空输入框并设置流式状态
    setShouldAutoScroll(true)
    setCanContinue(false)
    setContinuationContent('')
    const currentInput = trimmed
    const abortController = new AbortController()
    chatAbortControllerRef.current = abortController
    activeChatRequestRef.current = true
    stopRequestedRef.current = false
    persistActiveSession(sessionId)
    if (messageOverride === undefined) {
      setInput('')
    }
    setIsStreaming(true)
    resetStreamingRender()

    const userMessage: ChatMessage = {
      id: Date.now().toString(),
      role: 'user',
      content: currentInput,
      createdAt: new Date().toISOString(),
    }

    setMessages(prev => [...prev, userMessage])

    const assistantMessageId = Date.now().toString() + '-assistant'
    let accumulatedContent = ''

    try {
      const response = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${localStorage.getItem('token')}`,
        },
        body: JSON.stringify({
          sessionId,
          message: currentInput,
          ...(selectedKbId ? { knowledgeBaseId: selectedKbId } : {}),
          ...(continueFrom ? { continuationContent: continueFrom } : {}),
        }),
        signal: abortController.signal,
      })

      if (!response.ok) throw new Error('API request failed')

      const reader = response.body?.getReader()
      if (!reader) throw new Error('No response body')

      let receivedDone = false
      let receivedError = false

      const parser = createParser((event) => {
        if (event.type === 'event') {
          try {
            const data = JSON.parse(event.data)
            if (data.type === 'text') {
              if (receivedDone || receivedError) return
              accumulatedContent += data.content
              scheduleStreamingRender(accumulatedContent)
            } else if (data.type === 'done') {
              if (receivedDone) return
              receivedDone = true
              resetStreamingRender()
              setMessages(prev => [
                ...prev,
                {
                  id: assistantMessageId,
                  role: 'assistant',
                  content: accumulatedContent,
                  createdAt: new Date().toISOString(),
                },
              ])
              setIsStreaming(false)
              void loadChatSessions()
            } else if (data.type === 'error') {
              receivedError = true
              resetStreamingRender()
              message.error(data.message || '对话出错')
              setIsStreaming(false)
            }
          } catch (e) {
            console.error('SSE parse error', e)
          }
        }
      })

      const decoder = new TextDecoder()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        parser.feed(decoder.decode(value, { stream: true }))
      }
      const decoderTail = decoder.decode()
      if (decoderTail) parser.feed(decoderTail)

      // 流结束但没收到 done 事件：将已有内容保存为消息
      if (!receivedDone && !receivedError && accumulatedContent) {
        resetStreamingRender()
        setMessages(prev => [
          ...prev,
          {
            id: assistantMessageId,
            role: 'assistant',
            content: accumulatedContent,
            createdAt: new Date().toISOString(),
          },
        ])
        await loadChatSessions()
      }
      setIsStreaming(false)
      resetStreamingRender()
    } catch (error) {
      const wasAborted =
        error instanceof DOMException && error.name === 'AbortError'
      if (wasAborted && stopRequestedRef.current) {
        if (isMountedRef.current) {
          if (accumulatedContent) {
            setMessages(prev => [
              ...prev,
              {
                id: assistantMessageId,
                role: 'assistant',
                content: accumulatedContent,
                createdAt: new Date().toISOString(),
                metadata: {
                  knowledgeBaseId: selectedKbId || null,
                  interrupted: true,
                },
              },
            ])
          }
          setContinuationContent(accumulatedContent)
          setCanContinue(true)
          message.info('已停止生成，可点击继续')
        }
      } else if (!wasAborted) {
        message.error('发送消息失败')
      }
      if (isMountedRef.current) {
        setIsStreaming(false)
        resetStreamingRender()
      }
    } finally {
      if (chatAbortControllerRef.current === abortController) {
        chatAbortControllerRef.current = null
      }
      activeChatRequestRef.current = false
      stopRequestedRef.current = false
    }
  }

  const handleStopMessage = () => {
    if (!isStreaming) return
    stopRequestedRef.current = true
    chatAbortControllerRef.current?.abort()
  }

  const handleContinueMessage = () => {
    void handleSendMessage('继续', continuationContent)
  }

  const handleRunWorkflow = async () => {
    if (!selectedWorkflowId) {
      message.error('请选择工作流')
      return
    }

    let inputs: Record<string, any> = {}
    try {
      inputs = JSON.parse(workflowInputsText)
    } catch {
      message.error('输入参数 JSON 格式错误')
      return
    }

    // 校验必填输入字段
    if (requiredInputFields.length > 0) {
      const missing = requiredInputFields.filter(f => !inputs[f] || (typeof inputs[f] === 'string' && inputs[f].trim() === ''))
      if (missing.length > 0) {
        message.error(`请填写必填参数：${missing.join(', ')}`)
        return
      }
    }

    setIsLoading(true)
    setWorkflowResult(null)
    setNodeStates({})
    setWfStatus('running')

    try {
      const response = await fetch(`/api/workflows/${selectedWorkflowId}/run/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${localStorage.getItem('token')}`,
        },
        body: JSON.stringify({ inputs }),
      })

      if (!response.ok) throw new Error('Workflow execution failed')

      const reader = response.body?.getReader()
      if (!reader) throw new Error('No response body')

      const parser = createParser((event) => {
        if (event.type === 'event') {
          try {
            const data = JSON.parse(event.data)
            if (data.type === 'node_status') {
              const { nodeId, status, output, error } = data.data
              setNodeStates(prev => ({
                ...prev,
                [nodeId]: { nodeId, status, output, error },
              }))
            } else if (data.type === 'done') {
              setWorkflowResult(data.data?.finalContext || data.data)
              setWfStatus('success')
            } else if (data.type === 'error') {
              setWfStatus('failed')
              message.error(data.data?.message || data.message || '工作流执行失败')
            }
          } catch (e) {
            console.error('SSE parse error', e)
          }
        }
      })

      const decoder = new TextDecoder()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        parser.feed(decoder.decode(value))
      }

      // If status wasn't set by events, mark as success
      setWfStatus(prev => prev === 'running' ? 'success' : prev)
    } catch {
      message.error('工作流执行失败')
      setWfStatus('failed')
    } finally {
      setIsLoading(false)
    }
  }

  const handleClearWorkflow = () => {
    setWorkflowResult(null)
    setNodeStates({})
    setWfStatus('idle')
  }

  const nodeStatusIcon = (status: string) => {
    switch (status) {
      case 'running':
        return <LoadingOutlined spin style={{ color: 'var(--c-blue)' }} />
      case 'success':
        return <CheckCircleOutlined style={{ color: 'var(--c-green)' }} />
      case 'failed':
        return <CloseCircleOutlined style={{ color: '#dc2626' }} />
      case 'skipped':
        return <MinusCircleOutlined style={{ color: 'var(--c-text-tertiary)' }} />
      default:
        return <LoadingOutlined style={{ color: 'var(--c-text-tertiary)' }} />
    }
  }

  const nodeStatusLabel = (status: string) => {
    switch (status) {
      case 'running': return '执行中'
      case 'success': return '成功'
      case 'failed': return '失败'
      case 'skipped': return '已跳过'
      default: return status
    }
  }

  const nodeExecList = Object.values(nodeStates)
  const virtualMessageCount = messages.length + (isStreaming ? 1 : 0)
  const shouldUseVirtualList = messages.length > 100

  const getVirtualMessageKey = useCallback((index: number) => {
    if (isStreaming && index === messages.length) {
      return `${sessionId}-streaming-assistant`
    }
    return messages[index].id
  }, [isStreaming, messages, sessionId])

  const renderVirtualMessage = useCallback((index: number) => {
    if (isStreaming && index === messages.length) {
      return (
        <div className="chat-msg chat-msg--assistant">
          <div className="chat-avatar chat-avatar--assistant chat-avatar--streaming">
            <RobotOutlined />
          </div>
          <div className="chat-body">
            <div className="chat-meta">
              <span className="chat-name">AI 助手</span>
              <span className="chat-streaming-label">生成中…</span>
            </div>
            <div className="chat-bubble chat-bubble--assistant">
              <div className="chat-markdown">
                <MemoizedMarkdown content={streamingContent || '…'} />
              </div>
            </div>
          </div>
        </div>
      )
    }

    const msg = messages[index]
    return (
      <div className={`chat-msg chat-msg--${msg.role}`}>
        <div className={`chat-avatar chat-avatar--${msg.role}`}>
          {msg.role === 'user' ? <UserOutlined /> : <RobotOutlined />}
        </div>
        <div className="chat-body">
          <div className="chat-meta">
            <span className="chat-name">{msg.role === 'user' ? '我' : 'AI 助手'}</span>
            <span className="chat-time">
              {new Date(msg.createdAt).toLocaleTimeString('zh-CN', {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </span>
          </div>
          <div className={`chat-bubble chat-bubble--${msg.role}`}>
            {msg.role === 'assistant' ? (
              <div className="chat-markdown">
                <MemoizedMarkdown content={msg.content} />
              </div>
            ) : (
              <Paragraph style={{ margin: 0 }}>{msg.content}</Paragraph>
            )}
          </div>
        </div>
      </div>
    )
  }, [isStreaming, messages, streamingContent])

  const handleMessageListAtBottomChange = useCallback((atBottom: boolean) => {
    setShouldAutoScroll(atBottom)
  }, [])

  const handleNormalMessageListScroll = useCallback(() => {
    const container = normalMessagesListRef.current
    if (!container) return

    const distance =
      container.scrollHeight - container.scrollTop - container.clientHeight
    setShouldAutoScroll(distance <= 80)
  }, [])

  useLayoutEffect(() => {
    if (shouldUseVirtualList || !shouldAutoScroll) return

    const container = normalMessagesListRef.current
    if (container) {
      container.scrollTop = container.scrollHeight
    }
  }, [
    messages.length,
    shouldAutoScroll,
    shouldUseVirtualList,
    streamingContent,
  ])

  return (
    <div className="debug-page">
      {/* 页面头部 */}
      <div className="debug-page-header">
        <div>
          <h2 className="debug-page-title">调试中心</h2>
          <p className="debug-page-desc">验证 AI 对话、工作流执行和知识库检索效果。</p>
        </div>
        <div className="debug-header-stats">
          <div className="debug-stat">
            <span className="debug-stat-label">消息数</span>
            <span className="debug-stat-value">{messages.length}</span>
          </div>
          <div className="debug-stat">
            <span className="debug-stat-label">可用应用</span>
            <span className="debug-stat-value">{Array.isArray(apps) ? apps.length : 0}</span>
          </div>
        </div>
      </div>

      {/* 标签栏 */}
      <div className="debug-tab-bar">
        <button
          className={`debug-tab ${activeTab === 'chat' ? 'debug-tab--active' : ''}`}
          onClick={() => setActiveTab('chat')}
        >
          <MessageOutlined />
          AI 对话
        </button>
        <button
          className={`debug-tab ${activeTab === 'workflow' ? 'debug-tab--active' : ''}`}
          onClick={() => setActiveTab('workflow')}
        >
          <NodeIndexOutlined />
          工作流执行
        </button>
      </div>

      {/* ===== 对话面板 ===== */}
      {activeTab === 'chat' && (
        <div className="debug-chat-workspace">
          <aside className="debug-chat-history">
            <div className="debug-chat-history-header">
              <span>
                <HistoryOutlined />
                历史对话
              </span>
              <Button
                type="text"
                size="small"
                icon={<PlusOutlined />}
                onClick={handleNewConversation}
                disabled={isStreaming}
                title="新建对话"
              />
            </div>
            <div className="debug-chat-history-list">
              {chatSessions.length === 0 ? (
                <div className="debug-chat-history-empty">暂无历史对话</div>
              ) : (
                chatSessions.map((item) => (
                  <button
                    key={item.sessionId}
                    type="button"
                    className={`debug-chat-history-item ${
                      item.sessionId === sessionId ? 'debug-chat-history-item--active' : ''
                    }`}
                    onClick={() => handleSelectSession(item.sessionId)}
                    disabled={isStreaming}
                  >
                    <span className="debug-chat-history-title">{item.title}</span>
                    <span className="debug-chat-history-preview">{item.preview}</span>
                    <span className="debug-chat-history-meta">
                      {item.messageCount} 条 · {new Date(item.lastMessageAt).toLocaleDateString('zh-CN')}
                    </span>
                  </button>
                ))
              )}
            </div>
          </aside>

          <div className="debug-chat-card">
          {/* 消息列表 */}
          {isHistoryLoading ? (
            <div className="debug-messages debug-messages--empty">
              <div className="debug-empty">
                <LoadingOutlined spin className="debug-empty-icon" />
                <Text style={{ color: 'var(--c-text-secondary)', fontSize: 13 }}>
                  正在恢复对话…
                </Text>
              </div>
            </div>
          ) : virtualMessageCount === 0 ? (
            <div className="debug-messages debug-messages--empty">
              <div className="debug-empty">
                <RobotOutlined className="debug-empty-icon" />
                <Text strong style={{ color: 'var(--c-text-primary)' }}>发送消息开始调试</Text>
                <Text style={{ color: 'var(--c-text-secondary)', fontSize: 13 }}>
                  验证 AI 回复和知识库检索效果
                </Text>
              </div>
            </div>
          ) : shouldUseVirtualList ? (
            <VariableHeightVirtualList
              ref={messagesListRef}
              className="debug-messages"
              itemCount={virtualMessageCount}
              itemKey={getVirtualMessageKey}
              renderItem={renderVirtualMessage}
              estimatedItemHeight={104}
              overscan={360}
              paddingStart={20}
              paddingEnd={4}
              horizontalPadding={20}
              itemGap={16}
              followOutput={shouldAutoScroll}
              bottomThreshold={80}
              onAtBottomChange={handleMessageListAtBottomChange}
            />
          ) : (
            <div
              ref={normalMessagesListRef}
              className="debug-messages"
              onScroll={handleNormalMessageListScroll}
            >
              <div className="debug-messages-list">
                {Array.from(
                  { length: virtualMessageCount },
                  (_, index) => (
                    <div key={getVirtualMessageKey(index)}>
                      {renderVirtualMessage(index)}
                    </div>
                  ),
                )}
              </div>
            </div>
          )}

          {/* 输入区域 */}
          <div className="debug-input-area">
            <Select
              placeholder="关联知识库（可选）"
              allowClear
              value={selectedKbId || undefined}
              onChange={setSelectedKbId}
              style={{ width: 200 }}
              size="small"
            >
              {Array.isArray(knowledgeBases) && knowledgeBases.map(kb => (
                <Option key={kb.id} value={kb.id}>{kb.name}</Option>
              ))}
            </Select>
            <div className="debug-input-row">
              {/* 123 */}
              <Input.TextArea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="输入消息，Shift+Enter 换行，Enter 发送"
                autoSize={{ minRows: 2, maxRows: 5 }}
                className="debug-textarea"
                onCompositionStart={() => { isComposingRef.current = true }}
                onCompositionEnd={() => { isComposingRef.current = false }}
                onKeyDown={(e) => {
                  // 输入法组合中按回车是选字，不发送
                  if (e.key === 'Enter' && !e.shiftKey && !isComposingRef.current && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void handleSendMessage()
                  }
                }}
              />
              {canContinue && !isStreaming && (
                <Button
                  icon={<PlayCircleOutlined />}
                  onClick={handleContinueMessage}
                  className="debug-send-btn"
                >
                  继续
                </Button>
              )}
              <Button
                type={isStreaming ? 'default' : 'primary'}
                danger={isStreaming}
                icon={isStreaming ? <StopOutlined /> : <SendOutlined />}
                onClick={isStreaming ? handleStopMessage : () => void handleSendMessage()}
                disabled={!isStreaming && !input.trim()}
                className="debug-send-btn"
              >
                {isStreaming ? '停止' : '发送'}
              </Button>
            </div>
          </div>
        </div>
        </div>
      )}

      {/* ===== 工作流面板 ===== */}
      {activeTab === 'workflow' && (
        <div className="debug-workflow-card">
          {/* 控制栏 */}
          <div className="debug-wf-controls">
            <Select
              placeholder="选择应用"
              onChange={handleAppChange}
              value={selectedAppId || undefined}
              style={{ width: 220 }}
            >
              {apps.map(app => (
                <Option key={app.id} value={app.id}>{app.name}</Option>
              ))}
            </Select>
            <Select
              placeholder="选择工作流"
              onChange={handleWorkflowChange}
              value={selectedWorkflowId || undefined}
              disabled={!selectedAppId}
              style={{ width: 220 }}
            >
              {workflows.map(wf => (
                <Option key={wf.id} value={wf.id}>{wf.name}</Option>
              ))}
            </Select>
            <Button
              type="primary"
              icon={<PlayCircleOutlined />}
              onClick={handleRunWorkflow}
              loading={isLoading}
              disabled={!selectedWorkflowId}
              style={{ background: 'var(--c-green)', borderColor: 'var(--c-green)' }}
            >
              执行工作流
            </Button>
            {(nodeExecList.length > 0 || workflowResult) && !isLoading && (
              <Button
                icon={<ClearOutlined />}
                onClick={handleClearWorkflow}
              >
                清除
              </Button>
            )}
          </div>

          {/* 工作流输入参数 */}
          <div className="debug-wf-inputs">
            <label className="debug-wf-inputs-label">
              输入参数 (JSON)
              {requiredInputFields.length > 0 && (
                <span style={{ color: '#dc2626', fontSize: 12, marginLeft: 8, fontWeight: 'normal' }}>
                  * 必填字段：{requiredInputFields.join(', ')}
                </span>
              )}
            </label>
            <Input.TextArea
              value={workflowInputsText}
              onChange={(e) => setWorkflowInputsText(e.target.value)}
              placeholder='{"question": "你好"}'
              autoSize={{ minRows: 2, maxRows: 5 }}
              className="debug-wf-inputs-textarea"
              disabled={isLoading}
            />
          </div>

          {/* 执行状态 */}
          {wfStatus !== 'idle' && (
            <div className={`debug-wf-status debug-wf-status--${wfStatus}`}>
              {wfStatus === 'running' && <LoadingOutlined spin />}
              {wfStatus === 'success' && <CheckCircleOutlined />}
              {wfStatus === 'failed' && <CloseCircleOutlined />}
              <span>
                {wfStatus === 'running' ? '执行中…' : wfStatus === 'success' ? '执行完成' : '执行失败'}
              </span>
            </div>
          )}

          {/* 节点执行状态卡片 */}
          {nodeExecList.length > 0 && (
            <div className="debug-wf-nodes">
              <Divider orientation="left" style={{ fontSize: 12, color: 'var(--c-text-secondary)' }}>
                节点执行详情 ({nodeExecList.length} 个节点)
              </Divider>
              <div className="debug-wf-node-list">
                {nodeExecList.map((ns) => (
                  <div key={ns.nodeId} className={`debug-wf-node-card debug-wf-node-card--${ns.status}`}>
                    <div className="debug-wf-node-header">
                      {nodeStatusIcon(ns.status)}
                      <span className="debug-wf-node-id">{ns.nodeId}</span>
                      <span className={`debug-wf-node-badge debug-wf-node-badge--${ns.status}`}>
                        {nodeStatusLabel(ns.status)}
                      </span>
                    </div>
                    {ns.output && (
                      <pre className="debug-wf-node-output">
                        {typeof ns.output === 'string' ? ns.output : JSON.stringify(ns.output, null, 2)}
                      </pre>
                    )}
                    {ns.error && (
                      <div className="debug-wf-node-error">{ns.error}</div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 最终结果 */}
          {workflowResult && (
            <div className="debug-wf-result">
              <Divider orientation="left" style={{ fontSize: 12, color: 'var(--c-text-secondary)' }}>
                最终输出
              </Divider>
              <pre className="debug-wf-pre">
                {JSON.stringify(workflowResult, null, 2)}
              </pre>
            </div>
          )}

          {/* 空状态 */}
          {wfStatus === 'idle' && nodeExecList.length === 0 && !workflowResult && (
            <div className="debug-wf-empty">
              <Empty
                image={<PlayCircleOutlined style={{ fontSize: 36, color: 'var(--c-green)', opacity: 0.4 }} />}
                description={
                  <span style={{ color: 'var(--c-text-secondary)', fontSize: 13 }}>
                    选择应用和工作流后点击执行，实时查看每个节点的执行状态
                  </span>
                }
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default Debug
