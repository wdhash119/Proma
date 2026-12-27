import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const libRoot = join(import.meta.dir)
const rendererRoot = join(libRoot, '../../../../apps/electron/src/renderer')

function readLib(file: string): string {
  return readFileSync(join(libRoot, file), 'utf8')
}

describe('协作策略与工具契约', () => {
  test('Given 策略固定思考强度 When 创建子会话 Then 持久化写入子会话 reasoningLevel 且支持独立验证思考强度', () => {
    const source = readLib('agent-collaboration-tools.ts')

    expect(source).toContain('ctx.delegationPolicy?.policy?.verifierThinkingLevel ?? ctx.delegationPolicy?.policy?.thinkingLevel ?? thinkingLevel')
    expect(source).toContain('ctx.delegationPolicy?.policy?.thinkingLevel ?? thinkingLevel')
    expect(source).toContain('...(effectiveThinkingLevel ? { reasoningLevel: effectiveThinkingLevel } : {}),')
  })

  test('Given 策略固定思考强度 When 尝试修改子会话思考强度 Then 拒绝覆盖', () => {
    const source = readLib('agent-collaboration-tools.ts')

    expect(source).toContain('本会话已由用户固定子会话思考强度为 ${policyThinkingLevel}，无法覆盖')
  })

  test('Given 策略设置并发上限 When 列出或续跑子会话 Then 统一遵循子 Agent 并发上限且协同模式不含独立 verifier', () => {
    const source = readLib('agent-collaboration-tools.ts')

    expect(source).toContain('maxRunningDelegations: concurrencyCap,')
    expect(source).toContain('excludeVerifiers: true')
    expect(source).toContain('onlyVerifiers: true')
    expect(source).toContain('resolveVerifierConcurrencyCap')
    expect(source).toContain('if (runningCount + 1 > concurrencyCap)')
    expect(source).toContain('可在模型选择弹窗的「执行模式」设置中调整')
  })

  test('Given 不同执行模式 When 构建协作工具描述 Then 声明对应分工与共享看板工具', () => {
    const source = readLib('agent-collaboration-tools.ts')

    expect(source).toContain('本会话已开启委派模式（主模型负责规划、协调和审核，委派子会话负责具体实施）。')
    expect(source).toContain('本会话已开启协同模式（Swarm 多 Agent 协同：协调器按无冲突归属边界拆分看板任务分配给具名工作 Agent 与独立 verifier')
    expect(source).toContain('本会话已开启深研模式（Boost 深度推理流水线：阶段 1 定性选轨 DeepCoder/DeepInvestigator')
    expect(source).toContain('mcp__collaboration__board_create_tasks')
    expect(source).toContain('mcp__collaboration__board_get')
    expect(source).toContain('mcp__collaboration__board_update_task')
    expect(source).toContain('mcp__collaboration__board_post_message')
    expect(source).toContain('mcp__collaboration__steer_delegation')
    expect(source).toContain('resolveVerifierDelegationTarget')
  })

  test('Given 协同模式与深研模式 When 委派或等待子会话 Then 具备运行时参数强校验与闭环反馈', () => {
    const toolsSource = readLib('agent-collaboration-tools.ts')
    const orchestratorSource = readLib('agent-orchestrator.ts')
    const serviceSource = readLib('agent-service.ts')

    // 协同模式硬约束：必须先建看板任务，且委派时必填 agentName + boardTaskId 并自动置为 in_progress
    expect(toolsSource).toContain('协同模式要求先调用 mcp__collaboration__board_create_tasks 创建共享协同看板任务')
    expect(toolsSource).toContain('协同模式要求在委派时提供具名工作 Agent 标识 agentName')
    expect(toolsSource).toContain('协同模式要求在委派时通过 boardTaskId 绑定共享协同看板中的任务 ID')
    expect(toolsSource).toContain('buildCollaborationBoardFeedback(ctx.sessionId)')
    // 协同模式实时监控、运行中指令纠偏与流式验证契约
    expect(toolsSource).toContain('wakeOnBoardEvent')
    expect(toolsSource).toContain('readyForVerificationTaskIds')
    expect(toolsSource).toContain('steerRegisteredAgent')
    expect(serviceSource).toContain('setAgentSteerer(')

    // 深研模式（Boost）硬约束：委派时必填 stage，支持 track/round 并返回多轮闭环反馈
    expect(toolsSource).toContain('深研模式（Boost）要求在委派时显式指定流水线阶段 stage')
    expect(toolsSource).toContain('深研模式（Boost）的 track 仅支持 deep_coder（深度实现）或 deep_investigator（只读根因排查）')
    expect(toolsSource).toContain('buildDeepResearchPipelineFeedback(ctx.sessionId)')

    // 编排层每轮动态上下文注入执行模式与实时看板状态
    expect(orchestratorSource).toContain('executionContext: executionDynamicContext')
    expect(orchestratorSource).toContain('getCollaborationBoard(sessionId)')
  })

  test('Given 模型选择弹窗 When 渲染执行模式与思考强度 Then 具备 5 格信号图标、恒定双栏高度、持久化高级开关与验证思考强度', () => {
    const panelSource = readFileSync(join(rendererRoot, 'components', 'agent', 'AgentDelegationPanel.tsx'), 'utf8')
    const selectorSource = readFileSync(join(rendererRoot, 'components', 'models', 'ModelSelector.tsx'), 'utf8')
    const boardSource = readFileSync(join(rendererRoot, 'components', 'agent', 'CollaborationBoardBar.tsx'), 'utf8')
    const viewSource = readFileSync(join(rendererRoot, 'components', 'agent', 'AgentView.tsx'), 'utf8')
    const atomSource = readFileSync(join(rendererRoot, 'atoms', 'channel-atoms.ts'), 'utf8')

    expect(panelSource).toContain('<span>高级</span>')
    expect(panelSource).toContain('[0, 1, 2, 3, 4].map')
    expect(panelSource).toContain('执行模式')
    expect(panelSource).toContain('grid-cols-4')
    expect(panelSource).toContain('TooltipContent')
    expect(panelSource).toContain('思考强度')
    expect(panelSource).toContain('子 Agent 并发')
    expect(panelSource).toContain('验证模型')
    expect(panelSource).toContain('验证并发')
    expect(panelSource).toContain('验证思考')
    expect(panelSource).toContain('const targetMissing = channelsLoaded')
    expect(selectorSource).toContain('h-[min(452px,72vh)]')
    expect(boardSource).toContain('实时协同看板')
    expect(boardSource).toContain('md:mx-[18px]')
    expect(boardSource).toContain('重要发现')
    expect(boardSource).toContain('需决策')
    expect(boardSource).toContain('实时指令')
    expect(atomSource).toContain('modelSelectorAdvancedOpenAtom')
    expect(viewSource).toContain('const [advancedModeOpen, setAdvancedModeOpen] = useAtom(modelSelectorAdvancedOpenAtom)')
    expect(viewSource).toContain('advancedModeOpen ? (')
  })
})
