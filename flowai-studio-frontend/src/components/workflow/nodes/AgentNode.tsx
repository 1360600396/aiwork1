import { memo } from 'react'
import { Handle, Position } from '@xyflow/react'
import { TeamOutlined } from '@ant-design/icons'
import BaseNode from './BaseNode'

const AgentNode = ({ id, data }: { id: string; data: any }) => (
  <BaseNode id={id} label={data.label || data.role || '智能体'} icon={<TeamOutlined />} color="#2563eb" width={240}>
    <div className="node-content">{data.role || '通用智能体'} · {data.model || '默认模型'}</div>
    <Handle type="source" position={Position.Right} />
    <Handle type="target" position={Position.Left} />
  </BaseNode>
)

export default memo(AgentNode)
