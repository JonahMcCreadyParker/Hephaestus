import type { LocalModelsResult, LocalModelStatus } from '@hermes/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { registry } from '@/contrib/registry'
import { requestGatewayForProfile } from '@/store/gateway'

const labels = { ready: 'Ready', unloaded: 'Unloaded', loading: 'Loading…', unloading: 'Unloading…' }

export function managedLocalProvider(provider: string) {
  const slug = provider.replace(/^custom:/, '')

  if (slug === 'ollama-local') {return 'ollama'}

  return ['ollama', 'inferssd', 'inferssd-deepseek'].includes(slug) ? slug : null
}

export async function localModelAvailable(provider: string, model: string) {
  const managed = managedLocalProvider(provider)

  if (!managed || !model) {return true}

  const { models } = await requestGatewayForProfile<LocalModelsResult>('default', 'local_models.status')
  const entry = models.find(item => item.provider === managed && item.model === model)

  return entry?.status === 'ready'
}

export function useLocalModels(enabled = true) {
  return useQuery({
    queryKey: ['local-models'],
    queryFn: () => requestGatewayForProfile<LocalModelsResult>('default', 'local_models.status'),
    enabled,
    refetchInterval: enabled ? 3000 : false,
    retry: false
  })
}

export function useToggleLocalModel() {
  const client = useQueryClient()

  return useMutation({
    mutationFn: ({ provider, model, enabled }: { provider: string; model: string; enabled: boolean }) =>
      requestGatewayForProfile<LocalModelStatus>('default', 'local_models.toggle', { provider, model, enabled }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['local-models'] })
      void client.invalidateQueries({ queryKey: ['model-options'] })
    }
  })
}

function ModelTile({ model, check }: { model: LocalModelStatus; check: () => void }) {
  const action = useToggleLocalModel()
  const busy = action.isPending || model.status === 'loading' || model.status === 'unloading'

  const checked = action.isPending
    ? action.variables.enabled
    : model.status === 'ready' || model.status === 'loading'

  const external = model.status === 'ready' && !model.can_unload

  return (
    <article className="space-y-3 rounded-lg border border-border bg-muted/25 p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="break-all font-semibold">{model.model}</h2>
          <p className="text-xs text-muted-foreground">{model.provider === 'ollama' ? 'Ollama' : 'InferSSD'} · {model.endpoint}</p>
        </div>
        <Switch
          aria-label={`Load ${model.model}`}
          checked={checked}
          disabled={busy || external}
          onCheckedChange={enabled => action.mutate({ provider: model.provider, model: model.model, enabled })}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span aria-live="polite" className="text-sm">
          {action.isPending ? labels[action.variables.enabled ? 'loading' : 'unloading'] : labels[model.status]}
        </span>
        <Button disabled={busy} onClick={check} size="sm" variant="outline">Check connection</Button>
      </div>
      <p className="text-xs text-muted-foreground">{!busy && (model.reachable ? 'Endpoint responding' : 'Endpoint unreachable')} · Checked {new Date(model.checked_at).toLocaleTimeString()}</p>
      {external && <p className="text-xs text-muted-foreground">Started outside this gateway. Stop it from its launcher.</p>}
      {(action.error || model.error) && <p className="text-sm text-destructive" role="alert">{action.error?.message ?? model.error}</p>}
    </article>
  )
}

function LocalModelsPage() {
  const models = useLocalModels()

  return (
    <main className="h-full space-y-4 overflow-auto p-6">
      <h1 className="text-xl font-semibold">Local Models</h1>
      {models.isPending && <p>Checking local runtimes…</p>}
      {models.error && <p role="alert">{models.error.message}</p>}
      {models.data?.models.length === 0 && <p>No local models are configured on this gateway.</p>}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,300px),1fr))] gap-3">
        {models.data?.models.map(model => (
          <ModelTile check={() => void models.refetch()} key={`${model.provider}:${model.model}`} model={model} />
        ))}
      </div>
    </main>
  )
}

export function registerLocalModels() {
  registry.registerMany([
    { id: 'local-models', area: 'routes', title: 'Local Models', data: { path: '/local-models' }, render: LocalModelsPage },
    { id: 'local-models', area: 'sidebar.nav', data: { path: '/local-models', codicon: 'server', label: 'Local Models' } }
  ])
}
