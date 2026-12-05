import './workflow.css'

import type { WorkflowEvent, WorkflowObservationResult } from '@hermes/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { registry } from '@/contrib/registry'
import { requestGatewayForProfile } from '@/store/gateway'

import { CARD_WIDTH, CHART_WIDTH, COLUMNS, connectionPath, layoutWorkflow, workerRows } from './model'

const EMPTY_EVENTS: WorkflowEvent[] = []

const columns = ['Project lead', 'Management', 'Temporary workers', 'Data & services']

const time = (at: number) => new Date(at).toLocaleTimeString(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit'
})

const display = (status: string) => status.replaceAll('_', ' ')

const request = (recording?: boolean) => requestGatewayForProfile<WorkflowObservationResult>(
  'default', 'workflow.observation', recording === undefined ? {} : { recording }
)

function WorkflowPage() {
  const [lead, setLead] = useState('')
  const [scope, setScope] = useState('')
  const [selection, setSelection] = useState('')
  const [frozen, setFrozen] = useState<WorkflowObservationResult>()
  const [playing, setPlaying] = useState(true)
  const [fit, setFit] = useState(false)
  const [canvasWidth, setCanvasWidth] = useState(CHART_WIDTH)
  const canvas = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const element = canvas.current

    if (!element) {return}
    const observer = new ResizeObserver(([entry]) => setCanvasWidth(entry.contentRect.width))
    observer.observe(element)

    return () => observer.disconnect()
  }, [])

  const query = useQuery({
    queryKey: ['workflow-observation'], queryFn: () => request(),
    refetchInterval: frozen ? false : 1500, retry: false
  })

  const toggle = useMutation({
    mutationFn: request,
    onSuccess: () => { void query.refetch() }
  })

  const data = frozen ?? query.data
  const bots = data?.bots ?? []
  const allEvents = data?.events ?? EMPTY_EVENTS

  const leadId = lead || bots.find(bot => /front door|project lead/i.test(bot.description))?.id ||
    bots.find(bot => bot.id !== 'bot:default')?.id || 'bot:default'

  const events = scope ? allEvents.filter(event => event.session === scope) : allEvents
  const layout = layoutWorkflow(bots, events, leadId)
  const labels = new Map([...bots, ...layout.nodes].map(node => [node.id, node.name]))
  const name = (id: string) => labels.get(id) ?? id

  const sessions = useMemo(() => {
    const rows = new Map<string, string>()

    for (const event of allEvents) {
      if (!rows.has(event.session)) {rows.set(event.session, time(event.at))}
    }

    return [...rows.entries()].reverse()
  }, [allEvents])

  const selected = events.filter(event => selection === '' || event.source === selection ||
    event.target === selection || edgeId(event) === selection)

  const details = selected.slice(-30).reverse()
  const workers = workerRows(events).reverse()

  const recent = playing && !frozen ? events.filter(event => Date.now() - event.at < 2600 &&
    (event.kind !== 'worker' || event.status === 'queued')).slice(-16) : []

  return (
    <main className="agent-workflow h-full overflow-auto bg-background text-foreground">
      <header className="flex flex-wrap items-end justify-between gap-4 px-6 py-5">
        <div>
          <h1 className="text-xl font-semibold">Agent Workflow</h1>
          <p className="mt-1 text-sm text-muted-foreground">Follow bot messages, delegated workers, and data access.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-2 text-xs text-muted-foreground" role="status">
            {frozen ? 'View paused' : query.error ? 'Gateway unavailable' : data?.recording ? 'Recording locally' : 'Recording off'}
          </span>
          <Button disabled={!data || toggle.isPending || Boolean(frozen)} onClick={() => toggle.mutate(!data?.recording)} size="sm" variant="outline">
            {data?.recording ? 'Stop recording' : 'Start recording'}
          </Button>
          <Button disabled={!data} onClick={() => setFrozen(frozen ? undefined : data)} size="sm" variant="outline">
            {frozen ? 'Resume live view' : 'Pause view'}
          </Button>
        </div>
      </header>

      {(query.error || toggle.error) && <p className="px-6 pb-3 text-sm text-destructive" role="alert">{(toggle.error ?? query.error)?.message}</p>}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-y px-6 py-3 text-sm">
        <label className="flex items-center gap-2">
          <span className="text-muted-foreground">Lead</span>
          <select className="rounded-md border bg-background px-2 py-1" onChange={event => setLead(event.target.value)} value={leadId}>
            {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">
          <span className="text-muted-foreground">Activity</span>
          <select className="rounded-md border bg-background px-2 py-1" onChange={event => {
            setScope(event.target.value)
            setSelection('')
          }} value={scope}>
            <option value="">All recent sessions</option>
            {sessions.map(([id, label]) => <option key={id} value={id}>{label} · {id.slice(-8)}</option>)}
          </select>
        </label>
        <Button aria-pressed={fit} className="ml-auto" onClick={() => setFit(!fit)} size="sm" variant="outline">
          {fit ? 'Actual size' : 'Fit graph'}
        </Button>
        <label className="flex items-center gap-2 text-muted-foreground">
          <input checked={playing} className="accent-primary" onChange={event => setPlaying(event.target.checked)} type="checkbox" />
          Animate transfers
        </label>
      </div>

      <div className="grid min-w-0 2xl:grid-cols-[minmax(0,1fr)_18rem]">
        <div aria-label="Agent network canvas" className="workflow-canvas min-w-0 overflow-auto" ref={canvas} tabIndex={0}>
          <div className="relative" style={{ height: layout.height, width: CHART_WIDTH, zoom: fit ? Math.min(1, Math.max(0.5, canvasWidth / CHART_WIDTH)) : 1 }}>
            {columns.map((column, index) => (
              <div className="workflow-column absolute top-4 text-xs font-medium text-muted-foreground" key={column} style={{ left: COLUMNS[index], width: CARD_WIDTH }}>
                {column}
              </div>
            ))}
            <svg aria-label="Connections" className="absolute inset-0" height={layout.height} width={CHART_WIDTH}>
              <defs>
                <marker id="workflow-arrow" markerHeight={7} markerWidth={7} orient="auto" refX={6} refY={3.5}>
                  <path d="M 0 0 L 7 3.5 L 0 7 Z" fill="context-stroke" />
                </marker>
              </defs>
              {layout.edges.map(edge => {
                const key = edgeId(edge.events[0])
                const path = connectionPath(edge.source, edge.target)

                return (
                  <g aria-label={`${edge.source.name} and ${edge.target.name}, ${edge.events.length} events`}
                    className="workflow-edge outline-none" key={key}
                    onClick={() => setSelection(key)}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        setSelection(key)
                      }
                    }}
                    role="button" tabIndex={0}>
                    <path className="workflow-line" d={path} data-selected={selection === key} markerEnd="url(#workflow-arrow)" />
                    <path d={path} fill="none" stroke="transparent" strokeWidth={14} />
                  </g>
                )
              })}
              {recent.map(event => {
                const source = layout.nodes.find(node => node.id === event.source)
                const target = layout.nodes.find(node => node.id === event.target)

                if (!source || !target) {return null}

                return (
                  <rect className="workflow-packet" height={8} key={event.seq} rx={2} width={12} x={-6} y={-4}>
                    <animateMotion dur="920ms" path={connectionPath(source, target)} rotate="auto" />
                    <animate attributeName="opacity" dur="920ms" keyTimes="0;0.12;0.86;1" values="0;1;1;0" />
                  </rect>
                )
              })}
            </svg>
            {layout.nodes.map(node => (
              <button aria-pressed={selection === node.id} className="workflow-card text-left" data-kind={node.kind}
                key={node.id} onClick={() => setSelection(node.id)} style={{ left: node.x, top: node.y, width: CARD_WIDTH }} type="button">
                <span className="truncate text-sm font-semibold">{node.name}</span>
                <span className="truncate text-xs text-muted-foreground">{display(node.detail)}</span>
              </button>
            ))}
            {!events.length && <p className="absolute bottom-4 left-6 text-xs text-muted-foreground">
              {data?.recording ? 'Interactions appear here as the bots work.' : 'Start recording to capture new interactions on this machine.'}
            </p>}
          </div>
        </div>
        <aside aria-label="Activity details" className="border-y px-5 py-4 2xl:border-y-0 2xl:border-l">
          <div className="mb-1 flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">{selection ? 'Selected activity' : 'Recent activity'}</h2>
            {selection && <Button onClick={() => setSelection('')} size="sm" variant="ghost">Show all</Button>}
          </div>
          {!details.length && <p className="text-sm text-muted-foreground">No recorded events.</p>}
          <ul className="max-h-72 divide-y overflow-auto 2xl:max-h-96">
            {details.map(event => (
              <li className="py-2.5 text-xs" key={event.seq}>
                <div className="flex justify-between gap-2">
                  <span className="font-medium">{event.label}</span><time className="text-muted-foreground">{time(event.at)}</time>
                </div>
                <p className="mt-1 break-words text-muted-foreground">{name(event.source)} → {name(event.target)}</p>
                <p className="text-muted-foreground capitalize">{display(event.status)}</p>
              </li>
            ))}
          </ul>
        </aside>
      </div>

      <section className="space-y-2 border-t px-6 py-5">
        <h2 className="text-sm font-semibold">Delegated workers</h2>
        <div className="overflow-x-auto">
          <table className="workflow-table">
            <thead><tr><th scope="col">Worker</th><th scope="col">Spawned by</th><th scope="col">Status</th><th scope="col">Last update</th></tr></thead>
            <tbody>{workers.map(worker => (
              <tr key={worker.target}>
                <td><button className="underline-offset-4 hover:underline" onClick={() => setSelection(worker.target)} type="button">{name(worker.target)}</button></td>
                <td>{name(worker.source)}</td><td className="capitalize">{display(worker.status)}</td><td>{time(worker.at)}</td>
              </tr>
            ))}</tbody>
          </table>
          {!workers.length && <p className="py-3 text-sm text-muted-foreground">No delegated workers recorded.</p>}
        </div>
      </section>
      <section className="space-y-2 border-t px-6 py-5">
        <h2 className="text-sm font-semibold">Kanban quality reviews</h2>
        <p className="text-xs text-muted-foreground">Recorded decisions on the current board, linked to their task.</p>
        <div className="overflow-x-auto">
          <table className="workflow-table">
            <thead><tr><th scope="col">Task</th><th scope="col">Reviewer</th><th scope="col">Outcome</th><th scope="col">Feedback</th></tr></thead>
            <tbody>{data?.reviews.map(review => (
              <tr key={review.id}>
                <td>{review.title}<span className="ml-2 text-xs text-muted-foreground">{review.task}</span></td>
                <td>{review.reviewer ? name(`bot:${review.reviewer}`) : 'Unassigned'}</td>
                <td className="capitalize">{display(review.outcome)}</td>
                <td className="max-w-md whitespace-pre-wrap break-words">{review.summary || 'No feedback recorded'}</td>
              </tr>
            ))}</tbody>
          </table>
          {!data?.reviews.length && <p className="py-3 text-sm text-muted-foreground">No recorded reviews on this board.</p>}
        </div>
      </section>
    </main>
  )
}

function edgeId(event: WorkflowEvent) {
  return [event.source, event.target].sort().join('|')
}

export function registerAgentWorkflow() {
  registry.registerMany([
    { id: 'agent-workflow', area: 'routes', title: 'Agent Workflow', data: { path: '/agent-workflow' }, render: () => <WorkflowPage /> },
    { id: 'agent-workflow', area: 'sidebar.nav', data: { path: '/agent-workflow', codicon: 'type-hierarchy', label: 'Agent Workflow' } }
  ])
}
