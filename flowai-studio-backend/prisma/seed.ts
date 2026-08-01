import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

async function main() {
  console.log(`Start seeding ...`);

  // 1. 创建或更新 admin 用户
  const hashedPassword = await bcrypt.hash('admin123', 10);
  const adminUser = await prisma.user.upsert({
    where: { username: 'admin' },
    update: { password: hashedPassword },
    create: {
      username: 'admin',
      password: hashedPassword,
    },
  });
  console.log(`✅ Created or found user: ${adminUser.username}`);

  // 2. 创建或更新默认知识库
  const defaultKb = await prisma.knowledgeBase.upsert({
    where: { name_userId: { name: '默认知识库', userId: adminUser.id } },
    update: {},
    create: {
      name: '默认知识库',
      description: '系统自动创建的默认知识库，包含 FlowAI Studio 的功能介绍。',
      userId: adminUser.id,
    },
  });
  console.log(`✅ Created or found knowledge base: ${defaultKb.name}`);

  // 3. 为默认知识库创建一篇文档
  const docContent = `
FlowAI Studio 是一个先进的全栈可视化 AI 应用低代码编排平台。它旨在降低 AI 应用开发的门槛，使开发者和业务人员能够通过直观的拖拽式交互，快速构建、测试和部署复杂的 AI 工作流。

核心特性包括：
- 深度可视化的工作流编排：基于 React Flow 构建，支持节点的自由拖拽、缩放及自动布局。
- 强大的 RAG 知识库管理：支持文档上传、切片、向量化存储及检索。
- 灵活的插件与工具系统：遵循 Model Context Protocol (MCP)，支持快速扩展 AI 的外部感知与操作能力。
- 企业级后端架构：后端基于 NestJS，采用严格的模块化开发模式，业务逻辑清晰，易于扩展。
- 生产就绪的应用管理：支持草稿、已发布、已归档等多种应用状态。
  `;
  const docName = 'FlowAI Studio 功能介绍.md';

  const document = await prisma.document.upsert({
    where: { name_knowledgeBaseId: { name: docName, knowledgeBaseId: defaultKb.id } },
    update: {
      content: docContent,
      size: Buffer.from(docContent).length,
    },
    create: {
      name: docName,
      content: docContent,
      knowledgeBaseId: defaultKb.id,
      size: Buffer.from(docContent).length,
    },
  });
  await prisma.documentChunk.deleteMany({
    where: { documentId: document.id },
  });
  await prisma.documentChunk.create({
    data: {
      documentId: document.id,
      content: docContent,
      embedding: JSON.stringify([]),
      chunkIndex: 0,
      startIndex: 0,
      endIndex: docContent.length,
    },
  });
  console.log(`✅ Created or updated default document in knowledge base: ${defaultKb.name}`);

  const demoAppName = '默认RAG演示应用';
  let demoApp = await prisma.application.findFirst({
    where: {
      name: demoAppName,
      userId: adminUser.id,
    },
  });

  if (!demoApp) {
    demoApp = await prisma.application.create({
      data: {
        name: demoAppName,
        description: '内置示例应用，可直接用于验证默认知识库与 RAG 工作流。',
        status: 'published',
        userId: adminUser.id,
      },
    });
  } else {
    demoApp = await prisma.application.update({
      where: { id: demoApp.id },
      data: {
        description: '内置示例应用，可直接用于验证默认知识库与 RAG 工作流。',
        status: 'published',
      },
    });
  }
  console.log(`✅ Created or updated demo application: ${demoApp.name}`);

  const demoWorkflowName = '默认RAG工作流';
  const demoNodes = [
    {
      id: 'start_demo',
      type: 'start',
      position: { x: 80, y: 180 },
      data: {
        label: '开始',
        variables: [
          {
            key: 'question',
            value: 'FlowAI Studio 有什么核心特性？',
          },
        ],
      },
    },
    {
      id: 'rag_demo',
      type: 'rag',
      position: { x: 340, y: 180 },
      data: {
        label: 'RAG检索',
        knowledgeBaseId: defaultKb.id,
        query: '{{question}}',
        topK: 3,
        similarityThreshold: 0.7,
      },
    },
    {
      id: 'output_demo',
      type: 'output',
      position: { x: 620, y: 180 },
      data: {
        label: '输出',
        outputValue: '{{rag_demo.documents}}',
      },
    },
  ];

  const demoEdges = [
    {
      id: 'edge_start_rag',
      source: 'start_demo',
      target: 'rag_demo',
    },
    {
      id: 'edge_rag_output',
      source: 'rag_demo',
      target: 'output_demo',
    },
  ];

  const existingWorkflow = await prisma.workflow.findFirst({
    where: {
      name: demoWorkflowName,
      applicationId: demoApp.id,
    },
  });

  if (!existingWorkflow) {
    await prisma.workflow.create({
      data: {
        name: demoWorkflowName,
        description: '内置示例工作流：开始 → RAG检索 → 输出',
        applicationId: demoApp.id,
        nodes: JSON.stringify(demoNodes),
        edges: JSON.stringify(demoEdges),
      },
    });
  } else {
    await prisma.workflow.update({
      where: { id: existingWorkflow.id },
      data: {
        description: '内置示例工作流：开始 → RAG检索 → 输出',
        nodes: JSON.stringify(demoNodes),
        edges: JSON.stringify(demoEdges),
      },
    });
  }
  console.log(`✅ Created or updated demo workflow: ${demoWorkflowName}`);

  const codeReadSkillName = '代码读取';
  let codeReadSkill = await prisma.skill.findFirst({
    where: {
      name: codeReadSkillName,
      userId: adminUser.id,
      type: 'builtin',
      builtinType: 'code_read',
    },
  });

  if (!codeReadSkill) {
    codeReadSkill = await prisma.skill.create({
      data: {
        name: codeReadSkillName,
        description: '读取工作区内的文本代码文件，用于给大模型提供真实代码上下文。',
        type: 'builtin',
        builtinType: 'code_read',
        inputSchema: JSON.stringify({
          path: 'string',
          maxBytes: 'number',
        }),
        outputSchema: JSON.stringify({
          path: 'string',
          size: 'number',
          truncated: 'boolean',
          content: 'string',
        }),
        isActive: true,
        userId: adminUser.id,
      },
    });
  } else {
    codeReadSkill = await prisma.skill.update({
      where: { id: codeReadSkill.id },
      data: {
        description: '读取工作区内的文本代码文件，用于给大模型提供真实代码上下文。',
        inputSchema: JSON.stringify({
          path: 'string',
          maxBytes: 'number',
        }),
        outputSchema: JSON.stringify({
          path: 'string',
          size: 'number',
          truncated: 'boolean',
          content: 'string',
        }),
        isActive: true,
      },
    });
  }
  console.log(`✅ Created or updated demo tool: ${codeReadSkill.name}`);

  const timeSkillName = '显示时间';
  let timeSkill = await prisma.skill.findFirst({
    where: {
      name: timeSkillName,
      userId: adminUser.id,
      type: 'builtin',
      builtinType: 'time',
    },
  });

  if (!timeSkill) {
    timeSkill = await prisma.skill.create({
      data: {
        name: timeSkillName,
        description: '获取当前日期、时间和时间戳。',
        type: 'builtin',
        builtinType: 'time',
        inputSchema: JSON.stringify({}),
        outputSchema: JSON.stringify({
          datetime: 'string',
          timestamp: 'number',
          date: 'string',
          time: 'string',
        }),
        isActive: true,
        userId: adminUser.id,
      },
    });
  } else {
    timeSkill = await prisma.skill.update({
      where: { id: timeSkill.id },
      data: {
        description: '获取当前日期、时间和时间戳。',
        inputSchema: JSON.stringify({}),
        outputSchema: JSON.stringify({
          datetime: 'string',
          timestamp: 'number',
          date: 'string',
          time: 'string',
        }),
        isActive: true,
      },
    });
  }
  console.log(`✅ Created or updated demo tool: ${timeSkill.name}`);

  const fullWorkflowName = '全节点演示：RAG + 工具 + 条件分支';
  const fullWorkflowNodes = [
    {
      id: 'start_all',
      type: 'start',
      position: { x: 60, y: 260 },
      data: {
        label: '开始',
        variables: [
          {
            key: 'description',
            value: '演示全部节点如何协作',
          },
        ],
      },
    },
    {
      id: 'userInput_all',
      type: 'userInput',
      position: { x: 320, y: 260 },
      data: {
        label: '输入问题',
        inputField: 'question',
      },
    },
    {
      id: 'rag_all',
      type: 'rag',
      position: { x: 580, y: 260 },
      data: {
        label: '检索默认知识库',
        knowledgeBaseId: defaultKb.id,
        query: '{{userInput_all.question}}',
        topK: 3,
        similarityThreshold: 0,
        strategy: 'hybrid',
        cacheTtl: 60,
      },
    },
    {
      id: 'llm_all',
      type: 'llm',
      position: { x: 840, y: 260 },
      data: {
        label: '判断是否需要调用工具',
        provider: 'qwen',
        model: 'qwen-turbo',
        systemPrompt:
          '你是 FlowAI Studio 演示助手。如果用户询问当前时间、日期、今天几号或时间戳，你的回答必须以 [CALL_TOOL] 开头，并在标记后用一句话说明需要调用时间工具获取准确信息，不能只输出标记；否则请直接结合知识库资料回答，并且绝对不要输出 [CALL_TOOL]。',
        userPrompt:
          '用户问题：{{userInput_all.question}}\n\n知识库检索资料：\n{{rag_all.documents}}',
        temperature: 0.3,
        maxTokens: 512,
      },
    },
    {
      id: 'condition_all',
      type: 'condition',
      position: { x: 1100, y: 260 },
      data: {
        label: '回答是否要求调用工具',
        conditions: [
          {
            variable: '{{llm_all.result}}',
            operator: 'contains',
            value: '[CALL_TOOL]',
          },
        ],
      },
    },
    {
      id: 'skill_all',
      type: 'skill',
      position: { x: 1360, y: 120 },
      data: {
        label: '获取当前时间',
        skillId: timeSkill.id,
        skillType: 'builtin',
        parameters: {},
      },
    },
    {
      id: 'output_true_all',
      type: 'output',
      position: { x: 1640, y: 120 },
      data: {
        label: '输出：工具调用结果',
        outputValue:
          '✅ 已根据大模型回答调用时间工具\n\n大模型回答：{{llm_all.result}}\n\n当前时间：{{skill_all.result.datetime}}\n日期：{{skill_all.result.date}}\n时间：{{skill_all.result.time}}\n时间戳：{{skill_all.result.timestamp}}',
      },
    },
    {
      id: 'output_false_all',
      type: 'output',
      position: { x: 1640, y: 400 },
      data: {
        label: '输出：模型直接回答',
        outputValue: '{{llm_all.result}}',
      },
    },
  ];

  const fullWorkflowEdges = [
    { id: 'edge_all_start_input', source: 'start_all', target: 'userInput_all' },
    { id: 'edge_all_input_rag', source: 'userInput_all', target: 'rag_all' },
    { id: 'edge_all_rag_llm', source: 'rag_all', target: 'llm_all' },
    { id: 'edge_all_llm_condition', source: 'llm_all', target: 'condition_all' },
    { id: 'edge_all_condition_skill', source: 'condition_all', target: 'skill_all', sourceHandle: 'true', label: '是' },
    { id: 'edge_all_skill_output', source: 'skill_all', target: 'output_true_all' },
    {
      id: 'edge_all_condition_false',
      source: 'condition_all',
      target: 'output_false_all',
      sourceHandle: 'false',
      label: '否',
    },
  ];

  const existingFullWorkflow = await prisma.workflow.findFirst({
    where: {
      name: fullWorkflowName,
      applicationId: demoApp.id,
    },
  });

  if (!existingFullWorkflow) {
    await prisma.workflow.create({
      data: {
        name: fullWorkflowName,
        description: '完整示例：开始 → 用户输入 → RAG → 大模型回答 → 条件判断 → 按需调用时间工具 → 输出。触发工具示例：{"question":"现在几点了？"}',
        applicationId: demoApp.id,
        nodes: JSON.stringify(fullWorkflowNodes),
        edges: JSON.stringify(fullWorkflowEdges),
      },
    });
  } else {
    await prisma.workflow.update({
      where: { id: existingFullWorkflow.id },
      data: {
        description: '完整示例：开始 → 用户输入 → RAG → 大模型回答 → 条件判断 → 按需调用时间工具 → 输出。触发工具示例：{"question":"现在几点了？"}',
        nodes: JSON.stringify(fullWorkflowNodes),
        edges: JSON.stringify(fullWorkflowEdges),
      },
    });
  }
  console.log(`✅ Created or updated full-node demo workflow: ${fullWorkflowName}`);

  console.log(`Seeding finished.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
