import type { WorkflowBot, WorkflowEvent } from '@hermes/shared'

export interface WorkflowNode {
  id: string
  name: string
  detail: string
  kind: 'lead' | 'bot' | 'worker' | 'data'
  x: number
  y: number
}

export interface WorkflowEdge {
  source: WorkflowNode
  target: WorkflowNode
  events: WorkflowEvent[]
}

export const CARD_WIDTH = 166
export const CARD_HEIGHT = 66
export const COLUMNS = [26, 257, 488, 719]
export const CHART_WIDTH = 914

export function workerRows(events: WorkflowEvent[]) {
  const workers = new Map<string, WorkflowEvent>()

  for (const event of events) {
    if (event.kind === 'worker') {
      workers.set(event.target, event)
    }
  }

  return [...workers.values()]
}

export function layoutWorkflow(bots: WorkflowBot[], events: WorkflowEvent[], lead: string) {
  const workers = workerRows(events)
  const byBot = new Map(bots.map(bot => [bot.id, bot]))
  const botIds = new Set(bots.filter(bot => bot.id !== 'bot:default').map(bot => bot.id))
  const resources = new Set<string>()

  for (const event of events) {
    for (const key of [event.source, event.target]) {
      if (key.startsWith('bot:')) {botIds.add(key)}

      if (key.startsWith('data:')) {resources.add(key)}
    }
  }

  const groups: WorkflowNode[][] = [[], [], [], []]

  for (const id of botIds) {
    const bot = byBot.get(id)
    const isLead = id === lead
    groups[isLead ? 0 : 1].push({
      id, name: bot?.name ?? id.slice(4), detail: isLead ? 'Project lead' : 'Persistent bot',
      kind: isLead ? 'lead' : 'bot', x: 0, y: 0
    })
  }

  for (const [index, worker] of workers.entries()) {
    groups[2].push({
      id: worker.target, name: `Worker ${index + 1}`, detail: worker.status,
      kind: 'worker', x: 0, y: 0
    })
  }

  for (const id of resources) {
    groups[3].push({ id, name: id.slice(5), detail: 'Connected resource', kind: 'data', x: 0, y: 0 })
  }

  const height = Math.max(300, ...groups.map(group => group.length * 88 + 82))

  const nodes = groups.flatMap((group, column) => group.map((node, row) => ({
    ...node, x: COLUMNS[column], y: 54 + (height - 66 - group.length * 88) / 2 + row * 88 + column * 5
  })))

  const byId = new Map(nodes.map(node => [node.id, node]))
  const edges = new Map<string, WorkflowEdge>()

  for (const event of events) {
    const source = byId.get(event.source)
    const target = byId.get(event.target)

    if (!source || !target || source.id === target.id) {continue}
    // Replies share the same visual connection, while retaining their own direction.
    const key = [source.id, target.id].sort().join('|')
    const edge = edges.get(key) ?? { source, target, events: [] }
    edge.events.push(event)
    edges.set(key, edge)
  }

  return { nodes, edges: [...edges.values()], height }
}

export function connectionPath(source: WorkflowNode, target: WorkflowNode) {
  const rightwards = source.x < target.x
  const leftwards = source.x > target.x
  const fromX = source.x + (leftwards ? 0 : CARD_WIDTH)
  const toX = target.x + (rightwards ? 0 : CARD_WIDTH)
  const fromY = source.y + CARD_HEIGHT / 2
  const toY = target.y + CARD_HEIGHT / 2
  const bend = (toX - fromX) * 0.48 || 44

  return `M ${fromX} ${fromY} C ${fromX + bend} ${fromY}, ${toX - (fromX === toX ? -bend : bend)} ${toY}, ${toX} ${toY}`
}
