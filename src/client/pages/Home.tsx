import { useQuery } from '@tanstack/react-query'
import { ConnectApp } from '../home/connect-app'
import { LatestMessages, NeedsAttention, Totals } from '../home/daily'
import { statusQuery } from '../home/model'
import { useSetupPrompt } from '../home/setup-prompt'
import { Steps, WaitingForFirst } from '../home/steps'
import { CopyButton, ErrorState, PageHeader, SkeletonRows } from '../ui'
import { useProductId } from './Product'

/**
 * Home, drawn from `/status`: five steps until the first message went out,
 * then the daily view.
 */
export function HomePage() {
  const productId = useProductId()
  // Another product starts with its own open step, and never sees this one's key.
  return <Home key={productId} productId={productId} />
}

function Home({ productId }: { productId: string }) {
  const read = useQuery(statusQuery(productId))
  const setup = useSetupPrompt(productId)
  const status = read.data
  // A failed refetch keeps what was read before.
  if (!status) {
    return read.isError ? (
      <ErrorState message={read.error.message} onRetry={() => read.refetch()} />
    ) : (
      <SkeletonRows rows={5} />
    )
  }
  const { steps, problems, latest_messages: latest } = status
  const done = steps.filter((step) => step.done).length
  const live = steps.some((step) => step.id === 'turn_on' && step.done)

  if (status.sending) {
    return (
      <section className="space-y-8">
        <PageHeader
          title={status.product.name}
          actions={
            <CopyButton
              text={setup.prompt}
              label="Copy setup prompt"
              variant="quiet"
            />
          }
        />
        <NeedsAttention productId={productId} problems={problems} />
        <Totals productId={productId} totals={status.totals} />
        <LatestMessages productId={productId} messages={latest} />
      </section>
    )
  }
  return (
    <section className="space-y-6">
      <PageHeader
        title={status.product.name}
        actions={
          <p className="py-1 font-medium text-muted">
            {done} of {steps.length} done
          </p>
        }
      >
        {done < steps.length ? 'Five steps to your first message.' : null}
      </PageHeader>
      {live && problems.length > 0 ? (
        <NeedsAttention productId={productId} problems={problems} />
      ) : null}
      <Steps
        productId={productId}
        steps={steps}
        connectApp={
          <ConnectApp
            productId={productId}
            setup={setup}
            sample={status.can_send_sample}
          />
        }
      />
      {live && latest.length === 0 ? (
        <WaitingForFirst text={steps.at(-1)?.detail ?? ''} />
      ) : null}
      {live ? <LatestMessages productId={productId} messages={latest} /> : null}
    </section>
  )
}
